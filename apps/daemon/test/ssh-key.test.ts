import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SshKeyService } from '../src/git/sshKey';
import { cleanTempDirs, tempDir } from './helpers';

afterAll(cleanTempDirs);

const withKeygen = Bun.which('ssh-keygen') && process.platform !== 'win32' ? describe : describe.skip;

function setup(path = process.env.PATH) {
    const home = tempDir('ssh-key');
    const service = new SshKeyService({ home, host: 'Max’s Mac', env: () => ({ PATH: path }) });
    const make = (name: string, passphrase = '', type = 'ed25519') => {
        mkdirSync(join(home, '.ssh'), { recursive: true });
        const file = join(home, '.ssh', name);
        const run = Bun.spawnSync(['ssh-keygen', '-q', '-t', type, '-N', passphrase, '-C', `${name}@test`, '-f', file]);
        expect(run.exitCode).toBe(0);
        return readFileSync(`${file}.pub`, 'utf8').trim();
    };
    return { home, service, make, file: (name: string) => join(home, '.ssh', name) };
}

withKeygen('SshKeyService', () => {
    test('reading makes nothing', async () => {
        const { home, service } = setup();

        expect(await service.read()).toEqual({ installed: true });
        expect(existsSync(join(home, '.ssh'))).toBe(false);
    });

    test('makes one key for two presses, which only its owner can read', async () => {
        const { service, file } = setup();

        const [first, second] = await Promise.all([service.create(), service.create()]);

        expect(second).toEqual(first);
        expect(first.key?.path).toBe('~/.ssh/id_ed25519');
        expect(first.key?.publicKey).toMatch(/^ssh-ed25519 \S+ clowdy@Max-s-Mac$/);
        expect(first.key?.publicKey).toBe(readFileSync(file('id_ed25519.pub'), 'utf8').trim());
        expect(statSync(file('id_ed25519')).mode & 0o777).toBe(0o600);
        expect(statSync(file('..')).isDirectory()).toBe(true);
        expect(await service.create()).toEqual(first);
    });

    test('shows the key that is there and never replaces it', async () => {
        const { service, make, file } = setup();
        const publicKey = make('id_ecdsa', '', 'ecdsa');

        expect(await service.create()).toEqual({
            installed: true,
            key: { path: '~/.ssh/id_ecdsa', publicKey, canRotate: true },
        });
        expect(existsSync(file('id_ed25519'))).toBe(false);
    });

    test('replaces an existing key at its SSH identity path and rejects a repeated confirmation', async () => {
        const { service, make, file } = setup();
        const original = { path: '~/.ssh/id_ed25519', publicKey: make('id_ed25519') };

        const [rotation, repeated] = await Promise.allSettled([service.rotate(original), service.rotate(original)]);

        expect(rotation.status).toBe('fulfilled');
        expect(repeated).toMatchObject({ status: 'rejected', reason: { code: 'conflict' } });
        const key = (await service.read()).key!;
        expect(key.publicKey).not.toBe(original.publicKey);
        const { stdout, exitCode } = Bun.spawnSync(['ssh-keygen', '-y', '-P', '', '-f', file('id_ed25519')]);
        expect({ path: key.path, disk: stdout.toString().trim(), exitCode }).toEqual({
            path: original.path,
            disk: key.publicKey,
            exitCode: 0,
        });
        expect(readFileSync(file('id_ed25519.pub'), 'utf8').trim()).toBe(key.publicKey);
        expect(statSync(file('id_ed25519')).mode & 0o777).toBe(0o600);
    });

    test('keeps a linked SSH identity intact', async () => {
        const { service, make, file } = setup();
        const publicKey = make('id_ed25519');
        renameSync(file('id_ed25519'), file('linked'));
        symlinkSync(file('linked'), file('id_ed25519'));

        await expect(service.rotate({ path: '~/.ssh/id_ed25519', publicKey })).rejects.toMatchObject({
            code: 'conflict',
        });
        expect((await service.read()).key).toEqual({ path: '~/.ssh/id_ed25519', publicKey });
    });

    test('keeps the existing identity if the rotation request is canceled', async () => {
        const { service, make } = setup();
        const original = { path: '~/.ssh/id_ed25519', publicKey: make('id_ed25519') };
        const controller = new AbortController();
        const rotation = service.rotate(original, controller.signal);
        controller.abort();

        await expect(rotation).rejects.toHaveProperty('name', 'AbortError');
        expect((await service.read()).key).toMatchObject(original);
    });

    test('prefers a key git can use by itself to one with a passphrase, and says when there is only that', async () => {
        const { service, make } = setup();
        const locked = make('id_ed25519', 'secret');

        expect((await service.read()).key).toEqual({ path: '~/.ssh/id_ed25519', publicKey: locked, locked: true });

        const open = make('id_ecdsa', '', 'ecdsa');
        expect((await service.read()).key).toEqual({ path: '~/.ssh/id_ecdsa', publicKey: open, canRotate: true });
    });

    test('reads the public half from the key when the file beside it is another key or gone', async () => {
        const { service, make, file } = setup();
        const real = make('id_ed25519').split(' ').slice(0, 2).join(' ');
        writeFileSync(file('id_ed25519.pub'), make('other'));

        expect((await service.read()).key?.publicKey).toStartWith(real);
        rmSync(file('id_ed25519.pub'));
        expect((await service.read()).key?.publicKey).toStartWith(real);
    });

    test('leaves a file it cannot read as a key alone', async () => {
        const { service, make, file } = setup();
        make('other');
        writeFileSync(file('id_ed25519'), 'mine');

        expect(await service.read()).toEqual({ installed: true });
        await expect(service.create()).rejects.toMatchObject({ code: 'conflict' });
        expect(readFileSync(file('id_ed25519'), 'utf8')).toBe('mine');
    });

    test('makes an RSA key beside the other one for a server that takes only that', async () => {
        const { service, make } = setup();
        const other = make('id_ed25519');

        expect(await service.read('rsa')).toEqual({ installed: true });
        const { key } = await service.create('rsa');
        expect(key?.path).toBe('~/.ssh/id_rsa');
        expect(key?.publicKey).toStartWith('ssh-rsa ');
        expect((await service.read()).key?.publicKey).toBe(other);
    });

    test('says that OpenSSH is missing', async () => {
        const { home, service } = setup('/nowhere');

        expect(await service.read()).toEqual({ installed: false });
        await expect(service.create()).rejects.toMatchObject({ code: 'unavailable' });
        expect(existsSync(join(home, '.ssh'))).toBe(false);
    });
});
