import { execFile } from 'node:child_process';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { mobileReleaseInputs } from '../../../scripts/mobile-release-inputs';
import { deleteAsset, downloadAsset, releaseAssetDetails, uploadAssets } from '../../desktop/scripts/github';
import {
    androidManifest,
    createMobilePrerelease,
    mobileReleaseTags,
    publishedMobileBuild,
    releaseChannel,
    testFlightManifest,
} from './release-channel';

import type { MobileReleasePlatform } from '../../../scripts/mobile-release-inputs';
import type { MobileReleaseChannel } from './release-channel';

const run = promisify(execFile);

type Assets = Awaited<ReturnType<typeof releaseAssetDetails>>;
type Platforms = Record<MobileReleasePlatform, boolean>;
type Source = { versionCode: number; revision: string; cwd?: string };

async function publishedBuild(tag: string, assets: Assets, manifest: string) {
    const complete = assets?.some(asset => asset.name === manifest && asset.state === 'uploaded' && asset.size > 0);
    return publishedMobileBuild(complete ? await downloadAsset(tag, manifest) : undefined);
}

async function inputsChanged(platform: MobileReleasePlatform, baseline: string, source: Source): Promise<boolean> {
    const { revision, cwd } = source;
    try {
        await run('git', ['merge-base', '--is-ancestor', baseline, revision], { cwd });
        await run('git', ['diff', '--quiet', baseline, revision, '--', ...mobileReleaseInputs(platform)], { cwd });
        return false;
    } catch {
        // Rebuild if the previous source is outside main's history or Git cannot compare the inputs.
        return true;
    }
}

export async function pendingMobileBuilds(
    channel: MobileReleaseChannel,
    source: Source,
    enabled: Platforms,
    retryTestFlight = false
): Promise<Platforms> {
    if (!enabled.android && !enabled.ios) return enabled;
    const tag = mobileReleaseTags[channel];
    const assets = await releaseAssetDetails(tag);

    async function pending(platform: MobileReleasePlatform): Promise<boolean> {
        if (!enabled[platform]) return false;
        if (channel === 'nightly' && platform === 'ios' && retryTestFlight) return true;

        const receipt = await publishedBuild(
            tag,
            assets,
            platform === 'android' ? androidManifest : testFlightManifest
        );
        if (receipt.versionCode >= source.versionCode) return false;
        if (channel !== 'nightly' || !receipt.revision) return true;
        return inputsChanged(platform, receipt.revision, source);
    }

    const [android, ios] = await Promise.all([pending('android'), pending('ios')]);
    return { android, ios };
}

/** Record a successful App Store Connect upload independently of the Android release. */
export async function recordTestFlight(
    channel: MobileReleaseChannel,
    versionCode: number,
    target: string
): Promise<void> {
    const tag = mobileReleaseTags[channel];
    const assets = await releaseAssetDetails(tag);
    if ((await publishedBuild(tag, assets, testFlightManifest)).versionCode >= versionCode) return;

    const staging = await mkdtemp(path.join(tmpdir(), 'clowdy-testflight-'));
    try {
        const manifest = path.join(staging, testFlightManifest);
        await writeFile(manifest, `${JSON.stringify({ versionCode, revision: target })}\n`);
        if (!assets) await createMobilePrerelease(channel, target);
        if (assets?.some(asset => asset.name === testFlightManifest && asset.state === 'starter')) {
            await deleteAsset(tag, testFlightManifest);
        }
        await uploadAssets(tag, [manifest], true);
    } finally {
        await rm(staging, { recursive: true, force: true });
    }
}

if (import.meta.main) {
    const [action, rawVersion, android, ios, retryTestFlight] = process.argv.slice(2);
    const versionCode = Number(rawVersion);
    if (!Number.isInteger(versionCode) || versionCode < 1) throw new Error('Set a valid mobile build number');
    const channel = releaseChannel(process.env.CLOWDY_MOBILE_CHANNEL);
    const revision = process.env.MOBILE_REVISION;
    if (!revision) throw new Error('Set MOBILE_REVISION');

    if (action === 'plan') {
        const output = process.env.GITHUB_OUTPUT;
        if (!output) throw new Error('Set GITHUB_OUTPUT');
        const builds = await pendingMobileBuilds(
            channel,
            { revision, versionCode },
            { android: android === 'true', ios: ios === 'true' },
            retryTestFlight === 'true'
        );
        await appendFile(output, `android=${builds.android}\nios=${builds.ios}\n`);
    } else if (action === 'record-testflight') {
        await recordTestFlight(channel, versionCode, revision);
    } else {
        throw new Error('Use plan or record-testflight');
    }
}
