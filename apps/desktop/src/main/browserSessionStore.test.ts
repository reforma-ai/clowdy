import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BrowserSessionStore, parseSavedBrowserSession } from './browserSessionStore';

import type { BrowserSessionCipher } from './browserSessionStore';

let root = '';
afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
});

function cipher(available = true): BrowserSessionCipher {
    const transform = (buffer: Buffer) => Buffer.from(buffer.map(byte => byte ^ 0xa5));
    return {
        isAsyncEncryptionAvailable: async () => available,
        encryptStringAsync: async value => transform(Buffer.from(value, 'utf8')),
        decryptStringAsync: async value => ({ result: transform(value).toString('utf8') }),
    };
}

describe('browser session restoration', () => {
    it('stores the newest snapshot encrypted and restores its selected tab', async () => {
        root = await mkdtemp(path.join(tmpdir(), 'clowdy-session-test-'));
        const file = path.join(root, 'session.enc');
        const store = new BrowserSessionStore(file, cipher());
        store.schedule({ tabs: [{ url: 'https://example.com/?token=secret', title: 'First' }], selected: { '': 0 } });
        const firstWrite = store.flush();
        store.schedule({
            tabs: [
                { url: 'https://example.com/?token=secret', title: 'First' },
                { url: 'http://localhost:3000/', title: 'Local', interrupted: true },
            ],
            selected: { '': 1 },
        });
        await Promise.all([firstWrite, store.flush()]);
        const encrypted = await readFile(file);
        expect(encrypted.includes(Buffer.from('token=secret'))).toBe(false);
        if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
        expect(await new BrowserSessionStore(file, cipher()).load()).toEqual({
            tabs: [
                { url: 'https://example.com/?token=secret', title: 'First' },
                { url: 'http://localhost:3000/', title: 'Local', interrupted: true },
            ],
            selected: { '': 1 },
        });
    });

    it('never writes plaintext when operating-system encryption is unavailable', async () => {
        root = await mkdtemp(path.join(tmpdir(), 'clowdy-session-test-'));
        const file = path.join(root, 'session.enc');
        const error = vi.fn();
        const store = new BrowserSessionStore(file, cipher(false), error);
        store.schedule({ tabs: [{ url: 'https://example.com/?token=secret', title: 'Private' }], selected: { '': 0 } });
        await expect(store.flush()).rejects.toThrow();
        await expect(readFile(file)).rejects.toThrow();
        expect(error).toHaveBeenCalledOnce();
    });

    it('ignores damaged snapshots and unsafe addresses while retaining valid tabs', async () => {
        root = await mkdtemp(path.join(tmpdir(), 'clowdy-session-test-'));
        const file = path.join(root, 'session.enc');
        await writeFile(file, 'damaged');
        expect(await new BrowserSessionStore(file, cipher()).load()).toBeUndefined();
        expect(
            parseSavedBrowserSession({
                version: 1,
                selected: 2,
                tabs: [
                    { url: 'file://nas/share/page.html', title: 'Network file' },
                    { url: 'javascript:alert(1)', title: 'Script' },
                    { url: 'https://user:password@example.com/', title: 'Credentials' },
                    { url: 'https://example.com/', title: 'Valid' },
                ],
            })
        ).toEqual({ tabs: [{ url: 'https://example.com/', title: 'Valid' }], selected: { '': 0 } });
    });

    it('keeps the space of each tab and the tab each space had selected', async () => {
        root = await mkdtemp(path.join(tmpdir(), 'clowdy-session-test-'));
        const file = path.join(root, 'session.enc');
        const store = new BrowserSessionStore(file, cipher());
        const saved = {
            tabs: [
                { url: 'https://example.com/', title: 'A1', space: 'prj_a' },
                { url: 'https://example.com/two', title: 'A2', space: 'prj_a' },
                { url: 'https://example.org/', title: 'B1', space: 'prj_b' },
            ],
            selected: { prj_a: 1, prj_b: 2 },
        };
        store.schedule(saved);
        await store.flush();
        expect(await new BrowserSessionStore(file, cipher()).load()).toEqual(saved);
    });

    it('reads a session written before spaces, whose tabs have none', () => {
        expect(
            parseSavedBrowserSession({
                version: 1,
                selected: 1,
                tabs: [
                    { url: 'https://example.com/', title: 'One' },
                    { url: 'https://example.org/', title: 'Two' },
                ],
            })
        ).toEqual({
            tabs: [
                { url: 'https://example.com/', title: 'One' },
                { url: 'https://example.org/', title: 'Two' },
            ],
            selected: { '': 1 },
        });
    });

    it('drops a selection that points at a dropped tab or at a tab of another space, and a tab with a bad space', () => {
        expect(
            parseSavedBrowserSession({
                version: 2,
                selected: { prj_a: 0, prj_b: 0, prj_c: 7, '': 2 },
                tabs: [
                    { url: 'javascript:alert(1)', title: 'Script', space: 'prj_a' },
                    { url: 'https://example.com/', title: 'Of A', space: 'prj_a' },
                    { url: 'https://example.org/', title: 'Of B', space: 'prj_b' },
                    { url: 'https://example.net/', title: 'Empty space', space: '' },
                    { url: 'https://example.net/', title: 'Long space', space: 'x'.repeat(200) },
                ],
            })
        ).toEqual({
            tabs: [
                { url: 'https://example.com/', title: 'Of A', space: 'prj_a' },
                { url: 'https://example.org/', title: 'Of B', space: 'prj_b' },
            ],
            selected: {},
        });
    });

    it('keeps a file of this computer, which the person opened in the browser', () => {
        expect(
            parseSavedBrowserSession({
                version: 1,
                selected: 0,
                tabs: [{ url: 'file:///Users/dev/app/page.html', title: 'Page' }],
            })
        ).toEqual({ tabs: [{ url: 'file:///Users/dev/app/page.html', title: 'Page' }], selected: { '': 0 } });
    });

    it('preserves an existing snapshot when the encryption key is unavailable or cannot decrypt it', async () => {
        root = await mkdtemp(path.join(tmpdir(), 'clowdy-session-test-'));
        const file = path.join(root, 'session.enc');
        const saved = { tabs: [{ url: 'https://example.com/?token=private', title: 'Saved' }], selected: { '': 0 } };
        const writer = new BrowserSessionStore(file, cipher());
        writer.schedule(saved);
        await writer.flush();
        const original = await readFile(file);
        for (const unreadable of [
            cipher(false),
            {
                ...cipher(),
                decryptStringAsync: async () => {
                    throw new Error('Key changed');
                },
            },
        ]) {
            const onError = vi.fn();
            const store = new BrowserSessionStore(file, unreadable, onError);
            expect(await store.load()).toBeUndefined();
            expect(store.preservingExisting).toBe(true);
            store.schedule({ tabs: [{ url: 'about:blank', title: '' }], selected: { '': 0 } });
            await expect(store.flush()).rejects.toThrow();
            expect(await readFile(file)).toEqual(original);
            expect(onError).toHaveBeenCalled();
        }
        expect(await new BrowserSessionStore(file, cipher()).load()).toEqual(saved);
    });
});
