import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';

import { fingerprintOf, parseHostKey, RemoteError, type SshExit, type SshRunner } from './ssh';
import { confirmHostKey, KnownHosts, scanHostKeys } from './trust';

const folders: string[] = [];

function file(): string {
    const folder = mkdtempSync(path.join(tmpdir(), 'clowdy-known-hosts-'));

    folders.push(folder);

    return path.join(folder, 'remote', 'known_hosts');
}

afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function blobOf(type: string, seed: number): Buffer {
    return Buffer.concat([
        Buffer.from([0, 0, 0, type.length]),
        Buffer.from(type),
        Buffer.from([0, 0, 0, 32]),
        Buffer.alloc(32, seed),
    ]);
}

const keyOf = (type: string, seed: number) => parseHostKey(type, blobOf(type, seed).toString('base64'))!;
const ED = keyOf('ssh-ed25519', 1);
const ED2 = keyOf('ssh-ed25519', 2);
const RSA = keyOf('ssh-rsa', 3);

/** A runner that answers every scan with `output`. */
function scanner(output: string, extra: Partial<SshExit> = {}): SshRunner & { calls: string[][] } {
    const calls: string[][] = [];

    return {
        calls,
        run: async (_program, args) => {
            calls.push([...args]);

            return { code: 0, signal: null, stdout: output, stderr: '', ...extra };
        },
        start: () => {
            throw new Error('not used');
        },
    };
}

const line = (name: string, key: { keyType: string; key: string }) => `${name} ${key.keyType} ${key.key}\n`;

describe('the known hosts file', () => {
    test('trusts a key under [host]:port, mode 0600, and tags the environment that trusted it', async () => {
        const known = new KnownHosts(file());

        await known.add('[10.0.0.5]:2222', ED, 'env_a');

        expect(readFileSync(known.file, 'utf8')).toBe(`[10.0.0.5]:2222 ssh-ed25519 ${ED.key} clowdy:env_a\n`);

        if (process.platform !== 'win32') expect(statSync(known.file).mode & 0o777).toBe(0o600);

        expect(await known.has('[10.0.0.5]:2222')).toBe(true);
        expect(await known.has('10.0.0.5')).toBe(false);
        expect(await known.has('[10.0.0.6]:2222')).toBe(false);
        expect(await known.keysFor('[10.0.0.5]:2222')).toEqual([ED]);
    });

    test('does not trust a host through a hashed, a revoked or a certificate-authority line, or a comment', async () => {
        const target = file();

        await new KnownHosts(target).add('other', ED, 'env_x');
        writeFileSync(
            target,
            [
                `|1|c2FsdA==|aGFzaA== ssh-ed25519 ${ED.key}`,
                `@revoked h ssh-ed25519 ${ED.key}`,
                `@cert-authority h ssh-ed25519 ${ED.key}`,
                `# h ssh-ed25519 ${ED.key}`,
                `h ssh-ed25519 notakey`,
                '',
            ].join('\n')
        );

        expect(await new KnownHosts(target).has('h')).toBe(false);
    });

    test('refuses to write a host name that could add or change a line', async () => {
        const known = new KnownHosts(file());

        for (const name of ['a b', 'a\nb ssh-ed25519 AAAA', 'a,b', '@revoked', '', '[h]:99999999x']) {
            await expect(known.add(name, ED, 'env_a')).rejects.toThrow(RemoteError);
        }
    });

    test('a key trusted by two environments is one line naming both, and goes when the last one is removed', async () => {
        const known = new KnownHosts(file());

        await known.add('h', ED, 'env_a');
        await known.add('h', ED, 'env_b');

        expect(readFileSync(known.file, 'utf8')).toBe(`h ssh-ed25519 ${ED.key} clowdy:env_a,env_b\n`);

        await known.removeEnvironment('env_a');

        expect(await known.has('h')).toBe(true);

        await known.removeEnvironment('env_b');

        expect(await known.has('h')).toBe(false);
        expect(readFileSync(known.file, 'utf8')).toBe('');
    });

    test('removing an environment leaves the lines of the others, and a line nobody tagged', async () => {
        const target = file();
        const known = new KnownHosts(target);

        await known.add('one', ED, 'env_a');
        await known.add('two', RSA, 'env_b');
        writeFileSync(target, `${readFileSync(target, 'utf8')}hand ssh-ed25519 ${ED2.key}\n`);

        await known.removeEnvironment('env_a');

        expect(await known.has('one')).toBe(false);
        expect(await known.has('two')).toBe(true);
        expect(await known.has('hand')).toBe(true);
    });

    test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
        'a file that cannot be read trusts nothing, and a change refuses to rewrite it from nothing',
        async () => {
            const knownFile = file();
            const known = new KnownHosts(knownFile);

            await known.add('[h]:2222', ED, 'env_aaaaaaaaaaaaaaaa');

            const before = readFileSync(knownFile, 'utf8');

            chmodSync(knownFile, 0o000);

            try {
                expect(await known.has('[h]:2222')).toBe(false);
                await expect(known.add('[other]:2222', ED2, 'env_bbbbbbbbbbbbbbbb')).rejects.toThrow();
                await expect(known.removeEnvironment('env_aaaaaaaaaaaaaaaa')).rejects.toThrow();
            } finally {
                chmodSync(knownFile, 0o600);
            }

            expect(readFileSync(knownFile, 'utf8')).toBe(before);
            expect(await known.has('[h]:2222')).toBe(true);
        }
    );

    test('changes made at once are all kept', async () => {
        const known = new KnownHosts(file());

        await Promise.all(Array.from({ length: 10 }, (_, index) => known.add(`h${index}`, ED, `env_${index}`)));

        for (let index = 0; index < 10; index++) expect(await known.has(`h${index}`)).toBe(true);
    });
});

