import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, test } from 'vitest';

import { sha256 } from './bundleManifest';
import { openServerManifest, serverManifestName, signServerManifest, verifyServerArchive } from './serverManifest';

const keys = generateKeyPairSync('ed25519');
const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const bytes = Buffer.from('server');
const manifest = {
    version: 42,
    protocol: 3,
    archives: {
        x64: { name: 'clowdy-server-42-linux-x64.tar.gz', size: 6, sha256: sha256(bytes) },
        arm64: { name: 'clowdy-server-42-linux-arm64.tar.gz', size: 6, sha256: sha256(bytes) },
    },
};

describe('signed server packages', () => {
    test('selects both architectures for the exact running bundle', () => {
        const opened = openServerManifest(signServerManifest(manifest, privateKey), publicKey, 42, 3);
        verifyServerArchive(opened, 'x64', bytes);
        verifyServerArchive(opened, 'arm64', bytes);
        expect([serverManifestName(42), opened]).toEqual(['server-manifest-42.json', manifest]);
    });
    test('rejects a modified signed body', () => {
        const signed = JSON.parse(signServerManifest(manifest, privateKey));
        signed.body = signed.body.replace('42', '43');
        expect(() => openServerManifest(JSON.stringify(signed), publicKey, 42, 3)).toThrow();
    });
    test('rejects another bundle or protocol', () => {
        const signed = signServerManifest(manifest, privateKey);
        expect(() => openServerManifest(signed, publicKey, 43, 3)).toThrow();
        expect(() => openServerManifest(signed, publicKey, 42, 4)).toThrow();
    });
    test('rejects an archive substituted for the other architecture', () => {
        const altered = { ...manifest, archives: { ...manifest.archives, arm64: manifest.archives.x64 } };
        expect(() => openServerManifest(signServerManifest(altered, privateKey), publicKey, 42, 3)).toThrow();
    });
    test('rejects tampered archive bytes', () => {
        const opened = openServerManifest(signServerManifest(manifest, privateKey), publicKey, 42, 3);
        expect(() => verifyServerArchive(opened, 'x64', Buffer.from('Server'))).toThrow();
    });
});
