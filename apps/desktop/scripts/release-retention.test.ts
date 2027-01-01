import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { signManifest } from '../src/main/bundleManifest';
import { signServerManifest } from '../src/main/serverManifest';
import * as github from './github';
import { planReleaseRetention, retainReleases } from './release-retention';

import type { Release } from './github';

vi.mock('./github', () => ({
    deleteAsset: vi.fn(),
    deleteRelease: vi.fn(),
    downloadAsset: vi.fn(),
    latestReleaseTag: vi.fn(),
    listReleases: vi.fn(),
    releaseAssetDetails: vi.fn(),
}));

const keys = generateKeyPairSync('ed25519');
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const sha256 = '0'.repeat(64);

const asset = (name: string, size = 100) => ({ name, size, state: 'uploaded' });
const bundle = (version: number) => asset(`bundle-${version}.tar.gz`);
const release = (tagName: string, isPrerelease = tagName.startsWith('server-'), isDraft = false): Release => ({
    tagName,
    isPrerelease,
    isDraft,
});

function announcement(version: number, minShell = '1.0.0'): string {
    return JSON.stringify(
        signManifest(
            {
                version,
                minShell,
                protocol: 1,
                archive: { ...bundle(version), sha256 },
                files: { 'renderer/index.html': { size: 1, sha256 } },
            },
            privateKey
        )
    );
}

function linux(version: number) {
    return [
        asset(`server-manifest-${version}.json`),
        asset(`clowdy-server-${version}-linux-x64.tar.gz`),
        asset(`clowdy-server-${version}-linux-arm64.tar.gz`),
    ];
}

function serverManifest(name: string) {
    const match = /^server-manifest-(\d+)\.json$/.exec(name);
    if (!match) throw new Error(`Unexpected server manifest: ${name}`);
    const version = Number(match[1]);
    const [, x64, arm64] = linux(version);
    return signServerManifest(
        {
            version,
            protocol: 1,
            archives: { x64: { ...x64, sha256 }, arm64: { ...arm64, sha256 } },
        },
        privateKey
    );
}

function shellAssets(tag: string, version: number, hasLinux = true) {
    return [
        asset('Clowdy-Setup.exe'),
        asset('Clowdy-x64.dmg'),
        asset('Clowdy-arm64.dmg'),
        asset(`clowdy-${tag.slice(1)}-arm64.nsis.7z`),
        asset(`clowdy-${tag.slice(1)}-x64.nsis.7z`),
        bundle(version),
        asset('manifest.json'),
        ...(hasLinux ? linux(version) : []),
    ];
}

function stable({
    unrelated = false,
    foreignBundle = false,
    activeLinux = true,
    shellMirror = false,
    invalidShell = false,
} = {}) {
    vi.mocked(github.latestReleaseTag).mockResolvedValue('v0.1.10');
    vi.mocked(github.listReleases).mockResolvedValue([
        release('v0.1.8'),
        release('v0.1.9'),
        release('v0.1.10'),
        release('v0.1.11', false, true),
        release('v0.2.0-preview', true),
        release('server-39'),
        release('server-40'),
        release('server-41'),
        release('server-42'),
        release('server-43'),
        release('server-dev-25'),
        release('mobile', true),
        release('mobile-ota', true),
        release('mobile-ota-dev', true),
    ]);
    vi.mocked(github.downloadAsset).mockImplementation(async (tag, name) => {
        if (name.startsWith('server-manifest-')) return serverManifest(name);
        if (tag === 'v0.1.10') return announcement(shellMirror ? 39 : 41, invalidShell ? '0.1.8' : '0.1.10');
        if (tag === 'v0.1.9') return announcement(40, '0.1.9');
        if (tag === 'v0.1.8') return announcement(38, '0.1.8');
        return announcement(42);
    });
    vi.mocked(github.releaseAssetDetails).mockImplementation(async tag => {
        if (tag === 'ota')
            return [bundle(38), bundle(40), bundle(42), bundle(43), asset('bundle-00041.tar.gz'), asset('notes.txt')];
        if (tag === 'v0.1.10') return shellAssets(tag, shellMirror ? 39 : 41, !shellMirror);
        if (tag === 'v0.1.9') return shellAssets(tag, 40);
        if (tag === 'v0.1.8')
            return [
                ...shellAssets(tag, 38),
                ...(unrelated ? [asset('notes.txt')] : []),
                ...(foreignBundle ? [bundle(900)] : []),
            ];
        if (tag === 'server-39') return [...linux(39), ...(unrelated ? [asset('preview.zip')] : [])];
        if (tag === 'server-42') return activeLinux ? linux(42) : linux(42).slice(0, 1);
        if (tag === 'server-41') return linux(41);
        if (tag === 'server-40') return linux(40);
        return undefined;
    });
}

