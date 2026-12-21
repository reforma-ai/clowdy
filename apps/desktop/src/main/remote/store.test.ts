import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';

import { EnvironmentStore } from './store';
import { connectionKey, parseEnvironmentInput, parseFingerprint, parseRemoteId, RemoteInputError } from './validate';

const folders: string[] = [];

function newFolder(): string {
    const folder = mkdtempSync(path.join(tmpdir(), 'clowdy-remote-store-'));

    folders.push(folder);

    return folder;
}

afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const GOOD = { name: 'Build server', host: 'build.example.com', user: 'clowdy', port: 2222 };

describe('what an environment may hold', () => {
    test('a host, a user, a port, an identity file and a data folder', () => {
        expect(
            parseEnvironmentInput(
                { ...GOOD, identityFile: '/Users/me/.ssh/id_ed25519', dataDir: '/srv/clowdy data' },
                { platform: 'darwin' }
            )
        ).toEqual({ ...GOOD, identityFile: '/Users/me/.ssh/id_ed25519', dataDir: '/srv/clowdy data' });
    });

    test('whitespace around a value is trimmed: a pasted path may end with a line break', () => {
        expect(
            parseEnvironmentInput({ host: ' h\n', identityFile: '/keys/id\r\n' }, { platform: 'linux' })
        ).toMatchObject({
            host: 'h',
            identityFile: '/keys/id',
        });
    });

    test('the name is the host when there is none, and blanks are left out', () => {
        expect(parseEnvironmentInput({ host: ' h ', user: '  ', identityFile: '' })).toEqual({ name: 'h', host: 'h' });
    });

    test.each([
        ['a leading dash that ssh would read as an option', '-oProxyCommand=touch /tmp/x'],
        ['a leading dash', '-host'],
        ['spaces', 'my host'],
        ['a line break', 'host\nother'],
        ['a NUL', 'host\0'],
        ['a semicolon', 'a;b'],
        ['a command substitution', '$(id)'],
        ['a backtick', '`id`'],
        ['a quote', "a'b"],
        ['a user in the host', 'root@host'],
        ['an empty host', ''],
        ['a slash', 'a/b'],
    ])('refuses a host with %s', (_why, host) => {
        expect(() => parseEnvironmentInput({ name: 'x', host })).toThrow(RemoteInputError);
    });

    test.each(['-l', 'root;x', 'a b', '1abc', 'a'.repeat(33), '$(x)', 'a\nb'])('refuses the user %j', user => {
        expect(() => parseEnvironmentInput({ host: 'h', user })).toThrow(RemoteInputError);
    });

    test.each([
        '::1',
        '::ffff:10.0.0.1',
        'fe80::1',
        '2001:db8::7',
        '10.0.0.5',
        'build-1.example.com',
        '_dmarc.example',
    ])('accepts the host %s', host => {
        expect(parseEnvironmentInput({ host }).host).toBe(host);
    });

    test.each([':1', ':', '-1', '::;id', '::1 -oProxyCommand=x', '::1\n::2'])('refuses the host %j', host => {
        expect(() => parseEnvironmentInput({ host })).toThrow(RemoteInputError);
    });

    test.each([0, 65536, -1, 1.5, Number.NaN, '22', '22; id', true, {}])('refuses the port %j', port => {
        expect(() => parseEnvironmentInput({ host: 'h', port })).toThrow(RemoteInputError);
    });

    test.each([
        ['relative', 'keys/id'],
        ['a leading dash', '-oProxyCommand=x'],
        ['a line break', '/keys/id\n-oProxyCommand=x'],
        ['a NUL', '/keys/id\0'],
        ['a carriage return inside', '/keys/i\rd'],
        ['too long', `/${'a'.repeat(5000)}`],
    ])('refuses an identity file that is %s', (_why, identityFile) => {
        expect(() => parseEnvironmentInput({ host: 'h', identityFile }, { platform: 'linux' })).toThrow(
            RemoteInputError
        );
    });

    test('expands `~/` in the identity file to the home folder, and takes a Windows path on Windows only', () => {
        const expanded = parseEnvironmentInput(
            { host: 'h', identityFile: '~/.ssh/id' },
            { platform: 'darwin', home: '/Users/me' }
        ).identityFile;

        expect(expanded).toBe('/Users/me/.ssh/id');
        // The join is the environment's path module. On Windows `path.join` is win32, so this
        // darwin path would be rejected.
        expect(expanded).toBe(path.posix.join('/Users/me', '.ssh/id'));
        expect(
            parseEnvironmentInput(
                { host: 'h', identityFile: '~/.ssh/id' },
                { platform: 'win32', home: 'C:\\Users\\me' }
            ).identityFile
        ).toBe(path.win32.join('C:\\Users\\me', '.ssh/id'));
        expect(
            parseEnvironmentInput({ host: 'h', identityFile: 'C:\\Users\\me\\id' }, { platform: 'win32' }).identityFile
        ).toBe('C:\\Users\\me\\id');
        expect(() =>
            parseEnvironmentInput({ host: 'h', identityFile: 'C:\\Users\\me\\id' }, { platform: 'darwin' })
        ).toThrow();
    });

    test.each(['\\\\server\\share\\id', '//server/share/id', '\\\\?\\UNC\\server\\share\\id', '\\\\.\\pipe\\x'])(
        'refuses an identity file on a Windows network share or device path (%s)',
        identityFile => {
            expect(() => parseEnvironmentInput({ host: 'h', identityFile }, { platform: 'win32' })).toThrow(
                RemoteInputError
            );
        }
    );

    test.each([
        ['relative', 'srv/data'],
        ['a tilde', '~/data'],
        ['a line break', '/srv/data\n/etc'],
        ['a NUL', '/srv/data\0'],
        ['too long', `/${'a'.repeat(5000)}`],
    ])('refuses a data folder that is %s', (_why, dataDir) => {
        expect(() => parseEnvironmentInput({ host: 'h', dataDir })).toThrow(RemoteInputError);
    });

    test('accepts any other character in a data folder: it reaches the host as data, not as a command', () => {
        expect(parseEnvironmentInput({ host: 'h', dataDir: '/srv/it\'s $(x) `y` "z" ; \\ %d' }).dataDir).toBe(
            '/srv/it\'s $(x) `y` "z" ; \\ %d'
        );
    });

    test('refuses a name of more than one line or 80 characters', () => {
        expect(() => parseEnvironmentInput({ host: 'h', name: 'a\nb' })).toThrow(RemoteInputError);
        expect(() => parseEnvironmentInput({ host: 'h', name: 'a'.repeat(81) })).toThrow(RemoteInputError);
    });

    test.each([null, undefined, 'host', 5, [], [{ host: 'h' }]])('refuses %j as an environment', value => {
        expect(() => parseEnvironmentInput(value)).toThrow(RemoteInputError);
    });

    test('drops fields the contract does not have, a token among them', () => {
        const parsed = parseEnvironmentInput({ host: 'h', token: 'secret', password: 'x', privateKey: '-----BEGIN' });

        expect(JSON.stringify(parsed)).not.toMatch(/secret|password|BEGIN/);
    });

    test('ids and fingerprints have a shape', () => {
        expect(parseRemoteId('env_0123456789abcdef')).toBe('env_0123456789abcdef');

        for (const id of ['', 'env_', 'env_UPPER', '../../x', 'env_a b', 5, null, {}]) {
            expect(() => parseRemoteId(id)).toThrow(RemoteInputError);
        }

        const fingerprint = `SHA256:${'A'.repeat(43)}`;

        expect(parseFingerprint(fingerprint)).toBe(fingerprint);

        for (const value of ['SHA256:short', 'MD5:aa:bb', `${fingerprint}\n`, '', 7]) {
            expect(() => parseFingerprint(value)).toThrow(RemoteInputError);
        }
    });

    test('the connection key changes with what changes how ssh runs, not with the name', () => {
        const base = { id: 'env_a', name: 'n', host: 'h' };

        expect(connectionKey(base)).toBe(connectionKey({ ...base, name: 'other' }));
        expect(connectionKey(base)).not.toBe(connectionKey({ ...base, port: 2 }));
        expect(connectionKey(base)).not.toBe(connectionKey({ ...base, dataDir: '/x' }));
    });
});

