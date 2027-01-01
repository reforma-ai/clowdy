import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';

export type MobileOtaChannel = 'stable' | 'dev';
export type MobileBundleFiles = Record<string, { sha256: string; size: number }>;
export interface MobileManifest {
    format: 1;
    target: 'mobile';
    channel: MobileOtaChannel;
    version: number;
    minShell: string;
    archive: { name: string; sha256: string; size: number };
    files: MobileBundleFiles;
}
export interface SignedMobileManifest {
    body: string;
    signature: string;
}
export const MOBILE_OTA_MANIFEST_FILE = 'manifest.json';
export const mobileOtaTag = (channel: MobileOtaChannel): string =>
    channel === 'stable' ? 'mobile-ota' : 'mobile-ota-dev';
export const mobileBundleArchiveName = (version: number): string => `mobile-bundle-${version}.zip`;
export const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

export function isMobileBundlePath(file: string): boolean {
    return (
        file.length > 0 &&
        !file.startsWith('/') &&
        !/[\\:]|\p{Cc}/u.test(file) &&
        file.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..')
    );
}

const record = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
const size = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const entry = (value: unknown): boolean =>
    record(value) && typeof value.sha256 === 'string' && /^[0-9a-f]{64}$/.test(value.sha256) && size(value.size);

/** Validate the signed domain and every path before any archive access. */
export function parseMobileManifest(json: string): MobileManifest {
    const value: unknown = JSON.parse(json);
    if (
        !record(value) ||
        value.format !== 1 ||
        value.target !== 'mobile' ||
        (value.channel !== 'stable' && value.channel !== 'dev') ||
        !size(value.version) ||
        value.version < 1 ||
        typeof value.minShell !== 'string' ||
        !/^\d+\.\d+\.\d+$/.test(value.minShell) ||
        !entry(value.archive) ||
        !record(value.archive) ||
        value.archive.name !== mobileBundleArchiveName(value.version) ||
        !record(value.files) ||
        !Object.hasOwn(value.files, 'index.html') ||
        !Object.entries(value.files).every(([file, metadata]) => isMobileBundlePath(file) && entry(metadata))
    ) {
        throw new Error('Malformed mobile OTA manifest');
    }
    return value as unknown as MobileManifest;
}

/** PKCS#8 PEM private key, with an explicit Ed25519 algorithm check. */
export function signMobileManifest(manifest: MobileManifest, privateKey: string): SignedMobileManifest {
    const body = JSON.stringify(parseMobileManifest(JSON.stringify(manifest)));
    const key = createPrivateKey(privateKey);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('Mobile OTA requires an Ed25519 private key');
    return { body, signature: sign(null, Buffer.from(body, 'utf8'), key).toString('base64') };
}

/** SPKI PEM public key authenticates the exact UTF-8 body, then validates its domain. */
export function openMobileManifest(raw: string, publicKey: string, expectedChannel: MobileOtaChannel): MobileManifest {
    const envelope: unknown = JSON.parse(raw);
    const key = createPublicKey(publicKey);
    if (
        key.asymmetricKeyType !== 'ed25519' ||
        !record(envelope) ||
        typeof envelope.body !== 'string' ||
        typeof envelope.signature !== 'string' ||
        !/^[A-Za-z0-9+/]{86}==$/.test(envelope.signature) ||
        !verify(null, Buffer.from(envelope.body, 'utf8'), key, Buffer.from(envelope.signature, 'base64'))
    ) {
        throw new Error('Mobile OTA manifest is not signed by the release key');
    }
    const manifest = parseMobileManifest(envelope.body);
    if (manifest.channel !== expectedChannel) throw new Error('Mobile OTA channel mismatch');
    return manifest;
}
