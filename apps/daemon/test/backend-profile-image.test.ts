import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

import { BackendProfiles } from '../src/backend/profiles';
import { BackendStore } from '../src/backend/store';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
    for (const db of rawDatabases.values()) db.close();
    rawDatabases.clear();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'backend-profile-image-'));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(directory);
    cleanups.push(() => store.close());
    return {
        directory,
        store,
        userId: (await store.db.write(tx => store.bootstrap(tx)))!.user.id,
        profiles: new BackendProfiles(store),
    };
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

test('uploaded PNG survives reopen and removal returns the offline avatar', async () => {
    const { directory, profiles, store, userId } = await fixture();
    const dataUrl = data(png());
    expect(
        (await store.db.write(tx => profiles.update(tx, userId, { avatar: { kind: 'upload', dataUrl } }))).avatar
    ).toEqual({
        kind: 'upload',
        dataUrl,
    });
    const reopened = await BackendStore.openSqlite(directory);
    try {
        expect((await reopened.db.read(tx => new BackendProfiles(reopened).get(tx, userId))).avatar).toEqual({
            kind: 'upload',
            dataUrl,
        });
    } finally {
        await reopened.close();
    }
    expect((await store.db.write(tx => profiles.update(tx, userId, { avatar: { kind: 'gaze' } }))).avatar).toEqual({
        kind: 'gaze',
    });
});

test('upload rejects corrupt, malformed, huge and spoofed image data atomically', async () => {
    const { profiles, store, userId } = await fixture();
    const name = (await store.db.read(tx => profiles.get(tx, userId))).name;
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
        await expect(
            (async () =>
                await store.db.write(tx =>
                    profiles.update(tx, userId, { name: 'Should not persist', avatar: { kind: 'upload', dataUrl } })
                ))()
        ).rejects.toThrow();
        expect((await store.db.read(tx => profiles.get(tx, userId))).name).toBe(name);
        expect((await store.db.read(tx => profiles.get(tx, userId))).avatar).toEqual({ kind: 'gaze' });
    }
});

test('uploaded JPEG accepts the real fixture and rejects a truncated scan', async () => {
    const { profiles, store, userId } = await fixture();
    const bytes = readFileSync(new URL('./fixtures/tool-image-dimensions.jpg', import.meta.url));
    const dataUrl = data(bytes, 'jpeg');
    expect(
        (await store.db.write(tx => profiles.update(tx, userId, { avatar: { kind: 'upload', dataUrl } }))).avatar
    ).toEqual({
        kind: 'upload',
        dataUrl,
    });
    await expect(
        (async () =>
            await store.db.write(tx =>
                profiles.update(tx, userId, {
                    avatar: { kind: 'upload', dataUrl: data(bytes.subarray(0, -4), 'jpeg') },
                })
            ))()
    ).rejects.toThrow();
});

test('Gravatar remains opt-in, hashes normalized verified email and falls back when email disappears', async () => {
    const { profiles, store, userId } = await fixture();
    await expect(
        (async () => await store.db.write(tx => profiles.update(tx, userId, { avatar: { kind: 'gravatar' } })))()
    ).rejects.toThrow();
    rawDb(store).run('INSERT INTO account_emails VALUES (?,?,?)', [userId, ' Example@Example.COM ', Date.now()]);
    expect((await store.db.read(tx => profiles.get(tx, userId))).avatar).toEqual({ kind: 'gaze' });
    const avatar = (await store.db.write(tx => profiles.update(tx, userId, { avatar: { kind: 'gravatar' } }))).avatar;
    const hash = new Bun.CryptoHasher('sha256').update('example@example.com').digest('hex');
    expect(avatar).toEqual({ kind: 'gravatar', url: `https://gravatar.com/avatar/${hash}?d=404` });
    expect(JSON.stringify(avatar)).not.toContain('example@');
    rawDb(store).run('DELETE FROM account_emails WHERE userId=?', [userId]);
    expect((await store.db.read(tx => profiles.get(tx, userId))).avatar).toEqual({ kind: 'gaze' });
});

const rawDatabases = new Map<BackendStore, Database>();
function rawDb(store: BackendStore): Database {
    let db = rawDatabases.get(store);
    if (!db) {
        db = new Database(join(store.directory, 'backend.sqlite'));
        db.exec('PRAGMA foreign_keys=ON');
        rawDatabases.set(store, db);
    }
    return db;
}
