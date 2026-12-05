import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';

import { DirectSecrets } from './directSecrets';

const directories: string[] = [];
afterEach(async () => {
    await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function setup(available = true) {
    const dir = await mkdtemp(path.join(tmpdir(), 'clowdy-secret-test-'));
    directories.push(dir);
    const secrets = new DirectSecrets(dir, {
        isAsyncEncryptionAvailable: async () => available,
        encryptStringAsync: async value => Buffer.from(value.split('').reverse().join('')),
        decryptStringAsync: async value => ({ result: value.toString().split('').reverse().join('') }),
    });
    return { dir, secrets };
}

it('stores an encrypted token and removes it with the environment', async () => {
    const { dir, secrets } = await setup();
    const token = `${'a'.repeat(63)}b`;
    await secrets.save('env_12345678', token);
    expect((await readFile(path.join(dir, 'env_12345678.secret'))).toString()).not.toContain(token);
    expect(await secrets.get('env_12345678')).toBe(token);
    await secrets.remove('env_12345678');
    expect(await secrets.get('env_12345678')).toBeUndefined();
});

it('refuses to persist a token when secure storage is unavailable', async () => {
    const { secrets } = await setup(false);
    await expect(secrets.save('env_12345678', 'a'.repeat(64))).rejects.toThrow();
    expect(await secrets.get('env_12345678')).toBeUndefined();
});

it('removes a token when removal races an earlier save', async () => {
    const { secrets } = await setup();
    const save = secrets.save('env_12345678', 'a'.repeat(64));
    const remove = secrets.remove('env_12345678');
    await Promise.all([save, remove]);
    expect(await secrets.get('env_12345678')).toBeUndefined();
});

it('refuses an unbound old token for a destination that requires binding', async () => {
    const { secrets } = await setup();
    await secrets.save('env_12345678', 'a'.repeat(64));
    expect(await secrets.get('env_12345678', 'new destination', true)).toBeUndefined();
});
