import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import { sha256, signManifest } from '../bundleManifest';
import { signServerManifest } from '../serverManifest';
import { downloadServerPackage, type PackageSource } from './packages';

const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const bytes = Buffer.from('server package');
const manifest = signServerManifest(
    {
        version: 42,
        protocol: 7,
        archives: {
            x64: { name: 'clowdy-server-42-linux-x64.tar.gz', size: bytes.length, sha256: sha256(bytes) },
            arm64: { name: 'clowdy-server-42-linux-arm64.tar.gz', size: bytes.length, sha256: sha256(bytes) },
        },
    },
    privateKey
);

function source(fetch: PackageSource['fetch']): PackageSource {
    return { repo: 'reforma-ai/clowdy', shellVersion: '0.1.4', bundleVersion: 42, protocol: 7, publicKey, fetch };
}

describe('downloadServerPackage', () => {
    it('returns only the verified archive for the selected architecture', async () => {
        const fetch = vi.fn(async (url: string) => new Response(url.endsWith('.json') ? manifest : bytes));
        expect(await downloadServerPackage(source(fetch), 'arm64')).toEqual(new Uint8Array(bytes));
        expect(fetch.mock.calls.map(([url]) => url)).toEqual([
            'https://github.com/reforma-ai/clowdy/releases/download/server-42/server-manifest-42.json',
            'https://github.com/reforma-ai/clowdy/releases/download/server-42/clowdy-server-42-linux-arm64.tar.gz',
        ]);
    });

    it('rejects changed archive bytes', async () => {
        const fetch = async (url: string) => new Response(url.endsWith('.json') ? manifest : Buffer.from('bad'));
        await expect(downloadServerPackage(source(fetch), 'x64')).rejects.toThrow();
    });

    it('rejects metadata for a different running bundle', async () => {
        const fetch = async () => new Response(manifest);
        await expect(downloadServerPackage({ ...source(fetch), bundleVersion: 43 }, 'x64')).rejects.toThrow();
    });

    it('rejects a manifest signed by another key before fetching an archive', async () => {
        const other = generateKeyPairSync('ed25519', {
            publicKeyEncoding: { type: 'spki', format: 'pem' },
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        });
        const fetch = vi.fn(async () => new Response(manifest));

        await expect(downloadServerPackage({ ...source(fetch), publicKey: other.publicKey }, 'x64')).rejects.toThrow();
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('reports unavailable packages without trying the latest release', async () => {
        const fetch = vi.fn(async (_url: string) => new Response(null, { status: 404 }));

        await expect(downloadServerPackage(source(fetch), 'x64')).rejects.toThrow('No server package');
        expect(fetch.mock.calls.map(([url]) => url)).toEqual([
            'https://github.com/reforma-ai/clowdy/releases/download/server-42/server-manifest-42.json',
            'https://github.com/reforma-ai/clowdy/releases/download/v0.1.4/server-manifest-42.json',
        ]);
    });

    it('uses only the supplying shell release if the versioned server release is absent', async () => {
        const fetch = vi.fn(async (url: string) => {
            if (url.includes('/server-42/')) return new Response(null, { status: 404 });
            return new Response(url.endsWith('.json') ? manifest : bytes);
        });
        expect(await downloadServerPackage(source(fetch), 'x64')).toEqual(new Uint8Array(bytes));
        expect(fetch.mock.calls[1][0]).toContain('/v0.1.4/server-manifest-42.json');
    });
});

describe('Dev server bootstrap', () => {
    const announcement = (version = 42, protocol = 7) =>
        JSON.stringify(
            signManifest(
                {
                    version,
                    protocol,
                    minShell: '99.0.0',
                    archive: { name: `bundle-${version}.tar.gz`, size: 1, sha256: 'a'.repeat(64) },
                    files: Object.fromEntries(
                        Array.from({ length: 1500 }, (_, index) => [
                            `renderer/asset-${index}.js`,
                            { size: 1, sha256: 'a'.repeat(64) },
                        ])
                    ),
                },
                privateKey
            )
        );

    it('verifies the server announcement and downloads only the newer immutable Dev architecture', async () => {
        const devBody = JSON.parse(JSON.parse(manifest).body);
        devBody.version = 43;
        devBody.archives.x64.name = 'clowdy-server-43-linux-x64.tar.gz';
        devBody.archives.arm64.name = 'clowdy-server-43-linux-arm64.tar.gz';
        const devManifest = signServerManifest(devBody, privateKey);
        const fetch = vi.fn(
            async (url: string) =>
                new Response(
                    url.endsWith('/manifest.json') ? announcement(43) : url.endsWith('.json') ? devManifest : bytes
                )
        );
        expect(await downloadServerPackage({ ...source(fetch), channel: 'dev' }, 'arm64')).toEqual(
            new Uint8Array(bytes)
        );
        expect(fetch.mock.calls.map(([url]) => url)).toEqual([
            'https://github.com/reforma-ai/clowdy/releases/download/server-dev/manifest.json',
            'https://github.com/reforma-ai/clowdy/releases/download/server-dev-43/server-manifest-43.json',
            'https://github.com/reforma-ai/clowdy/releases/download/server-dev-43/clowdy-server-43-linux-arm64.tar.gz',
        ]);
    });

    it.each([
        ['older', 41, 7],
        ['incompatible', 42, 8],
    ] as const)('refuses an %s announcement before requesting packages', async (_reason, version, protocol) => {
        const fetch = vi.fn(async () => new Response(announcement(version, protocol)));
        await expect(downloadServerPackage({ ...source(fetch), channel: 'dev' }, 'x64')).rejects.toThrow();
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('never falls back to Stable for missing Dev metadata or a wrong channel key', async () => {
        for (const response of [() => new Response(null, { status: 404 }), () => new Response(announcement())]) {
            const fetch = vi.fn(async () => response());
            const other = generateKeyPairSync('ed25519', {
                publicKeyEncoding: { type: 'spki', format: 'pem' },
                privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
            });
            await expect(
                downloadServerPackage({ ...source(fetch), channel: 'dev', publicKey: other.publicKey }, 'x64')
            ).rejects.toThrow();
            expect(fetch).toHaveBeenCalledTimes(1);
        }
    });
});
