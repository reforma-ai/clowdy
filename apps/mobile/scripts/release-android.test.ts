// @vitest-environment node
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { publishAndroidRelease } from './release-android';

const github = vi.hoisted(() => ({
    createPrerelease: vi.fn(),
    deleteAsset: vi.fn(),
    downloadAsset: vi.fn(),
    downloadAssetTo: vi.fn(),
    releaseAssetDetails: vi.fn(),
    uploadAssets: vi.fn(),
}));

vi.mock('../../desktop/scripts/github', () => github);

const apkName = 'Clowdy-0.1.47-android.apk';
const manifest = 'Clowdy-android.json';
const revision = 'b4950a019f70ece53631e81ee1430c6d9c49529c';
const uploaded = (name: string) => ({ name, size: 3, state: 'uploaded' });
const metadata = {
    version: '0.1.47',
    versionCode: 47,
    size: 3,
    sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
};

let dir: string;
let uploads: unknown[];

beforeEach(async () => {
    vi.resetAllMocks();
    dir = await mkdtemp(path.join(tmpdir(), 'clowdy-android-release-test-'));
    uploads = [];
    github.deleteAsset.mockResolvedValue(undefined);
    github.uploadAssets.mockImplementation(async (tag: string, [file]: [string], replace?: boolean) => {
        const name = path.basename(file);
        const bytes = await readFile(file, 'utf8');
        uploads.push({ tag, name, contents: name === manifest ? JSON.parse(bytes) : bytes, replace: replace ?? false });
    });
});

afterEach(() => rm(dir, { recursive: true, force: true }));

it('publishes the APK before advertising it on the mobile release', async () => {
    await writeFile(path.join(dir, apkName), 'abc');
    await publishAndroidRelease(dir, '0.1.47', 47, 'commit-at-build');

    expect(uploads).toEqual([
        { tag: 'mobile', name: apkName, contents: 'abc', replace: false },
        { tag: 'mobile', name: manifest, contents: metadata, replace: true },
    ]);
});

it('publishes the Nightly APK and its metadata to the separate Nightly release', async () => {
    await writeFile(path.join(dir, apkName), 'abc');

    await publishAndroidRelease(dir, '0.1.47', 47, revision, 'nightly');

    expect(uploads).toEqual([
        { tag: 'mobile-nightly', name: apkName, contents: 'abc', replace: false },
        { tag: 'mobile-nightly', name: manifest, contents: { ...metadata, revision }, replace: true },
    ]);
});

it('does not republish a version older than the Android update already announced', async () => {
    github.releaseAssetDetails.mockResolvedValue([uploaded(manifest), uploaded('Clowdy-0.1.48-android.apk')]);
    github.downloadAsset.mockResolvedValue(JSON.stringify({ versionCode: 48 }));

    await publishAndroidRelease(dir, '0.1.47', 47, 'older-commit');

    expect(uploads).toEqual([]);
});

it('announces an already uploaded Nightly APK without attributing it to the current source', async () => {
    github.releaseAssetDetails.mockResolvedValue([uploaded(apkName)]);
    github.downloadAssetTo.mockImplementation(async (_tag: string, name: string, staging: string) => {
        await writeFile(path.join(staging, name), 'abc');
    });
    await writeFile(path.join(dir, apkName), 'rebuilt');

    await publishAndroidRelease(dir, '0.1.47', 47, revision, 'nightly');

    expect(uploads).toEqual([{ tag: 'mobile-nightly', name: manifest, contents: metadata, replace: true }]);
});

it('retries failed uploads that left empty GitHub starter assets', async () => {
    github.releaseAssetDetails.mockResolvedValue([
        { name: apkName, size: 0, state: 'starter' },
        { name: manifest, size: 0, state: 'starter' },
    ]);
    await writeFile(path.join(dir, apkName), 'abc');

    await publishAndroidRelease(dir, '0.1.47', 47, 'commit-at-build');

    expect({ removed: github.deleteAsset.mock.calls, uploads }).toEqual({
        removed: [
            ['mobile', apkName],
            ['mobile', manifest],
        ],
        uploads: [
            { tag: 'mobile', name: apkName, contents: 'abc', replace: false },
            { tag: 'mobile', name: manifest, contents: metadata, replace: true },
        ],
    });
});

it('prunes only Android APKs outside the most recent ten builds', async () => {
    const older = Array.from({ length: 10 }, (_, index) => uploaded(`Clowdy-0.1.${37 + index}-android.apk`));
    github.releaseAssetDetails.mockResolvedValue([...older, uploaded('notes.txt')]);
    await writeFile(path.join(dir, apkName), 'abc');

    await publishAndroidRelease(dir, '0.1.47', 47, 'commit-at-build');

    expect(github.deleteAsset.mock.calls).toEqual([['mobile', 'Clowdy-0.1.37-android.apk']]);
});
