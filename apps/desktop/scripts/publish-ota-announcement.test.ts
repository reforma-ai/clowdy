import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { signManifest } from '../src/main/bundleManifest';
import { publishServerAnnouncement, shouldAdvanceServerAnnouncement } from './publish-ota';

const remote = vi.hoisted(() => ({ assets: new Map<string, string>(), releases: new Set<string>(), fail: false }));
vi.mock('./github', () => ({
    downloadAsset: async (tag: string, name: string) => remote.assets.get(`${tag}/${name}`),
    releaseAssets: async (tag: string) => (remote.releases.has(tag) ? [] : undefined),
    createPrerelease: async ({ tag }: { tag: string }) => {
        remote.releases.add(tag);
    },
    uploadAssets: async (tag: string, files: string[]) => {
        if (remote.fail) throw new Error('Interrupted upload');
        const { readFile } = await import('node:fs/promises');
        remote.assets.set(`${tag}/manifest.json`, await readFile(files[0], 'utf8'));
    },
}));

const pair = generateKeyPairSync('ed25519');
const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
function announcement(version: number, protocol = 1, key = privateKey): string {
    return JSON.stringify(
        signManifest(
            {
                version,
                protocol,
                minShell: '0.2.0',
                archive: { name: `bundle-${version}.tar.gz`, size: 0, sha256: '0'.repeat(64) },
                files: {},
            },
            key
        )
    );
}
let dir: string;
let file: string;
beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'announcement-'));
    file = path.join(dir, 'manifest.json');
    remote.assets.clear();
    remote.releases.clear();
    remote.fail = false;
    await writeFile(file, announcement(42));
});
afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
});

test.each([undefined, 41, 42, 43])('advances only a missing or older announcement (%s)', version => {
    expect(
        shouldAdvanceServerAnnouncement(version === undefined ? undefined : announcement(version), publicKey, 42, 1)
    ).toBe(version === undefined || version < 42);
});

test('rejects a conflicting protocol for an existing version', () => {
    expect(() => shouldAdvanceServerAnnouncement(announcement(42, 2), publicKey, 42, 1)).toThrow();
});

test('rejects an announcement signed by the Stable key', () => {
    const stable = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(() => shouldAdvanceServerAnnouncement(announcement(41, 1, stable), publicKey, 42, 1)).toThrow();
});

test('publishes only the independent server feed and retries an interrupted announcement', async () => {
    remote.assets.set('ota/manifest.json', 'stable');
    remote.assets.set('ota-dev/manifest.json', 'desktop');
    remote.fail = true;
    await expect(publishServerAnnouncement(file, publicKey, 42, 1, 'checkout-sha')).rejects.toThrow();
    expect(remote.assets.has('server-dev/manifest.json')).toBe(false);
    remote.fail = false;
    await publishServerAnnouncement(file, publicKey, 42, 1, 'checkout-sha');
    expect(Object.fromEntries(remote.assets)).toEqual({
        'ota/manifest.json': 'stable',
        'ota-dev/manifest.json': 'desktop',
        'server-dev/manifest.json': announcement(42),
    });
});

test('an old retry preserves a newer server announcement', async () => {
    remote.assets.set('server-dev/manifest.json', announcement(43));
    await publishServerAnnouncement(file, publicKey, 42, 1, 'old-sha');
    expect(remote.assets.get('server-dev/manifest.json')).toBe(announcement(43));
});

test.each([
    [41, 1],
    [42, 2],
])('rejects prepared version or protocol mismatch %s/%s', async (version, protocol) => {
    await expect(publishServerAnnouncement(file, publicKey, version, protocol, 'sha')).rejects.toThrow();
    expect(remote.assets.size).toBe(0);
});
