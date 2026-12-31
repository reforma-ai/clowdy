import { afterEach, beforeEach, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { sha256, signManifest } from '../../desktop/src/main/bundleManifest';
import { signServerManifest } from '../../desktop/src/main/serverManifest';
import { discoverAutoUpdate, downloadAutoUpdate, verifyPreparedUpdate } from './auto-update-download';

const keyPair = () =>
    generateKeyPairSync('ed25519', {
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
const { privateKey, publicKey } = keyPair();
const root = 'https://github.com/fixture/clowdy/releases';
const source = { repo: 'fixture/clowdy', publicKey };
const payload = 'the signed arm64 package';
let dir: string;
let destination: string;

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'clowdy-auto-update-'));
    destination = join(dir, 'update.tar.gz');
});

afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
});

function announcement(version: number, key = privateKey): string {
    return JSON.stringify(
        signManifest(
            {
                version,
                minShell: '2.1.0',
                protocol: 3,
                archive: { name: `bundle-${version}.tar.gz`, sha256: 'a'.repeat(64), size: 100 },
                files: {},
            },
            key
        )
    );
}

function serverManifest(version: number): string {
    const record = (arch: string) => ({
        name: `clowdy-server-${version}-linux-${arch}.tar.gz`,
        size: payload.length,
        sha256: sha256(Buffer.from(payload)),
    });
    return signServerManifest(
        { version, protocol: 3, archives: { arm64: record('arm64'), x64: record('x64') } },
        privateKey
    );
}

function download(assets: Record<string, string>, skipThroughVersion = 0, expectedVersion?: number) {
    return downloadAutoUpdate({
        source,
        arch: 'arm64',
        installedVersion: 40,
        skipThroughVersion,
        expectedVersion,
        destination,
        request: async url => {
            const body = assets[url];
            return body === undefined ? new Response(null, { status: 404 }) : new Response(body);
        },
    });
}

test('downloads the exact architecture archive for the newer stable shell release', async () => {
    const release = await download({
        [`${root}/download/ota/manifest.json`]: announcement(41),
        [`${root}/latest/download/manifest.json`]: announcement(42),
        [`${root}/download/v2.1.0/server-manifest-42.json`]: serverManifest(42),
        [`${root}/download/v2.1.0/clowdy-server-42-linux-arm64.tar.gz`]: payload,
    });
    expect({ release, content: await readFile(destination, 'utf8') }).toEqual({
        release: { version: 42, protocol: 3 },
        content: 'the signed arm64 package',
    });
});

test('skips the release whose upgrade failed its health check', async () => {
    expect(await download({ [`${root}/download/ota/manifest.json`]: announcement(41) }, 41)).toBeUndefined();
});

test('rejects an announcement signed with an untrusted key', async () => {
    await expect(
        download({ [`${root}/download/ota/manifest.json`]: announcement(41, keyPair().privateKey) })
    ).rejects.toThrow();
});

test('rejects a signed server manifest for a different version', async () => {
    await expect(
        download({
            [`${root}/download/ota/manifest.json`]: announcement(41),
            [`${root}/download/server-41/server-manifest-41.json`]: serverManifest(42),
        })
    ).rejects.toThrow();
});

test('rejects and removes an archive whose bytes do not match the signed digest', async () => {
    const failure = await download({
        [`${root}/download/ota/manifest.json`]: announcement(41),
        [`${root}/download/server-41/server-manifest-41.json`]: serverManifest(41),
        [`${root}/download/server-41/clowdy-server-41-linux-arm64.tar.gz`]: 'THE SIGNED ARM64 PACKAGE',
    }).catch(error => error);

    expect({ rejected: failure instanceof Error, retained: await Bun.file(destination).exists() }).toEqual({
        rejected: true,
        retained: false,
    });
});

test('discovery reads signed metadata without requesting the package', async () => {
    const candidate = await discoverAutoUpdate({
        source,
        arch: 'arm64',
        installedVersion: 40,
        skipThroughVersion: 0,
        request: async url => {
            if (url.endsWith('/download/ota/manifest.json')) return new Response(announcement(41));
            if (url.endsWith('/download/server-41/server-manifest-41.json')) return new Response(serverManifest(41));
            if (url.endsWith('.tar.gz')) throw new Error('Discovery requested an archive');
            return new Response(null, { status: 404 });
        },
    });
    expect(candidate && { version: candidate.version, protocol: candidate.protocol }).toEqual({
        version: 41,
        protocol: 3,
    });
});

test('rejects a selected version superseded by a newer announcement', async () => {
    await expect(
        download(
            {
                [`${root}/download/ota/manifest.json`]: announcement(42),
                [`${root}/download/server-42/server-manifest-42.json`]: serverManifest(42),
            },
            0,
            41
        )
    ).rejects.toThrow('The selected server release is no longer available');
    expect(await Bun.file(destination).exists()).toBe(false);
});

test('Dev server discovery and downloads use the independent signed server feed', async () => {
    const update = await downloadAutoUpdate({
        source: { ...source, channel: 'dev' },
        arch: 'arm64',
        installedVersion: 40,
        skipThroughVersion: 0,
        destination,
        expectedVersion: 41,
        request: async url => {
            const assets: Record<string, string> = {
                [`${root}/download/server-dev/manifest.json`]: announcement(41),
                [`${root}/download/server-dev-41/server-manifest-41.json`]: serverManifest(41),
                [`${root}/download/server-dev-41/clowdy-server-41-linux-arm64.tar.gz`]: payload,
            };
            if (!(url in assets)) throw new Error('Dev requested another feed');
            return new Response(assets[url]);
        },
    });
    expect(update).toEqual({ version: 41, protocol: 3 });
    expect(await readFile(destination, 'utf8')).toBe(payload);
});

test('Dev discovery never falls back to Stable when its immutable server release is missing', async () => {
    await expect(
        discoverAutoUpdate({
            source: { ...source, channel: 'dev' },
            arch: 'arm64',
            installedVersion: 40,
            skipThroughVersion: 0,
            request: async url => {
                if (url === `${root}/download/server-dev/manifest.json`) return new Response(announcement(41));
                if (url === `${root}/download/server-dev-41/server-manifest-41.json`)
                    return new Response(null, { status: 404 });
                throw new Error('Dev requested another feed');
            },
        })
    ).rejects.toThrow('Release download failed (HTTP 404)');
});

test('retained preparation verifies offline against the installed key and rejects changed bytes or metadata', async () => {
    await download({
        [`${root}/download/ota/manifest.json`]: announcement(41),
        [`${root}/download/server-41/server-manifest-41.json`]: serverManifest(41),
        [`${root}/download/server-41/clowdy-server-41-linux-arm64.tar.gz`]: payload,
    });
    await verifyPreparedUpdate(destination, source, 'arm64', 41, 3);
    await expect(
        verifyPreparedUpdate(destination, { ...source, publicKey: keyPair().publicKey }, 'arm64', 41, 3)
    ).rejects.toThrow('signature');
    await expect(verifyPreparedUpdate(destination, source, 'arm64', 42, 3)).rejects.toThrow();
    await writeFile(destination, 'modified');
    await expect(verifyPreparedUpdate(destination, source, 'arm64', 41, 3)).rejects.toThrow('manifest');
});
