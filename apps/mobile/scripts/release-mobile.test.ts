// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';

import { pendingMobileBuilds, recordTestFlight } from './release-mobile';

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
const source = { versionCode: 6201, revision: 'tested-main-commit' };
const uploaded = (name: string) => ({ name, size: 80, state: 'uploaded' });

beforeEach(() => {
    vi.resetAllMocks();
});

it.each([{ channel: 'stable', tag: 'mobile' }] as const)(
    'builds only the platform missing the selected $channel revision',
    async ({ channel, tag }) => {
        github.releaseAssetDetails.mockImplementation(async (releaseTag: string) =>
            releaseTag === tag ? [uploaded(android), uploaded(ios)] : undefined
        );
        github.downloadAsset.mockImplementation(async (_tag: string, manifest: string) =>
            JSON.stringify({ versionCode: manifest === android ? 6202 : 6200 })
        );

        await expect(pendingMobileBuilds(channel, source, { android: true, ios: true })).resolves.toEqual({
            android: false,
            ios: true,
        });
    }
);

it('skips all platforms when the revision is already available or a platform is disabled', async () => {
    github.releaseAssetDetails.mockResolvedValue([uploaded(ios)]);
    github.downloadAsset.mockResolvedValue(JSON.stringify({ versionCode: 6201 }));

    await expect(pendingMobileBuilds('stable', source, { android: false, ios: true })).resolves.toEqual({
        android: false,
        ios: false,
    });
});

it.each([{ channel: 'stable', iosPending: false }] as const)(
    'handles a requested retry of a published $channel TestFlight build',
    async ({ channel, iosPending }) => {
        github.releaseAssetDetails.mockResolvedValue([uploaded(android), uploaded(ios)]);
        github.downloadAsset.mockResolvedValue(JSON.stringify({ versionCode: 6201 }));

        await expect(pendingMobileBuilds(channel, source, { android: true, ios: true }, true)).resolves.toEqual({
            android: false,
            ios: iosPending,
        });
    }
);

it('retries publication when the marker upload left a starter asset', async () => {
    github.releaseAssetDetails.mockResolvedValue([{ name: ios, size: 0, state: 'starter' }]);

    await expect(pendingMobileBuilds('stable', source, { android: false, ios: true })).resolves.toEqual({
        android: false,
        ios: true,
    });
});

async function mobileHistory(changed: string) {
    const cwd = await mkdtemp(path.join(tmpdir(), 'clowdy-mobile-history-'));
    onTestFinished(() => rm(cwd, { recursive: true, force: true }));
    const git = (...args: string[]) =>
        execFileSync(
            'git',
            [
                '-c',
                'user.name=Release Test',
                '-c',
                'user.email=release@example.com',
                '-c',
                'commit.gpgsign=false',
                ...args,
            ],
            { cwd, encoding: 'utf8' }
        ).trim();
    git('init', '-q');
    await mkdir(path.join(cwd, 'apps/mobile'), { recursive: true });
    await writeFile(path.join(cwd, 'apps/mobile/package.json'), '{"version":"0.2.0"}');
    await writeFile(path.join(cwd, 'bun.lock'), '{"packages":{}}');
    git('add', 'apps/mobile/package.json', 'bun.lock');
    git('commit', '-qm', 'Published');
    const published = git('rev-parse', 'HEAD');
    const file = path.join(cwd, changed);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'changed');
    git('add', '--', changed);
    git('commit', '-qm', 'Candidate');
    return { published, candidate: { cwd, revision: git('rev-parse', 'HEAD'), versionCode: 2 }, git };
}

it.each([
    { file: 'notes.md', retry: false, pending: { android: false, ios: false } },
    { file: 'apps/mobile/android/gradle.properties', retry: false, pending: { android: true, ios: false } },
    { file: 'packages/app/src/main.ts', retry: false, pending: { android: false, ios: false } },
    { file: 'notes.md', retry: true, pending: { android: false, ios: false } },
])('plans shell when $file changes and TestFlight retry is $retry', async ({ file, pending, retry }) => {
    const { published, candidate } = await mobileHistory(file);
    github.releaseAssetDetails.mockResolvedValue([uploaded(android), uploaded(ios)]);
    github.downloadAsset.mockResolvedValue(JSON.stringify({ versionCode: 1, revision: published }));

    await expect(pendingMobileBuilds('stable', candidate, { android: true, ios: true }, retry)).resolves.toEqual(
        pending
    );
});