describe('the store', () => {
    test('writes environments.json with mode 0600 in a folder of mode 0700, with no temporary file left', async () => {
        const dir = path.join(newFolder(), 'remote');
        const store = new EnvironmentStore(dir);

        await store.load();

        const saved = await store.save(GOOD);

        expect(saved.id).toMatch(/^env_[a-z0-9]{16}$/);

        if (process.platform !== 'win32') {
            expect(statSync(path.join(dir, 'environments.json')).mode & 0o777).toBe(0o600);
            expect(statSync(dir).mode & 0o777).toBe(0o700);
        }

        expect(await readdir(dir)).toEqual(['environments.json']);
    });

    test('keeps what was saved across a restart', async () => {
        const dir = newFolder();
        const first = new EnvironmentStore(dir);

        await first.load();

        const saved = await first.save(GOOD);

        const second = new EnvironmentStore(dir);

        await second.load();

        expect(second.list()).toEqual([saved]);
    });

    test('replaces the environment with the same id, and refuses an id that names none', async () => {
        const store = new EnvironmentStore(newFolder());

        await store.load();

        const saved = await store.save(GOOD);

        await store.save({ ...GOOD, id: saved.id, name: 'Renamed' });

        expect(store.list()).toHaveLength(1);
        expect(store.get(saved.id)?.name).toBe('Renamed');
        await expect(store.save({ ...GOOD, id: 'env_aaaaaaaaaaaaaaaa' })).rejects.toThrow(RemoteInputError);
    });

    test('removes a saved environment', async () => {
        const store = new EnvironmentStore(newFolder());

        await store.load();

        const saved = await store.save(GOOD);

        await store.remove(saved.id);

        expect(store.list()).toEqual([]);
    });

    test('never writes a secret: a token handed in with the environment is not in the file', async () => {
        const dir = newFolder();
        const store = new EnvironmentStore(dir);

        await store.load();
        await store.save({ ...GOOD, token: 'tok_super_secret', password: 'hunter2' });

        expect(readFileSync(path.join(dir, 'environments.json'), 'utf8')).not.toMatch(
            /tok_super_secret|hunter2|token|password/
        );
    });

    test('sets a file that is not valid aside and starts empty', async () => {
        const dir = newFolder();
        const messages: string[] = [];

        writeFileSync(path.join(dir, 'environments.json'), '{ not json');

        const store = new EnvironmentStore(dir, { log: message => messages.push(message) });

        await store.load();

        expect(store.list()).toEqual([]);
        expect(await readdir(dir)).toEqual(['environments.json.bad']);
        expect(messages.join()).toContain('set aside');
    });

    test('leaves out an environment in the file that is not valid, and an active id that names none', async () => {
        const dir = newFolder();

        writeFileSync(
            path.join(dir, 'environments.json'),
            JSON.stringify({
                version: 1,
                activeId: 'env_gonegonegonegone',
                environments: [
                    { id: 'env_aaaaaaaaaaaaaaaa', name: 'ok', host: 'h' },
                    { id: 'env_bbbbbbbbbbbbbbbb', name: 'bad', host: '-oProxyCommand=x' },
                    { name: 'no id', host: 'h' },
                ],
            })
        );

        const store = new EnvironmentStore(dir);

        await store.load();

        expect(store.list().map(environment => environment.id)).toEqual(['env_aaaaaaaaaaaaaaaa']);
    });

    test('ignores legacy activeId and enrolled window selection when loading saved SSH environments', async () => {
        const dir = newFolder();
        const before = new EnvironmentStore(dir);
        const saved = await before.save(GOOD);
        const existing = JSON.parse(readFileSync(before.file, 'utf8')) as Record<string, unknown>;
        writeFileSync(
            before.file,
            JSON.stringify({
                ...existing,
                activeId: saved.id,
                enrolled: { connectionId: 'local', backendId: 'backend', userId: 'user', machineId: 'machine' },
            })
        );

        const store = new EnvironmentStore(dir);
        await store.load();
        expect(store.list()).toEqual([saved]);
    });

    test('changes made at once are all kept', async () => {
        const dir = newFolder();
        const store = new EnvironmentStore(dir);

        await store.load();
        await Promise.all(Array.from({ length: 8 }, (_, index) => store.save({ ...GOOD, name: `n${index}` })));

        const again = new EnvironmentStore(dir);

        await again.load();

        expect(again.list()).toHaveLength(8);
    });

    test('persists autoConnect: false and omits it when enabled', async () => {
        const dir = newFolder();
        const store = new EnvironmentStore(dir);
        const disabled = await store.save({ ...GOOD, autoConnect: false });
        expect(disabled.autoConnect).toBe(false);

        const reloaded = new EnvironmentStore(dir);
        await reloaded.load();
        expect(reloaded.get(disabled.id)?.autoConnect).toBe(false);

        const enabled = await reloaded.save({ ...disabled, autoConnect: true });
        expect(enabled.autoConnect).toBeUndefined();
    });

    test('validates and persists detected Linux distro across reloads', async () => {
        expect(parseEnvironmentInput({ ...GOOD, distro: 'Debian' }).distro).toBe('debian');
        expect(() => parseEnvironmentInput({ ...GOOD, distro: 'bad distro!' })).toThrow(RemoteInputError);

        const dir = newFolder();
        const store = new EnvironmentStore(dir);
        const saved = await store.save(GOOD);

        expect(await store.setDistro(saved.id, 'Fedora')).toBe(true);
        expect(await store.setDistro(saved.id, 'fedora')).toBe(false);
        expect(await store.setDistro(saved.id, 'bad distro!')).toBe(false);
        expect(store.get(saved.id)?.distro).toBe('fedora');

        const reloaded = new EnvironmentStore(dir);
        await reloaded.load();
        expect(reloaded.get(saved.id)?.distro).toBe('fedora');
    });
});