describe('published release retention', () => {
    beforeEach(() => vi.resetAllMocks());

    test('keeps Latest, the previous shell, and both retained Stable OTA Linux mirrors', async () => {
        stable();

        await expect(planReleaseRetention('stable', publicKey)).resolves.toEqual({
            releases: ['v0.1.8', 'server-39'],
            assets: [{ tag: 'ota', name: 'bundle-38.tar.gz' }],
        });
    });

    test('leaves mobile shell and OTA feeds to their own publishers', async () => {
        stable();

        await retainReleases('stable', publicKey, true);

        for (const tag of ['mobile', 'mobile-ota', 'mobile-ota-dev']) {
            expect(github.releaseAssetDetails).not.toHaveBeenCalledWith(tag);
            expect(github.downloadAsset).not.toHaveBeenCalledWith(tag, expect.anything());
            expect(github.deleteRelease).not.toHaveBeenCalledWith(tag);
            expect(github.deleteAsset).not.toHaveBeenCalledWith(tag, expect.anything());
        }
    });

    test('keeps old releases with unrelated attachments', async () => {
        stable({ unrelated: true });

        await expect(planReleaseRetention('stable', publicKey)).resolves.toMatchObject({ releases: [] });
    });

    test('keeps an old shell attachment from a different bundle version', async () => {
        stable({ foreignBundle: true });

        await expect(planReleaseRetention('stable', publicKey)).resolves.toMatchObject({ releases: ['server-39'] });
    });

    test('protects a versioned Linux release if Latest needs it as a fallback', async () => {
        stable({ shellMirror: true });

        await expect(planReleaseRetention('stable', publicKey)).resolves.toMatchObject({ releases: ['v0.1.8'] });
    });

    test('a preview never deletes releases or assets', async () => {
        stable();

        await retainReleases('stable', publicKey);
        expect(github.deleteRelease).not.toHaveBeenCalled();
        expect(github.deleteAsset).not.toHaveBeenCalled();
    });

    test('apply deletes only the planned release records and versioned assets', async () => {
        stable();

        await retainReleases('stable', publicKey, true);
        expect(vi.mocked(github.deleteRelease).mock.calls).toEqual([['v0.1.8'], ['server-39']]);
        expect(vi.mocked(github.deleteAsset).mock.calls).toEqual([['ota', 'bundle-38.tar.gz']]);
    });

    test('keeps Nightly history against each pointer and skips an incomplete previous server release', async () => {
        vi.mocked(github.listReleases).mockResolvedValue([
            release('v1.0.0'),
            release('server-10'),
            release('server-dev-69'),
            release('server-dev-70'),
            release('server-dev-71'),
            release('server-dev-72'),
            release('server-dev-73'),
            release('mobile', true),
            release('mobile-ota', true),
            release('mobile-ota-dev', true),
        ]);
        vi.mocked(github.downloadAsset).mockImplementation(async (tag, name) =>
            name.startsWith('server-manifest-') ? serverManifest(name) : announcement(tag === 'ota-dev' ? 47 : 72)
        );
        vi.mocked(github.releaseAssetDetails).mockImplementation(async tag => {
            if (tag === 'ota-dev') return [bundle(44), bundle(46), bundle(47)];
            if (tag === 'server-dev-71')
                return [asset('server-manifest-71.json'), asset('clowdy-server-71-linux-arm64.tar.gz', 5)];
            return linux(Number(tag.slice('server-dev-'.length)));
        });

        await expect(planReleaseRetention('nightly', publicKey)).resolves.toEqual({
            releases: ['server-dev-71', 'server-dev-69'],
            assets: [{ tag: 'ota-dev', name: 'bundle-44.tar.gz' }],
        });
        for (const tag of ['mobile', 'mobile-ota', 'mobile-ota-dev']) {
            expect(github.releaseAssetDetails).not.toHaveBeenCalledWith(tag);
            expect(github.downloadAsset).not.toHaveBeenCalledWith(tag, expect.anything());
        }
    });

    test('cleans Linux Nightly even when Desktop Nightly has never published', async () => {
        vi.mocked(github.listReleases).mockResolvedValue([release('server-dev-40'), release('server-dev-41')]);
        vi.mocked(github.downloadAsset).mockImplementation(async (_, name) =>
            name.startsWith('server-manifest-') ? serverManifest(name) : announcement(41)
        );
        vi.mocked(github.releaseAssetDetails).mockImplementation(async tag =>
            tag === 'ota-dev' ? undefined : linux(tag === 'server-dev-41' ? 41 : 40)
        );

        await expect(planReleaseRetention('nightly', publicKey)).resolves.toEqual({ releases: [], assets: [] });
        expect(github.downloadAsset).not.toHaveBeenCalledWith('ota-dev', 'manifest.json');
    });

    test('refuses all deletions when a signed feed points to a missing active asset', async () => {
        stable();
        vi.mocked(github.releaseAssetDetails).mockResolvedValue([bundle(40)]);

        await expect(retainReleases('stable', publicKey, true)).rejects.toThrow('current bundle');
        expect(github.deleteRelease).not.toHaveBeenCalled();
        expect(github.deleteAsset).not.toHaveBeenCalled();
    });

    test('refuses all deletions when a signed feed points to an incomplete active Linux release', async () => {
        stable({ activeLinux: false });

        await expect(retainReleases('stable', publicKey, true)).rejects.toThrow('current stable Linux bundle');
        expect(github.deleteRelease).not.toHaveBeenCalled();
        expect(github.deleteAsset).not.toHaveBeenCalled();
    });

    test('refuses an incompatible bootstrap for Latest', async () => {
        stable({ invalidShell: true });

        await expect(retainReleases('stable', publicKey, true)).rejects.toThrow('current shell installer');
        expect(github.deleteRelease).not.toHaveBeenCalled();
        expect(github.deleteAsset).not.toHaveBeenCalled();
    });

    test('refuses an announcement signed with a different key', async () => {
        stable();
        const unknown = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();

        await expect(retainReleases('stable', unknown, true)).rejects.toThrow();
        expect(github.deleteRelease).not.toHaveBeenCalled();
        expect(github.deleteAsset).not.toHaveBeenCalled();
    });
});