describe('looking at a host key', () => {
    test('scans the name and port it is given, and returns the best key with every key the host offered', async () => {
        const runner = scanner(line('h', RSA) + line('h', ED));
        const { best, keys } = await scanHostKeys(runner, '10.0.0.5', 2222);

        expect(runner.calls[0]).toEqual(['-p', '2222', '-t', 'ed25519,ecdsa,rsa', '-T', '10', '--', '10.0.0.5']);
        expect(best).toEqual(ED);
        expect(keys).toHaveLength(2);
    });

    test('says unreachable when the host shows no key, and ssh-missing when there is no ssh-keyscan', async () => {
        await expect(scanHostKeys(scanner(''), 'h', 22, 'Build')).rejects.toMatchObject({ failure: 'unreachable' });
        await expect(
            scanHostKeys(scanner('', { code: null, error: Object.assign(new Error('x'), { code: 'ENOENT' }) }), 'h', 22)
        ).rejects.toMatchObject({ failure: 'ssh-missing' });
        await expect(
            scanHostKeys(scanner('', { stderr: 'getaddrinfo nope: Name or service not known' }), 'nope', 22, 'nope')
        ).rejects.toThrow('Could not find a host');
    });

    test('trusts the key the person confirmed, found among what the host shows now', async () => {
        const known = new KnownHosts(file());
        const key = await confirmHostKey(
            scanner(line('h', ED2) + line('h', ED)),
            known,
            { name: '[h]:2222', hostname: 'h', port: 2222, environmentId: 'env_a', label: 'h' },
            ED.fingerprint
        );

        expect(key).toEqual(ED);
        expect(await known.keysFor('[h]:2222')).toEqual([ED]);
    });

    test('trusts nothing when the host shows another key than the one confirmed: the key changed between the two looks', async () => {
        const known = new KnownHosts(file());

        await expect(
            confirmHostKey(
                scanner(line('h', ED2)),
                known,
                { name: 'h', hostname: 'h', port: 22, environmentId: 'env_a', label: 'h' },
                ED.fingerprint
            )
        ).rejects.toMatchObject({ failure: 'host-key-changed' });
        expect(await known.has('h')).toBe(false);
    });

    test('computes the fingerprint from the key, not from anything the scan printed', async () => {
        const forged = `h ssh-ed25519 ${ED2.key} ${ED.fingerprint}\n`;
        const { best } = await scanHostKeys(scanner(forged), 'h', 22);

        expect(best.fingerprint).toBe(fingerprintOf(blobOf('ssh-ed25519', 2)));
        expect(best.fingerprint).not.toBe(ED.fingerprint);
    });

    test('imports entries from a legacy file, deduplicates by host and key, and removes the legacy file', async () => {
        const known = new KnownHosts(file());
        await known.add('existing', ED, 'env_a');
        const legacy = path.join(path.dirname(known.file), 'ssh_known_hosts');
        writeFileSync(
            legacy,
            `existing ssh-ed25519 ${ED.key} clowdy:conn_1\nbackend-host ssh-ed25519 ${ED2.key} clowdy:conn_2\n`,
            'utf8'
        );

        await known.importFile(legacy);

        expect(await known.keysFor('existing')).toEqual([ED]);
        expect(await known.keysFor('backend-host')).toEqual([ED2]);
        expect(readFileSync(known.file, 'utf8')).toContain('clowdy:env_a,conn_1');
        expect(existsSync(legacy)).toBe(false);
    });
});
