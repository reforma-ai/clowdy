import { createHash } from 'node:crypto';
import { open, readFile, rm, writeFile } from 'node:fs/promises';

import { MANIFEST_FILE, openManifest } from '../../desktop/src/main/bundleManifest';
import {
    openServerManifest,
    serverManifestName,
    verifyServerArchiveDigest,
} from '../../desktop/src/main/serverManifest';

import type { ServerArchitecture } from '../../desktop/src/main/serverManifest';
import type { ReleaseSource } from './auto-update-setting';

const ARCHIVE_LIMIT = 1024 * 1024 * 1024;
const MANIFEST_LIMIT = 16 * 1024 * 1024;

async function readAsset(
    response: Response,
    limit: number,
    accept: (chunk: Uint8Array) => void | Promise<void>
): Promise<number> {
    if (!response.ok || !response.body) throw new Error(`Release download failed (HTTP ${response.status})`);
    const reader = response.body.getReader();
    let size = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) return size;
            size += value.length;
            if (size > limit) throw new Error('Release download exceeded its size limit');
            await accept(value);
        }
    } finally {
        await reader.cancel().catch(() => undefined);
    }
}

async function manifestText(response: Response): Promise<string> {
    const chunks: Uint8Array[] = [];
    await readAsset(response, MANIFEST_LIMIT, chunk => {
        chunks.push(chunk);
    });
    return Buffer.concat(chunks).toString('utf8');
}

export interface DiscoveryOptions {
    source: ReleaseSource;
    arch: ServerArchitecture;
    installedVersion: number;
    skipThroughVersion: number;
    request?: (url: string, init: { signal: AbortSignal }) => Promise<Response>;
}

/** Discover a signed candidate without downloading its archive or changing the installation. */
export async function discoverAutoUpdate({
    source: { repo, publicKey, channel },
    arch,
    installedVersion,
    skipThroughVersion,
    request = fetch,
}: DiscoveryOptions) {
    const root = `https://github.com/${repo}/releases`;
    const signal = AbortSignal.timeout(20_000);
    const get = (url: string) => request(`${root}/${url}`, { signal });
    const feeds =
        channel === 'dev'
            ? [`download/server-dev/${MANIFEST_FILE}`]
            : [`download/ota/${MANIFEST_FILE}`, `latest/download/${MANIFEST_FILE}`];
    const announced = await Promise.all(
        feeds.map(async path => {
            const response = await get(path);
            if (response.status === 404) {
                await response.body?.cancel();
                return undefined;
            }
            return openManifest(await manifestText(response), publicKey);
        })
    );
    const [release] = announced.sort((a, b) => (b?.version ?? 0) - (a?.version ?? 0));
    if (!release || release.version <= installedVersion || release.version <= skipThroughVersion) return undefined;

    const { version, protocol } = release;
    const manifestName = serverManifestName(version);
    let assets = `download/${channel === 'dev' ? 'server-dev' : 'server'}-${version}`;
    let response = await get(`${assets}/${manifestName}`);
    if (response.status === 404 && channel !== 'dev') {
        await response.body?.cancel();
        assets = `download/v${release.minShell}`;
        response = await get(`${assets}/${manifestName}`);
    }
    const signedManifest = await manifestText(response);
    const manifest = openServerManifest(signedManifest, publicKey, version, protocol);
    const archive = manifest.archives[arch];
    if (archive.size > ARCHIVE_LIMIT) throw new Error('The server package is too large');

    return { version, protocol, manifest, signedManifest, assets };
}

/** Recheck the announcement and verify the exact architecture archive before installation. */
export async function downloadAutoUpdate({
    destination,
    expectedVersion,
    ...options
}: DiscoveryOptions & {
    destination: string;
    expectedVersion?: number;
}): Promise<{ version: number; protocol: number } | undefined> {
    const candidate = await discoverAutoUpdate(options);
    if (expectedVersion !== undefined && candidate?.version !== expectedVersion)
        throw new Error('The selected server release is no longer available');
    if (!candidate) return undefined;
    const { version, protocol, manifest, signedManifest, assets } = candidate;
    const {
        arch,
        request = fetch,
        source: { repo },
    } = options;
    const archive = manifest.archives[arch];
    const signal = AbortSignal.timeout(300_000);
    const get = (path: string) => request(`https://github.com/${repo}/releases/${path}`, { signal });
    const output = await open(destination, 'wx', 0o600);
    try {
        const hash = createHash('sha256');
        const actualSize = await readAsset(await get(`${assets}/${archive.name}`), archive.size, async chunk => {
            hash.update(chunk);
            await output.writeFile(chunk);
        });
        verifyServerArchiveDigest(manifest, arch, actualSize, hash.digest('hex'));
        await output.close();
        await writeFile(`${destination}.manifest`, signedManifest, { mode: 0o600 });
    } catch (error) {
        await output.close().catch(() => undefined);
        await rm(destination, { force: true });
        throw error;
    }
    return { version, protocol };
}

/** Reopen the retained signed metadata and hash the archive again before any resumed activation. */
export async function verifyPreparedUpdate(
    destination: string,
    source: ReleaseSource,
    arch: ServerArchitecture,
    version: number,
    protocol: number
): Promise<void> {
    const manifest = openServerManifest(
        await readFile(`${destination}.manifest`, 'utf8'),
        source.publicKey,
        version,
        protocol
    );
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of Bun.file(destination).stream()) {
        size += chunk.length;
        if (size > ARCHIVE_LIMIT) throw new Error('The server package is too large');
        hash.update(chunk);
    }
    verifyServerArchiveDigest(manifest, arch, size, hash.digest('hex'));
}
