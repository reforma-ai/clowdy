import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';

import { BackendCache } from './cache';

const dirs: string[] = [];
afterEach(async () => {
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function setup() {
    const root = await mkdtemp(path.join(tmpdir(), 'clowdy-backend-cache-'));
    dirs.push(root);
    const dir = path.join(root, 'cache');
    return { dir, cache: new BackendCache(dir) };
}

test('persists separate account keys across store instances and deletes durably', async () => {
    const { dir, cache } = await setup();
    expect(await cache.read('backend/account-a/outbox')).toBeNull();
    await cache.write('backend/account-a/outbox', '[{"id":"pending"}]');
    await cache.write('backend/account-b/outbox', '[]');
    const reopened = new BackendCache(dir);
    expect(await reopened.read('backend/account-a/outbox')).toBe('[{"id":"pending"}]');
    expect(await reopened.read('backend/account-b/outbox')).toBe('[]');
    await reopened.write('backend/account-a/outbox', null);
    expect(await new BackendCache(dir).read('backend/account-a/outbox')).toBeNull();
    expect(await reopened.read('backend/account-b/outbox')).toBe('[]');
});

test('orders concurrent writes and deletion without leaving temporary files', async () => {
    const { dir, cache } = await setup();
    await Promise.all([cache.write('account', '[1]'), cache.write('account', null), cache.write('account', '[2]')]);
    expect(await cache.read('account')).toBe('[2]');
    expect(await readdir(dir)).toHaveLength(1);
});

test('keeps path-like keys inside the private cache directory', async () => {
    const { dir, cache } = await setup();
    await cache.write('../../account/../outbox', '{}');
    expect(await cache.read('../../account/../outbox')).toBe('{}');
    const [file] = await readdir(dir);
    expect(file).toMatch(/^[a-f0-9]{64}\.json$/);
    if (process.platform !== 'win32') {
        expect((await stat(dir)).mode & 0o777).toBe(0o700);
        expect((await stat(path.join(dir, file!))).mode & 0o777).toBe(0o600);
    }
});

test('refuses invalid JSON before replacing an existing outbox', async () => {
    const { cache } = await setup();
    await cache.write('account', '[1]');
    expect(() => cache.write('account', '{')).toThrow();
    expect(() => cache.write('', '{}')).toThrow();
    expect(await cache.read('account')).toBe('[1]');
});