it('uses build numbers when older shell receipts cannot establish an ancestor', async () => {
    const { published, candidate, git } = await mobileHistory('notes.md');
    const divergent = git('commit-tree', '-m', 'Old shell', git('rev-parse', `${published}^{tree}`));
    github.releaseAssetDetails.mockResolvedValue([uploaded(android), uploaded(ios)]);
    github.downloadAsset.mockImplementation(async (_tag: string, name: string) =>
        JSON.stringify(name === android ? { versionCode: 1 } : { versionCode: 1, revision: divergent })
    );

    await expect(pendingMobileBuilds('stable', candidate, { android: true, ios: true })).resolves.toEqual({
        android: true,
        ios: true,
    });
});

it.each([{ channel: 'stable', tag: 'mobile' }] as const)(
    'records a successful $channel TestFlight upload without replacing the APK metadata',
    async ({ channel, tag }) => {
        github.releaseAssetDetails.mockResolvedValue([uploaded(android)]);
        const uploadedFiles: unknown[] = [];
        github.uploadAssets.mockImplementation(async (tag: string, [file]: [string]) => {
            uploadedFiles.push({ tag, file: path.basename(file), contents: JSON.parse(await readFile(file, 'utf8')) });
        });

        await recordTestFlight(channel, 6201, 'tested-main-commit');

        expect(uploadedFiles).toEqual([
            { tag, file: ios, contents: { versionCode: 6201, revision: 'tested-main-commit' } },
        ]);
    }
);

it('can record the first Stable TestFlight upload when Android has never published', async () => {
    github.releaseAssetDetails.mockResolvedValue(undefined);
    github.uploadAssets.mockImplementation(async (tag: string) => {
        expect(github.createPrerelease).toHaveBeenCalledWith(
            expect.objectContaining({ tag, target: 'tested-main-commit' })
        );
    });

    await recordTestFlight('stable', 6201, 'tested-main-commit');

    expect(github.uploadAssets).toHaveBeenCalledWith(
        'mobile',
        [expect.stringMatching(/Clowdy-testflight\.json$/)],
        true
    );
});

it.each([
    { version: '0.1.349', versionCode: 1, pending: true },
    { version: undefined, versionCode: 1, pending: true },
    { version: '0.2.0', versionCode: 1, pending: false },
    { version: '0.3.0', versionCode: 1, pending: false },
    { version: '0.1.349', versionCode: 2, pending: false },
    { version: undefined, versionCode: 3, pending: false },
])('compares shell versions after the build-number retry guard: %j', async ({ version, versionCode, pending }) => {
    const { published, candidate } = await mobileHistory('notes.md');
    github.releaseAssetDetails.mockResolvedValue([uploaded(android), uploaded(ios)]);
    github.downloadAsset.mockResolvedValue(JSON.stringify({ versionCode, version, revision: published }));
    await expect(
        pendingMobileBuilds('stable', { ...candidate, shellVersion: '0.2.0' }, { android: true, ios: true })
    ).resolves.toEqual({ android: pending, ios: pending });
});

it('records a shell version in the existing TestFlight manifest', async () => {
    github.releaseAssetDetails.mockResolvedValue([uploaded(android)]);
    github.uploadAssets.mockImplementation(async (tag: string, [file]: [string]) => {
        expect(tag).toBe('mobile');
        expect(path.basename(file)).toBe('Clowdy-testflight.json');
        expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
            version: '0.2.0',
            versionCode: 6201,
            revision: 'tested-main-commit',
        });
    });
    await recordTestFlight('stable', 6201, 'tested-main-commit', '0.2.0');
    expect(github.uploadAssets).toHaveBeenCalledTimes(1);
});
