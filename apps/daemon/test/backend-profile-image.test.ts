import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

import { BackendProfiles } from '../src/backend/profiles';
import { BackendStore } from '../src/backend/store';

const cleanups: (() => void)[] = [];
afterEach(() => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'backend-profile-image-'));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = new BackendStore(directory);
    cleanups.push(() => store.close());
    return { directory, store, userId: store.bootstrap()!.user.id, profiles: new BackendProfiles(store) };
}
function chunk(type: string, payload: Buffer) {
    const bytes = Buffer.alloc(12 + payload.length);
    bytes.writeUInt32BE(payload.length);
    bytes.write(type, 4);
    payload.copy(bytes, 8);
    let crc = 0xffffffff;
    for (const byte of bytes.subarray(4, -4)) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    bytes.writeUInt32BE((crc ^ 0xffffffff) >>> 0, bytes.length - 4);
    return bytes;
}
function png(width = 1, height = 1, raw = Buffer.from([0, 255, 0, 0, 255])) {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 6;
    return Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        chunk('IHDR', header),
        chunk('IDAT', deflateSync(raw)),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}
const data = (bytes: Buffer, type = 'png') => `data:image/${type};base64,${bytes.toString('base64')}`;

test('uploaded PNG survives reopen and removal returns the offline avatar', () => {
    const { directory, profiles, userId } = fixture();
    const dataUrl = data(png());
    expect(profiles.update(userId, { avatar: { kind: 'upload', dataUrl } }).avatar).toEqual({
        kind: 'upload',
        dataUrl,
    });
    const reopened = new BackendStore(directory);
    try {
        expect(new BackendProfiles(reopened).get(userId).avatar).toEqual({ kind: 'upload', dataUrl });
    } finally {
        reopened.close();
    }
    expect(profiles.update(userId, { avatar: { kind: 'gaze' } }).avatar).toEqual({ kind: 'gaze' });
});

test('upload rejects corrupt, malformed, huge and spoofed image data atomically', () => {
    const { profiles, userId } = fixture();
    const name = profiles.get(userId).name;
    const corrupted = png();
    corrupted[corrupted.length - 1] ^= 1;
    const fakeJpeg = Buffer.from('ffd8ffc0000b080001000101011100ffd9', 'hex');
    for (const dataUrl of [
        data(corrupted),
        data(png(2049)),
        data(png(0)),
        data(png(1, 1, Buffer.alloc(0))),
        data(png(), 'jpeg'),
        data(fakeJpeg, 'jpeg'),
        data(Buffer.alloc(65537)),
        `${data(png())}\n`,
        'data:image/svg+xml;base64,PHN2Zy8+',
        'https://example.com/avatar.png',
        'data:image/png;base64,AAAAA',
    ]) {
        expect(() =>
            profiles.update(userId, { name: 'Should not persist', avatar: { kind: 'upload', dataUrl } })
        ).toThrow();
        expect(profiles.get(userId).name).toBe(name);
        expect(profiles.get(userId).avatar).toEqual({ kind: 'gaze' });
    }
});

test('uploaded JPEG accepts the real fixture and rejects a truncated scan', () => {
    const { profiles, userId } = fixture();
    const bytes = readFileSync(new URL('./fixtures/tool-image-dimensions.jpg', import.meta.url));
    const dataUrl = data(bytes, 'jpeg');
    expect(profiles.update(userId, { avatar: { kind: 'upload', dataUrl } }).avatar).toEqual({
        kind: 'upload',
        dataUrl,
    });
    expect(() =>
        profiles.update(userId, { avatar: { kind: 'upload', dataUrl: data(bytes.subarray(0, -4), 'jpeg') } })
    ).toThrow();
});

test('Gravatar remains opt-in, hashes normalized verified email and falls back when email disappears', () => {
    const { profiles, store, userId } = fixture();
    expect(() => profiles.update(userId, { avatar: { kind: 'gravatar' } })).toThrow();
    store.db.run('INSERT INTO account_emails VALUES (?,?,?)', [userId, ' Example@Example.COM ', Date.now()]);
    expect(profiles.get(userId).avatar).toEqual({ kind: 'gaze' });
    const avatar = profiles.update(userId, { avatar: { kind: 'gravatar' } }).avatar;
    const hash = new Bun.CryptoHasher('sha256').update('example@example.com').digest('hex');
    expect(avatar).toEqual({ kind: 'gravatar', url: `https://gravatar.com/avatar/${hash}?d=404` });
    expect(JSON.stringify(avatar)).not.toContain('example@');
    store.db.run('DELETE FROM account_emails WHERE userId=?', [userId]);
    expect(profiles.get(userId).avatar).toEqual({ kind: 'gaze' });
});
