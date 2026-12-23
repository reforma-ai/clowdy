import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';

import { sha256 } from './bundleManifest';

export type ServerArchitecture = 'x64' | 'arm64';
export interface ServerManifest {
    version: number;
    protocol: number;
    archives: Record<ServerArchitecture, { name: string; size: number; sha256: string }>;
}

/** Immutable asset named by the running desktop bundle version. */
export function serverManifestName(version: number): string {
    if (!Number.isSafeInteger(version) || version <= 0) throw new Error('Invalid bundle version');
    return `server-manifest-${version}.json`;
}

export function signServerManifest(manifest: ServerManifest, privateKey: string): string {
    const body = JSON.stringify(manifest);
    return JSON.stringify({
        body,
        signature: sign(null, Buffer.from(body), createPrivateKey(privateKey)).toString('base64'),
    });
}

/** Verify the signature and bind the result to the running bundle and its protocol. Never select another version. */
export function openServerManifest(
    signed: string,
    publicKey: string,
    version: number,
    protocol: number
): ServerManifest {
    const envelope = JSON.parse(signed);
    if (
        !envelope ||
        typeof envelope.body !== 'string' ||
        typeof envelope.signature !== 'string' ||
        !verify(null, Buffer.from(envelope.body), createPublicKey(publicKey), Buffer.from(envelope.signature, 'base64'))
    ) {
        throw new Error('Invalid server manifest signature');
    }
    const manifest = JSON.parse(envelope.body) as ServerManifest;
    if (
        !manifest ||
        !Number.isSafeInteger(version) ||
        version <= 0 ||
        manifest.version !== version ||
        !Number.isSafeInteger(protocol) ||
        protocol <= 0 ||
        manifest.protocol !== protocol ||
        !manifest.archives ||
        Object.keys(manifest.archives).sort().join(',') !== 'arm64,x64'
    ) {
        throw new Error('Incompatible server manifest');
    }
    for (const arch of ['x64', 'arm64'] as const) {
        const archive = manifest.archives[arch];
        if (
            !archive ||
            archive.name !== `clowdy-server-${version}-linux-${arch}.tar.gz` ||
            !Number.isSafeInteger(archive.size) ||
            archive.size <= 0 ||
            typeof archive.sha256 !== 'string' ||
            !/^[a-f0-9]{64}$/.test(archive.sha256)
        ) {
            throw new Error('Malformed server archive metadata');
        }
    }
    return manifest;
}

/** Verify downloaded bytes before transferring or unpacking them. */
export function verifyServerArchive(manifest: ServerManifest, arch: ServerArchitecture, bytes: Uint8Array): void {
    verifyServerArchiveDigest(manifest, arch, bytes.length, sha256(bytes));
}

export function verifyServerArchiveDigest(
    manifest: ServerManifest,
    arch: ServerArchitecture,
    size: number,
    digest: string
): void {
    const archive = manifest.archives[arch];
    if (!archive || size !== archive.size || digest !== archive.sha256) {
        throw new Error('Server archive does not match its manifest');
    }
}
