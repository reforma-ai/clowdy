import { createCipheriv, createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { deriveChromiumKey } from './chromium-keys';
import { configureSnapshotDirectory } from './cookie-database';
import { parseBinaryCookies } from './safari-cookies';
import { BrowserImportService } from './service';

import type { Session } from 'electron';

let root = '';
afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
});

describe('browser cookie import', () => {
    it.each([
        { platform: 'darwin' as const, path: ['Library', 'Application Support', 'Firefox'] },
        { platform: 'win32' as const, path: ['Roaming', 'Mozilla', 'Firefox'] },
    ])('imports a selected Firefox profile on $platform and skips container cookies', async ({ platform, path }) => {
        root = await mkdtemp(join(tmpdir(), 'clowdy-import-test-'));
        const firefox = join(root, ...path);
        const options = { home: root, platform, appData: join(root, 'Roaming') };
        const profile = join(firefox, 'Profiles', 'test');
        await mkdir(profile, { recursive: true });
        await writeFile(
            join(firefox, 'profiles.ini'),
            '[Profile0]\nName=Test profile\nIsRelative=1\nPath=Profiles/test\n'
        );
        await configureSnapshotDirectory(join(root, 'snapshots'));
        const db = new DatabaseSync(join(profile, 'cookies.sqlite'));
        db.exec(`pragma user_version = 16; create table moz_cookies (host text, name text, value text, path text, expiry integer, isSecure integer, isHttpOnly integer, sameSite integer, originAttributes text);
            insert into moz_cookies values ('.example.com', 'session', 'fixture', '/', 4102444800000, 1, 1, 1, '');
            insert into moz_cookies values ('.example.com', 'container', 'fixture', '/', 4102444800000, 1, 1, 1, '^userContextId=1');
            insert into moz_cookies values ('.example.com', 'unknown', 'fixture', '/', 4102444800000, 1, 1, 1, null);`);
        db.close();
        const before = await readFile(join(profile, 'cookies.sqlite'));
        const set = vi.fn(async () => undefined);
        const flushStore = vi.fn(async () => undefined);
        const service = new BrowserImportService(
            { cookies: { set, flushStore } } as unknown as Pick<Session, 'cookies'>,
            options
        );
        const profileFound = (await service.list()).find(item => item.browser === 'Firefox');
        expect(profileFound?.profile).toBe('Test profile');
        expect(await service.import(profileFound!.id)).toEqual({ ok: true, imported: 1, skipped: 2 });
        expect(set).toHaveBeenCalledWith(
            expect.objectContaining({ name: 'session', domain: '.example.com', secure: true, httpOnly: true })
        );
        expect(set).toHaveBeenCalledTimes(1);
        expect(await readFile(join(profile, 'cookies.sqlite'))).toEqual(before);
        expect(await service.import('not-a-profile')).toEqual({ ok: false, reason: 'unavailable' });
        const failing = new BrowserImportService(
            {
                cookies: {
                    set,
                    flushStore: async () => {
                        throw new Error('disk failure');
                    },
                },
            } as unknown as Pick<Session, 'cookies'>,
            options
        );
        await failing.list();
        expect(await failing.import(profileFound!.id)).toEqual({
            ok: false,
            reason: 'saveFailed',
            imported: 1,
            skipped: 2,
        });
        const rejected = new BrowserImportService(
            {
                cookies: {
                    set: async () => {
                        throw new Error('rejected');
                    },
                    flushStore: async () => undefined,
                },
            } as unknown as Pick<Session, 'cookies'>,
            options
        );
        await rejected.list();
        expect(await rejected.import(profileFound!.id)).toEqual({ ok: true, imported: 0, skipped: 3 });
        const siteStorage = vi.fn(async () => ({
            status: 'closeTabs' as const,
            imported: 0,
            skipped: 0,
            skippedOrigins: 0,
        }));
        const withStorage = new BrowserImportService(
            { cookies: { set, flushStore: async () => undefined } } as unknown as Pick<Session, 'cookies'>,
            { ...options, siteStorage }
        );
        await withStorage.list();
        expect(await withStorage.import(profileFound!.id)).toEqual({
            ok: true,
            imported: 1,
            skipped: 2,
            siteStorage: { status: 'closeTabs', imported: 0, skipped: 0, skippedOrigins: 0 },
        });
        expect(siteStorage).toHaveBeenCalledExactlyOnceWith(profile, 'firefox');
    });

    it('offers a Firefox profile that has site storage but no cookie database', async () => {
        root = await mkdtemp(join(tmpdir(), 'clowdy-import-test-'));
        const firefox = join(root, 'Library', 'Application Support', 'Firefox');
        const profile = join(firefox, 'Profiles', 'storage-only');
        await mkdir(join(profile, 'storage', 'default'), { recursive: true });
        await writeFile(
            join(firefox, 'profiles.ini'),
            '[Profile0]\nName=Storage\nIsRelative=1\nPath=Profiles/storage-only\n'
        );
        const siteStorage = vi.fn(async () => ({
            status: 'complete' as const,
            imported: 1,
            skipped: 0,
            skippedOrigins: 0,
        }));
        const set = vi.fn(async () => undefined);
        const flushStore = vi.fn(async () => undefined);
        const service = new BrowserImportService(
            { cookies: { set, flushStore } } as unknown as Pick<Session, 'cookies'>,
            { home: root, platform: 'darwin', siteStorage }
        );
        const found = (await service.list()).find(item => item.browser === 'Firefox');
        expect(await service.import(found!.id)).toEqual({
            ok: true,
            imported: 0,
            skipped: 0,
            siteStorage: { status: 'complete', imported: 1, skipped: 0, skippedOrigins: 0 },
        });
        expect(set).not.toHaveBeenCalled();
        expect(flushStore).not.toHaveBeenCalled();
        expect(siteStorage).toHaveBeenCalledExactlyOnceWith(profile, 'firefox');
    });

    it('imports an encrypted Chrome profile while leaving partitioned cookies out', async () => {
        root = await mkdtemp(join(tmpdir(), 'clowdy-import-test-'));
        const profile = join(root, 'Library', 'Application Support', 'Google', 'Chrome', 'Default', 'Network');
        await mkdir(profile, { recursive: true });
        await configureSnapshotDirectory(join(root, 'snapshots'));
        const db = new DatabaseSync(join(profile, 'Cookies'));
        db.exec(`create table meta (key text, value text); insert into meta values ('version', '24');
            create table cookies (host_key text, name text, value text, encrypted_value blob, path text, expires_utc integer, is_secure integer, is_httponly integer, samesite integer, top_frame_site_key text);`);
        const key = deriveChromiumKey('fixture key', 1003);
        const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
        const encrypted = Buffer.concat([
            Buffer.from('v10'),
            cipher.update(
                Buffer.concat([createHash('sha256').update('.example.com').digest(), Buffer.from('fixture')])
            ),
            cipher.final(),
        ]);
        const insert = db.prepare('insert into cookies values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        insert.run('.example.com', 'session', '', encrypted, '/', 0, 1, 1, 1, '');
        insert.run('.example.com', 'partitioned', '', encrypted, '/', 0, 1, 1, 1, 'https://other.example');
        db.close();
        const set = vi.fn(async () => undefined);
        const secretCommand = vi.fn(async () => ({ stdout: 'fixture key\n', stderr: '', exitCode: 0 }));
        const service = new BrowserImportService(
            { cookies: { set, flushStore: async () => undefined } } as unknown as Pick<Session, 'cookies'>,
            { home: root, platform: 'darwin', secretCommand }
        );
        const profileFound = (await service.list()).find(item => item.browser === 'Google Chrome');
        expect(profileFound?.profile).toBe('Default');
        expect(await service.import(profileFound!.id)).toEqual({ ok: true, imported: 1, skipped: 1 });
        expect(set).toHaveBeenCalledWith(
            expect.objectContaining({
                name: 'session',
                value: 'fixture',
                domain: '.example.com',
                secure: true,
                httpOnly: true,
            })
        );
        expect(secretCommand).toHaveBeenCalledWith('/usr/bin/security', [
            'find-generic-password',
            '-w',
            '-s',
            'Chrome Safe Storage',
            '-a',
            'Chrome',
        ]);
        secretCommand.mockResolvedValueOnce({ stdout: '', stderr: 'denied', exitCode: 1 });
        expect(await service.import(profileFound!.id)).toEqual({ ok: false, reason: 'needsKeychainApproval' });
        let release: (value: { stdout: string; stderr: string; exitCode: number }) => void = () => undefined;
        const waiting = new Promise<{ stdout: string; stderr: string; exitCode: number }>(resolve => {
            release = resolve;
        });
        const concurrent = new BrowserImportService(
            { cookies: { set, flushStore: async () => undefined } } as unknown as Pick<Session, 'cookies'>,
            { home: root, platform: 'darwin', secretCommand: () => waiting }
        );
        await concurrent.list();
        const first = concurrent.import(profileFound!.id);
        const idle = concurrent.whenIdle();
        expect(await Promise.race([idle.then(() => 'idle'), Promise.resolve('pending')])).toBe('pending');
        expect(await concurrent.import(profileFound!.id)).toEqual({ ok: false, reason: 'busy' });
        release({ stdout: 'fixture key\n', stderr: '', exitCode: 0 });
        expect(await first).toEqual({ ok: true, imported: 1, skipped: 1 });
        await idle;
        expect(concurrent.busy).toBe(false);
    });

    it('imports Safari cookie scope and security flags from a binary cookie file', async () => {
        const fields = ['.example.com', 'session', '/', 'fixture'];
        const record = Buffer.alloc(56 + fields.reduce((sum, text) => sum + Buffer.byteLength(text) + 1, 0));
        record.writeUInt32LE(record.length, 0);
        record.writeUInt32LE(5, 8);
        let cursor = 56;
        for (const [index, text] of fields.entries()) {
            record.writeUInt32LE(cursor, 16 + index * 4);
            cursor += record.write(text, cursor) + 1;
        }
        const page = Buffer.alloc(16);
        page.writeUInt32LE(1, 4);
        page.writeUInt32LE(page.length, 8);
        const header = Buffer.alloc(12);
        header.write('cook');
        header.writeUInt32BE(1, 4);
        header.writeUInt32BE(page.length + record.length, 8);
        root = await mkdtemp(join(tmpdir(), 'clowdy-import-test-'));
        const directory = join(root, 'Library', 'Containers', 'com.apple.Safari', 'Data', 'Library', 'Cookies');
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, 'Cookies.binarycookies'), Buffer.concat([header, page, record]));
        const set = vi.fn(async () => undefined);
        const service = new BrowserImportService(
            { cookies: { set, flushStore: async () => undefined } } as unknown as Pick<Session, 'cookies'>,
            { home: root, platform: 'darwin' }
        );
        const profile = (await service.list()).find(item => item.browser === 'Safari');
        expect(await service.import(profile!.id)).toEqual({ ok: true, imported: 1, skipped: 0 });
        expect(set).toHaveBeenCalledWith(
            expect.objectContaining({
                domain: '.example.com',
                name: 'session',
                value: 'fixture',
                path: '/',
                secure: true,
                httpOnly: true,
            })
        );
    });

    it('refuses oversized Safari data without writing cookies', async () => {
        root = await mkdtemp(join(tmpdir(), 'clowdy-import-test-'));
        const directory = join(root, 'Library', 'Containers', 'com.apple.Safari', 'Data', 'Library', 'Cookies');
        await mkdir(directory, { recursive: true });
        const path = join(directory, 'Cookies.binarycookies');
        await writeFile(path, 'cook');
        await truncate(path, 128 * 1024 * 1024 + 1);
        const set = vi.fn(async () => undefined);
        const service = new BrowserImportService(
            { cookies: { set, flushStore: async () => undefined } } as unknown as Pick<Session, 'cookies'>,
            { home: root, platform: 'darwin' }
        );
        const profile = (await service.list()).find(item => item.browser === 'Safari');
        expect(await service.import(profile!.id)).toEqual({ ok: false, reason: 'readFailed' });
        expect(set).not.toHaveBeenCalled();
    });

    it('rejects malformed Safari cookie files', () => {
        expect(() => parseBinaryCookies(Buffer.from('cook'))).toThrow();
    });
});
