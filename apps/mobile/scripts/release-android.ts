import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
    createPrerelease,
    deleteAsset,
    downloadAsset,
    downloadAssetTo,
    releaseAssetDetails,
    uploadAssets,
} from '../../desktop/scripts/github';

const tag = 'mobile';
const manifestName = 'Clowdy-android.json';
const apkNamePattern = /^Clowdy-\d+\.\d+\.(\d+)-android\.apk$/;
const retainedApks = 10;

function apkVersionCode(name: string): number {
    return Number(apkNamePattern.exec(name)?.[1] ?? 0);
}

async function writeMetadata(apk: string, output: string, version: string, versionCode: number): Promise<void> {
    const info = await stat(apk);
    const { size } = info;
    if (!info.isFile() || size === 0 || size > 512 * 1024 * 1024)
        throw new Error(`Invalid Android release APK size: ${size}`);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(apk)) hash.update(chunk as Buffer);
    await writeFile(output, `${JSON.stringify({ version, versionCode, sha256: hash.digest('hex'), size })}\n`);
}

/** Advance discovery only after the versioned APK is available. Retry from the uploaded bytes if the manifest upload failed. */
export async function publishAndroidRelease(dir: string, version: string, versionCode: number, target: string) {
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
    const previous = assets.includes(manifestName) ? await downloadAsset(tag, manifestName) : undefined;
    const announcedCode: unknown = previous === undefined ? 0 : JSON.parse(previous).versionCode;
    if (typeof announcedCode !== 'number' || !Number.isInteger(announcedCode) || announcedCode < 0) {
        throw new Error('Invalid published Android build number');
    }
    if (announcedCode >= versionCode || assets.some(asset => apkVersionCode(asset) > versionCode)) {
        console.log(`Skipping Android build ${versionCode}: the mobile channel already has this or a newer build`);
        return;
    }

    const staging = await mkdtemp(path.join(tmpdir(), 'clowdy-android-release-'));
    try {
        const existingApk = assets.includes(name);
        if (existingApk) await downloadAssetTo(tag, name, staging);
        const apk = path.join(existingApk ? staging : dir, name);
        const metadata = path.join(staging, manifestName);
        await writeMetadata(apk, metadata, version, versionCode);

        if (!details) {
            await createPrerelease({
                tag,
                title: 'Clowdy mobile builds',
                notes: 'Download the highest-version APK below to install Clowdy for Android. Clowdy checks this release for updates after installation. iPhone and iPad builds are available through TestFlight.',
                target,
            });
        }
        for (const asset of details ?? []) {
            if ((asset.name === name || asset.name === manifestName) && asset.state === 'starter') {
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
        .sort((a, b) => apkVersionCode(b) - apkVersionCode(a))
        .slice(retainedApks - 1);
    for (const asset of oldApks) {
        await deleteAsset(tag, asset).catch(error => console.warn(`Couldn't remove old APK ${asset}:`, error.message));
    }
    console.log(`Published Clowdy ${version} for Android`);
}

if (import.meta.main) {
    const [dir, version, versionCode] = process.argv.slice(2);
    const target = process.env.GITHUB_SHA;
    if (!dir || !version || !versionCode || !target) {
        throw new Error(
            'Set GITHUB_SHA and run bun apps/mobile/scripts/release-android.ts <apk-directory> <version> <version-code>'
        );
    }
    await publishAndroidRelease(dir, version, Number(versionCode), target);
}
