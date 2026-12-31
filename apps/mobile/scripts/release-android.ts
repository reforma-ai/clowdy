import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
    deleteAsset,
    downloadAsset,
    downloadAssetTo,
    releaseAssetDetails,
    uploadAssets,
} from '../../desktop/scripts/github';
import {
    androidManifest,
    createMobilePrerelease,
    mobileReleaseTags,
    publishedBuildCode,
    releaseChannel,
} from './release-channel';

import type { MobileReleaseChannel } from './release-channel';

const apkNamePattern = /^Clowdy-\d+\.\d+\.([1-9]\d*)-android\.apk$/;

function apkVersionCode(name: string): number {
    return Number(apkNamePattern.exec(name)?.[1] ?? 0);
}

async function writeMetadata(
    apk: string,
    output: string,
    version: string,
    versionCode: number,
    revision?: string
): Promise<void> {
    const info = await stat(apk);
    const { size } = info;
    if (!info.isFile() || size === 0 || size > 512 * 1024 * 1024)
        throw new Error(`Invalid Android release APK size: ${size}`);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(apk)) hash.update(chunk as Buffer);
    await writeFile(
        output,
        `${JSON.stringify({ version, versionCode, sha256: hash.digest('hex'), size, revision })}\n`
    );
}

/** Advance discovery only after the versioned APK is available. Retry from the uploaded bytes if the manifest upload failed. */
export async function publishAndroidRelease(
    dir: string,
    version: string,
    versionCode: number,
    target: string,
    channel: MobileReleaseChannel = 'stable'
) {
    const tag = mobileReleaseTags[channel];
    const name = `Clowdy-${version}-android.apk`;
    if (
        !Number.isInteger(versionCode) ||
        versionCode < 1 ||
        versionCode > 2_147_483_647 ||
        apkVersionCode(name) !== versionCode
    ) {
        throw new Error('The Android release version must end with its positive build number');
    }

    const details = await releaseAssetDetails(tag);
    const assets = (details ?? [])
        .filter(asset => asset.state === 'uploaded' && asset.size > 0)
        .map(asset => asset.name);
    const previous = assets.includes(androidManifest) ? await downloadAsset(tag, androidManifest) : undefined;
    const announcedCode = publishedBuildCode(previous);
    if (announcedCode >= versionCode || assets.some(asset => apkVersionCode(asset) > versionCode)) {
        console.log(`Skipping Android build ${versionCode}: ${tag} already has this or a newer build`);
        return;
    }

    const staging = await mkdtemp(path.join(tmpdir(), 'clowdy-android-release-'));
    try {
        const existingApk = assets.includes(name);
        if (existingApk) await downloadAssetTo(tag, name, staging);
        const apk = path.join(existingApk ? staging : dir, name);
        const metadata = path.join(staging, androidManifest);
        // A versioned APK from an older run may have the same build number on a different branch.
        const revision = channel === 'nightly' && !existingApk ? target : undefined;
        await writeMetadata(apk, metadata, version, versionCode, revision);

        if (!details) await createMobilePrerelease(channel, target);
        for (const asset of details ?? []) {
            if ((asset.name === name || asset.name === androidManifest) && asset.state === 'starter') {
                await deleteAsset(tag, asset.name);
            }
        }
        if (!existingApk) await uploadAssets(tag, [apk]);
        await uploadAssets(tag, [metadata], true);
    } finally {
        await rm(staging, { recursive: true, force: true });
    }

    const oldApks = assets
        .filter(asset => apkVersionCode(asset) > 0 && asset !== name)
        .sort((a, b) => apkVersionCode(b) - apkVersionCode(a));
    const previousVersion: unknown = previous ? JSON.parse(previous).version : undefined;
    const previousName = typeof previousVersion === 'string' ? `Clowdy-${previousVersion}-android.apk` : undefined;
    const keep =
        oldApks.find(asset => asset === previousName && apkVersionCode(asset) === announcedCode) ??
        oldApks.find(asset => apkVersionCode(asset) === announcedCode) ??
        oldApks[0];
    for (const asset of oldApks.filter(asset => asset !== keep)) {
        await deleteAsset(tag, asset).catch(error => console.warn(`Couldn't remove old APK ${asset}:`, error.message));
    }
    console.log(`Published Clowdy ${version} for Android in ${tag}`);
}

if (import.meta.main) {
    const [dir, version, versionCode] = process.argv.slice(2);
    const target = process.env.MOBILE_REVISION ?? process.env.GITHUB_SHA;
    if (!dir || !version || !versionCode || !target) {
        throw new Error(
            'Set GITHUB_SHA and run bun apps/mobile/scripts/release-android.ts <apk-directory> <version> <version-code>'
        );
    }
    await publishAndroidRelease(
        dir,
        version,
        Number(versionCode),
        target,
        releaseChannel(process.env.CLOWDY_MOBILE_CHANNEL)
    );
}
