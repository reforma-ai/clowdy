import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, test } from 'vitest';

import { sha256 } from '../src/main/bundleManifest';
import { writeTar } from '../src/main/tar';
import { openServers, signServers } from './publish-ota-server';

import type { ReleaseSource } from '../../daemon/server/auto-update-setting';

let dir: string;
beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'server-release-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function packageBytes(
    arch: 'x64' | 'arm64',
    protocol = 3,
    machine = arch === 'x64' ? 62 : 183,
    releaseSource?: ReleaseSource
): Buffer {
    const binary = Buffer.alloc(20);
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]).copy(binary);
    binary[18] = machine;
    const top = `clowdy-server-42-linux-${arch}`;
    return gzipSync(
        writeTar([
            { path: `${top}/VERSION`, data: Buffer.from('42\n') },
            { path: `${top}/ARCH`, data: Buffer.from(`${arch}\n`) },
            { path: `${top}/PROTOCOL`, data: Buffer.from(`${protocol}\n`) },
            { path: `${top}/bun/bun`, data: binary },
            { path: `${top}/rg`, data: binary },
            ...(releaseSource
                ? [{ path: `${top}/RELEASE-SOURCE.json`, data: Buffer.from(JSON.stringify(releaseSource)) }]
                : []),
        ])
    );
}

test.each([undefined, 'dev'] as const)(
    'signs and verifies %s archives and rejects a changed archive',
    async channel => {
        const keys = generateKeyPairSync('ed25519');
        const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
        const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
        const repo = 'fixture/clowdy';
        const otherPublicKey = generateKeyPairSync('ed25519')
            .publicKey.export({ type: 'spki', format: 'pem' })
            .toString();
        const source: ReleaseSource = { repo, publicKey, otherPublicKey, ...(channel ? { channel } : {}) };
        const x64 = packageBytes('x64', 3, undefined, source);
        const arm64 = packageBytes('arm64', 3, undefined, source);
        const xname = 'clowdy-server-42-linux-x64.tar.gz';
        const aname = 'clowdy-server-42-linux-arm64.tar.gz';
        writeFileSync(path.join(dir, xname), x64);
        writeFileSync(path.join(dir, aname), arm64);
        writeFileSync(
            path.join(dir, '.server-unsigned.json'),
            JSON.stringify({
                version: 42,
                protocol: 3,
                archives: {
                    x64: { name: xname, size: x64.length, sha256: sha256(x64) },
                    arm64: { name: aname, size: arm64.length, sha256: sha256(arm64) },
                },
            })
        );
        const expected = [xname, aname, 'server-manifest-42.json'].map(name => path.join(dir, name));
        expect(await signServers(dir, 42, 3, privateKey, publicKey, source)).toEqual(expected);
        expect(await openServers(dir, publicKey, 42, 3, source)).toEqual(expected);
        expect(JSON.parse(readFileSync(expected[2], 'utf8')).signature).toBeTruthy();
        for (const different of [
            { repo: 'different/clowdy' },
            { channel: channel ? undefined : ('dev' as const) },
            { otherPublicKey: undefined },
            { otherPublicKey: publicKey },
        ])
            await expect(openServers(dir, publicKey, 42, 3, { ...source, ...different })).rejects.toThrow(
                'different release source'
            );
        writeFileSync(path.join(dir, aname), Buffer.from('bad'));
        await expect(openServers(dir, publicKey, 42, 3)).rejects.toThrow();
    }
);

test.each([
    ['wrong protocol', packageBytes('x64', 4)],
    ['wrong executable architecture', packageBytes('x64', 3, 183)],
])('refuses to sign a package with %s', async (_label, x64) => {
    const keys = generateKeyPairSync('ed25519');
    const xname = 'clowdy-server-42-linux-x64.tar.gz';
    const aname = 'clowdy-server-42-linux-arm64.tar.gz';
    const arm64 = packageBytes('arm64');
    writeFileSync(path.join(dir, xname), x64);
    writeFileSync(path.join(dir, aname), arm64);
    writeFileSync(
        path.join(dir, '.server-unsigned.json'),
        JSON.stringify({
            version: 42,
            protocol: 3,
            archives: {
                x64: { name: xname, size: x64.length, sha256: sha256(x64) },
                arm64: { name: aname, size: arm64.length, sha256: sha256(arm64) },
            },
        })
    );
    await expect(
        signServers(
            dir,
            42,
            3,
            keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
            keys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
        )
    ).rejects.toThrow();
});
