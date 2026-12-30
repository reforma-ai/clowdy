import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { deleteAsset, downloadAsset, releaseAssetDetails, uploadAssets } from '../../desktop/scripts/github';
import {
    androidManifest,
    createMobilePrerelease,
    mobileReleaseTags,
    nightlyTestFlightManifest,
    publishedBuildCode,
} from './release-channel';

type Assets = Awaited<ReturnType<typeof releaseAssetDetails>>;
type Platforms = { android: boolean; ios: boolean };

const tag = mobileReleaseTags.nightly;

async function publishedVersion(assets: Assets, manifest: string): Promise<number> {
    const complete = assets?.some(asset => asset.name === manifest && asset.state === 'uploaded' && asset.size > 0);
    return complete ? publishedBuildCode(await downloadAsset(tag, manifest)) : 0;
}

export async function pendingNightlyBuilds(
    versionCode: number,
    enabled: Platforms,
    retryTestFlight = false
): Promise<Platforms> {
    if (!enabled.android && !enabled.ios) return enabled;
    const assets = await releaseAssetDetails(tag);
    const [android, ios] = await Promise.all([
        enabled.android ? publishedVersion(assets, androidManifest) : versionCode,
        enabled.ios && !retryTestFlight ? publishedVersion(assets, nightlyTestFlightManifest) : versionCode,
    ]);
    return { android: android < versionCode, ios: enabled.ios && (retryTestFlight || ios < versionCode) };
}

/** Record a successful App Store Connect upload independently of the Android release. */
export async function recordNightlyTestFlight(versionCode: number, target: string): Promise<void> {
    const assets = await releaseAssetDetails(tag);
    if ((await publishedVersion(assets, nightlyTestFlightManifest)) >= versionCode) return;

    const staging = await mkdtemp(path.join(tmpdir(), 'clowdy-testflight-nightly-'));
    try {
        const manifest = path.join(staging, nightlyTestFlightManifest);
        await writeFile(manifest, `${JSON.stringify({ versionCode, revision: target })}\n`);
        if (!assets) await createMobilePrerelease('nightly', target);
        if (assets?.some(asset => asset.name === nightlyTestFlightManifest && asset.state === 'starter')) {
            await deleteAsset(tag, nightlyTestFlightManifest);
        }
        await uploadAssets(tag, [manifest], true);
    } finally {
        await rm(staging, { recursive: true, force: true });
    }
}

if (import.meta.main) {
    const [action, rawVersion, android, ios, retryTestFlight] = process.argv.slice(2);
    const versionCode = Number(rawVersion);
    if (!Number.isInteger(versionCode) || versionCode < 1) throw new Error('Set a valid mobile Nightly build number');

    if (action === 'plan') {
        const output = process.env.GITHUB_OUTPUT;
        if (!output) throw new Error('Set GITHUB_OUTPUT');
        const builds = await pendingNightlyBuilds(
            versionCode,
            { android: android === 'true', ios: ios === 'true' },
            retryTestFlight === 'true'
        );
        await appendFile(output, `android=${builds.android}\nios=${builds.ios}\n`);
    } else if (action === 'record-testflight') {
        const target = process.env.MOBILE_REVISION;
        if (!target) throw new Error('Set MOBILE_REVISION');
        await recordNightlyTestFlight(versionCode, target);
    } else {
        throw new Error('Use plan or record-testflight');
    }
}
