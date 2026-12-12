import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { isBackendConnectionId } from './ids';
import { BACKEND_TOKEN, BackendSecrets } from './secrets';
import { ConnectionStore, type StoredConnection } from './store';

import type { SecureStorage } from '../remote/directSecrets';

let dir: string;

beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'clowdy-backends-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const TOKEN = `tok_${'abcdefghij'.repeat(4)}`;
const connection: StoredConnection = {
    id: 'bk_0123456789abcdef',
    name: 'Team',
    url: 'https://backend.example:8443',
    ca: null,
    backendId: 'b1',
    userId: 'u1',
    userName: 'Alice',
};

/** Encrypts by reversing the text: enough to prove the file never holds the plain credential. */
const storage = (available = true): SecureStorage => ({
    isAsyncEncryptionAvailable: async () => available,
    encryptStringAsync: async value => Buffer.from([...value].reverse().join('')),
    decryptStringAsync: async value => ({ result: [...value.toString()].reverse().join('') }),
});

describe('ConnectionStore', () => {
    test('writes a private file with no credential, and reads it back', async () => {
        const root = path.join(dir, 'backends');
        const store = new ConnectionStore(root);

        await store.load();
        await store.save(connection);

        const file = path.join(root, 'connections.json');

        if (process.platform !== 'win32') expect((await stat(root)).mode & 0o777).toBe(0o700);
        if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
        expect(await readFile(file, 'utf8')).not.toMatch(/token|secret|bearer/i);

        const again = new ConnectionStore(root);

        await again.load();

        expect(again.list()).toEqual([connection]);
        await again.remove(connection.id);
        expect(again.list()).toEqual([]);
    });

    test('sets aside a file that is not valid and leaves out a bad entry', async () => {
        const store = new ConnectionStore(dir);

        await writeFile(store.file, 'not json');
        await store.load();

        expect(store.list()).toEqual([]);
        expect(await readFile(`${store.file}.bad`, 'utf8')).toBe('not json');

        await writeFile(
            store.file,
            JSON.stringify({ version: 1, connections: [connection, { ...connection, id: 'local' }, { id: 1 }] })
        );
        await store.load();

        expect(store.list()).toEqual([connection]);
    });
});

describe('BackendSecrets', () => {
    test('round trips a credential through the keychain, with the plain text never on disk', async () => {
        const secrets = new BackendSecrets(path.join(dir, 'secrets'), storage());

        await secrets.save(connection.id, TOKEN);

        const file = path.join(dir, 'secrets', `${connection.id}.secret`);

        if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
        expect((await readFile(file)).includes(TOKEN)).toBe(false);
        expect(await secrets.get(connection.id)).toBe(TOKEN);

        await secrets.remove(connection.id);

        expect(await secrets.get(connection.id)).toBeUndefined();
    });

    test('refuses a malformed credential, an unavailable keychain and an id that names a path', async () => {
        const secrets = new BackendSecrets(dir, storage());

        await expect(secrets.save(connection.id, 'short')).rejects.toThrow('Enter the member credential');
        await expect(secrets.save('../evil', TOKEN)).rejects.toThrow('Invalid connection');
        await expect(secrets.save('local', TOKEN)).rejects.toThrow('Invalid connection');
        await expect(new BackendSecrets(dir, storage(false)).save(connection.id, TOKEN)).rejects.toThrow(
            'Secure storage'
        );
    });

    test('backend tokens as the backend makes them are accepted', () => {
        expect(BACKEND_TOKEN.test(TOKEN)).toBe(true);
        expect(BACKEND_TOKEN.test('a b'.repeat(10))).toBe(false);
        expect(isBackendConnectionId('bk_0123456789abcdef')).toBe(true);
        expect(isBackendConnectionId('bk_xyz')).toBe(false);
    });

    test('persists the built-in cloud connection id in store and secrets', async () => {
        const store = new ConnectionStore(dir);
        const secrets = new BackendSecrets(path.join(dir, 'secrets'), storage());
        const cloud = { ...connection, id: 'cloud', name: 'Clowdy Cloud' };

        await store.save(cloud);
        await secrets.save('cloud', TOKEN);

        const reloaded = new ConnectionStore(dir);
        await reloaded.load();

        expect(reloaded.list()).toEqual([cloud]);
        expect(await secrets.get('cloud')).toBe(TOKEN);
    });
});
