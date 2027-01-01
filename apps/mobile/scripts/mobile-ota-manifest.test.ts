// @vitest-environment node
import { generateKeyPairSync, sign } from 'node:crypto';
import { expect, it } from 'vitest';

import {
    mobileBundleArchiveName,
    mobileOtaTag,
    openMobileManifest,
    parseMobileManifest,
    sha256,
    signMobileManifest,
} from './mobile-ota-manifest';

import type { MobileManifest } from './mobile-ota-manifest';

const keys = generateKeyPairSync('ed25519');
const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const manifest: MobileManifest = {
    format: 1,
    target: 'mobile',
    channel: 'stable',
    version: 42,
    minShell: '0.2.0',
    archive: { name: 'mobile-bundle-42.zip', sha256: sha256(Buffer.from('zip')), size: 3 },
    files: { 'index.html': { sha256: sha256(Buffer.from('web')), size: 3 } },
};
function envelope(value: unknown): string {
    const body = JSON.stringify(value);
    return JSON.stringify({ body, signature: sign(null, Buffer.from(body), keys.privateKey).toString('base64') });
}

it('round trips the Desktop envelope and binds its channel', () => {
    const signed = JSON.stringify(signMobileManifest(manifest, privateKey));
    expect(openMobileManifest(signed, publicKey, 'stable')).toEqual(manifest);
    expect(() => openMobileManifest(signed, publicKey, 'dev')).toThrow('channel');
    expect(mobileOtaTag('stable')).toBe('mobile-ota');
    expect(mobileOtaTag('dev')).toBe('mobile-ota-dev');
    expect(mobileBundleArchiveName(42)).toBe('mobile-bundle-42.zip');
});

it('rejects tampered bodies, signatures and different signing keys', () => {
    const signed = signMobileManifest(manifest, privateKey);
    expect(() =>
        openMobileManifest(JSON.stringify({ ...signed, body: `${signed.body} ` }), publicKey, 'stable')
    ).toThrow();
    expect(() =>
        openMobileManifest(JSON.stringify({ ...signed, signature: 'invalid' }), publicKey, 'stable')
    ).toThrow();
    const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(() => openMobileManifest(JSON.stringify(signed), other, 'stable')).toThrow();
});

it.each([
    { format: 2 },
    { target: 'desktop' },
    { channel: 'nightly' },
    { version: 0 },
    { version: 1.5 },
    { version: Number.MAX_SAFE_INTEGER + 1 },
    { minShell: '0.2.0-dev' },
    { minShell: null },
    { archive: { ...manifest.archive, name: 'mobile-bundle-43.zip' } },
    { archive: { ...manifest.archive, sha256: 'a' } },
    { archive: { ...manifest.archive, size: -1 } },
    { files: {} },
    { files: [] },
    { files: { 'index.html': { size: 0 } } },
])('rejects a signed malformed domain or field: %j', patch => {
    expect(() => openMobileManifest(envelope({ ...manifest, ...patch }), publicKey, 'stable')).toThrow();
});

it.each([
    '',
    '/root',
    '../root',
    'assets/../root',
    'assets\\root',
    'a\nfile',
    'a\u007ffile',
    'a\u0085file',
    'a//b',
    './a',
    'C:/file',
])('rejects unsafe signed path %j', file => {
    expect(() =>
        openMobileManifest(
            envelope({ ...manifest, files: { ...manifest.files, [file]: manifest.files['index.html'] } }),
            publicKey,
            'stable'
        )
    ).toThrow();
});

it.each(['null', '[]', '1', '"text"'])('rejects malformed JSON shapes %s', raw => {
    expect(() => parseMobileManifest(raw)).toThrow();
    expect(() => openMobileManifest(raw, publicKey, 'stable')).toThrow();
});

it('refuses another signing algorithm', () => {
    const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
        .privateKey.export({ type: 'pkcs8', format: 'pem' })
        .toString();
    expect(() => signMobileManifest(manifest, key)).toThrow('Ed25519');
});
