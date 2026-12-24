import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import { RELEASE_SOURCE_FILE, validateReleaseSource } from '../../daemon/server/auto-update-setting';
import { sha256 } from '../src/main/bundleManifest';
import {
    openServerManifest,
    serverManifestName,
    signServerManifest,
    verifyServerArchive,
} from '../src/main/serverManifest';
import { readTar } from '../src/main/tar';

import type { ReleaseSource } from '../../daemon/server/auto-update-setting';
import type { ServerArchitecture, ServerManifest } from '../src/main/serverManifest';

/** Build without exposing the release signing key to the build toolchain. */
export async function buildServers(
    dir: string,
    version: number,
    protocol: number,
    releaseSource?: ReleaseSource
): Promise<ServerManifest> {
    const { buildServerPackage } = await import('../../daemon/scripts/server-bundle');
    const archives = {} as ServerManifest['archives'];
    for (const arch of ['x64', 'arm64'] as const) {
        const result = await buildServerPackage(dir, String(version), `linux-${arch}`, releaseSource);
        const bytes = await readFile(result.tarball);
        archives[arch] = { name: path.basename(result.tarball), size: bytes.length, sha256: sha256(bytes) };
    }
    const manifest = { version, protocol, archives };
    await writeFile(path.join(dir, '.server-unsigned.json'), JSON.stringify(manifest));
    return manifest;
}

export async function signServers(
    dir: string,
    version: number,
    protocol: number,
    privateKey: string,
    publicKey: string,
    repo?: string,
    channel?: 'dev'
): Promise<string[]> {
    const unsigned = JSON.parse(await readFile(path.join(dir, '.server-unsigned.json'), 'utf8')) as ServerManifest;
    const signed = signServerManifest(unsigned, privateKey);
    const manifest = openServerManifest(signed, publicKey, version, protocol);
    const files = await verifyServers(
        dir,
        manifest,
        repo ? { repo, publicKey, ...(channel ? { channel } : {}) } : undefined
    );
    const name = serverManifestName(version);
    await writeFile(path.join(dir, name), signed);
    return [...files, path.join(dir, name)];
}

export async function verifyServers(
    dir: string,
    manifest: ServerManifest,
    releaseSource?: ReleaseSource
): Promise<string[]> {
    const files: string[] = [];
    const expectedSource = releaseSource && validateReleaseSource(releaseSource);
    for (const arch of ['x64', 'arm64'] as ServerArchitecture[]) {
        const file = path.join(dir, manifest.archives[arch].name);
        const bytes = await readFile(file);
        verifyServerArchive(manifest, arch, bytes);
        const entries = readTar(gunzipSync(bytes));
        const top = `clowdy-server-${manifest.version}-linux-${arch}`;
        const entry = (name: string): Uint8Array => {
            const matches = entries.filter(item => item.path === `${top}/${name}`);
            if (matches.length !== 1) throw new Error(`Server archive lacks a unique ${name}`);
            return matches[0]!.data;
        };
        for (const [name, expected] of [
            ['VERSION', String(manifest.version)],
            ['ARCH', arch],
            ['PROTOCOL', String(manifest.protocol)],
        ]) {
            if (Buffer.from(entry(name!)).toString('utf8').trim() !== expected)
                throw new Error(`Server archive has an incompatible ${name}`);
        }
        for (const name of ['bun/bun', 'rg']) {
            const binary = entry(name);
            const machine = arch === 'x64' ? 62 : 183;
            if (
                binary.length < 20 ||
                !Buffer.from(binary.subarray(0, 6)).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1])) ||
                binary[18] !== machine ||
                binary[19] !== 0
            )
                throw new Error(`Server archive has an incompatible ${name}`);
        }
        if (expectedSource) {
            const embedded = validateReleaseSource(
                JSON.parse(Buffer.from(entry(RELEASE_SOURCE_FILE)).toString('utf8'))
            );
            if (
                embedded.repo !== expectedSource.repo ||
                embedded.publicKey !== expectedSource.publicKey ||
                embedded.channel !== expectedSource.channel
            )
                throw new Error('Server archive carries a different release source');
        }
        files.push(file);
    }
    return files;
}

export async function openServers(
    dir: string,
    publicKey: string,
    version: number,
    protocol: number,
    repo?: string,
    channel?: 'dev'
): Promise<string[]> {
    const name = serverManifestName(version);
    const manifest = openServerManifest(await readFile(path.join(dir, name), 'utf8'), publicKey, version, protocol);
    return [
        ...(await verifyServers(
            dir,
            manifest,
            repo ? { repo, publicKey, ...(channel ? { channel } : {}) } : undefined
        )),
        path.join(dir, name),
    ];
}
