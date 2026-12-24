import { openManifest } from '../bundleManifest';
import {
    openServerManifest,
    type ServerArchitecture,
    serverManifestName,
    verifyServerArchive,
} from '../serverManifest';

const MANIFEST_LIMIT = 128 * 1024;
const ANNOUNCEMENT_LIMIT = 4 * 1024 * 1024;
const ARCHIVE_LIMIT = 1024 * 1024 * 1024;

/** Fixed release locations and the running bundle are supplied by the main process, never by the renderer. */
export interface PackageSource {
    repo: string;
    channel?: 'stable' | 'dev';
    shellVersion: string;
    bundleVersion: number;
    protocol: number;
    publicKey: string;
    fetch: (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;
}

async function readLimited(response: Response, limit: number): Promise<Uint8Array> {
    if (!response.ok || !response.body) throw new Error('Could not download the server package');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            length += value.length;
            if (length > limit) throw new Error('The server download is too large');
            chunks.push(value);
        }
    } finally {
        await reader.cancel().catch(() => undefined);
    }

    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }
    return bytes;
}

/** Download only an archive authenticated for this exact running bundle and architecture. */
export async function downloadServerPackage(
    source: PackageSource,
    arch: ServerArchitecture,
    cancellation?: AbortSignal
): Promise<Uint8Array> {
    const { repo, shellVersion, bundleVersion, protocol, publicKey } = source;
    if (
        !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
        !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(shellVersion) ||
        !publicKey
    ) {
        throw new Error('Server packages are unavailable in this build');
    }
    let version = bundleVersion;
    const root = `https://github.com/${repo}/releases/download`;
    const timeout = AbortSignal.timeout(300_000);
    const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
    if (source.channel === 'dev') {
        const announcement = openManifest(
            new TextDecoder().decode(
                await readLimited(
                    await source.fetch(`${root}/server-dev/manifest.json`, { signal }),
                    ANNOUNCEMENT_LIMIT
                )
            ),
            publicKey
        );
        if (announcement.protocol !== protocol || announcement.version < bundleVersion)
            throw new Error('No compatible Dev server package is available');
        version = announcement.version;
    }
    const name = serverManifestName(version);
    let base = `${root}/${source.channel === 'dev' ? 'server-dev' : 'server'}-${version}`;
    let response = await source.fetch(`${base}/${name}`, { signal });
    if (response.status === 404 && source.channel !== 'dev') {
        base = `${root}/v${shellVersion}`;
        response = await source.fetch(`${base}/${name}`, { signal });
    }
    if (response.status === 404)
        throw new Error(
            'No server package is published for this app bundle. Update Clowdy or use the manual setup guide'
        );
    const manifestBytes = await readLimited(response, MANIFEST_LIMIT);
    const manifest = openServerManifest(new TextDecoder().decode(manifestBytes), publicKey, version, protocol);
    const archive = manifest.archives[arch];
    if (archive.size > ARCHIVE_LIMIT) throw new Error('The server package is too large');
    const bytes = await readLimited(await source.fetch(`${base}/${archive.name}`, { signal }), archive.size);
    verifyServerArchive(manifest, arch, bytes);
    return bytes;
}
