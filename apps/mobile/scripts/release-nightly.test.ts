// @vitest-environment node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';

import { pendingNightlyBuilds, recordNightlyTestFlight } from './release-nightly';

const github = vi.hoisted(() => ({
    createPrerelease: vi.fn(),
    deleteAsset: vi.fn(),
    downloadAsset: vi.fn(),
    releaseAssetDetails: vi.fn(),
    uploadAssets: vi.fn(),
}));

vi.mock('../../desktop/scripts/github', () => github);

const android = 'Clowdy-android.json';
const ios = 'Clowdy-testflight.json';
const uploaded = (name: string) => ({ name, size: 80, state: 'uploaded' });

beforeEach(() => {
    vi.resetAllMocks();
});

it('builds only the platform missing the selected Nightly revision', async () => {
    github.releaseAssetDetails.mockResolvedValue([uploaded(android), uploaded(ios)]);
    github.downloadAsset.mockImplementation(async (_tag: string, manifest: string) =>
        JSON.stringify({ versionCode: manifest === android ? 6201 : 6200 })
    );

    await expect(pendingNightlyBuilds(6201, { android: true, ios: true })).resolves.toEqual({
        android: false,
        ios: true,
    });
});

it('skips all platforms when the revision is already available or a platform is disabled', async () => {
    github.releaseAssetDetails.mockResolvedValue([uploaded(ios)]);
    github.downloadAsset.mockResolvedValue(JSON.stringify({ versionCode: 6201 }));

    await expect(pendingNightlyBuilds(6201, { android: false, ios: true })).resolves.toEqual({
        android: false,
        ios: false,
    });
});

it('can retry an uploaded TestFlight revision without rebuilding the matching APK', async () => {
    github.releaseAssetDetails.mockResolvedValue([uploaded(android), uploaded(ios)]);
    github.downloadAsset.mockResolvedValue(JSON.stringify({ versionCode: 6201 }));

    await expect(pendingNightlyBuilds(6201, { android: true, ios: true }, true)).resolves.toEqual({
        android: false,
        ios: true,
    });
});

it('retries publication when the marker upload left a starter asset', async () => {
    github.releaseAssetDetails.mockResolvedValue([{ name: ios, size: 0, state: 'starter' }]);

    await expect(pendingNightlyBuilds(6201, { android: false, ios: true })).resolves.toEqual({
        android: false,
        ios: true,
    });
});

it('records a successful TestFlight upload without replacing the APK metadata', async () => {
    github.releaseAssetDetails.mockResolvedValue([uploaded(android)]);
    const uploadedFiles: unknown[] = [];
    github.uploadAssets.mockImplementation(async (tag: string, [file]: [string]) => {
        uploadedFiles.push({ tag, file: path.basename(file), contents: JSON.parse(await readFile(file, 'utf8')) });
    });

    await recordNightlyTestFlight(6201, 'tested-next-commit');

    expect(uploadedFiles).toEqual([
        { tag: 'mobile-nightly', file: ios, contents: { versionCode: 6201, revision: 'tested-next-commit' } },
    ]);
});
