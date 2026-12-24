import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { sha256 } from '../bundleManifest';
import { signServerManifest } from '../serverManifest';

const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const bytes = Buffer.from('signed package');
const archiveEntry = (arch: string) => ({
    name: `clowdy-server-42-linux-${arch}.tar.gz`,
    size: bytes.length,
    sha256: sha256(bytes),
});
const signed = signServerManifest(
    { version: 42, protocol: 7, archives: { x64: archiveEntry('x64'), arm64: archiveEntry('arm64') } },
    privateKey
);

import { installCommand, installServer } from './install';
import { INSTALL_PROBE_COMMAND } from './installProbe';

let dir: string;
beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'clowdy-install-test-'));
    mkdirSync(path.join(dir, 'package'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// These cases execute the Linux server's shell commands locally; the macOS release job runs them.
it.skipIf(process.platform === 'win32')('passes the fixed fresh-only flag to the unpacked installer', () => {
    writeFileSync(path.join(dir, 'package/install.sh'), '#!/bin/sh\nprintf "%s" "$1" > "$TEST_RESULT"\n', {
        mode: 0o755,
    });
    execFileSync('tar', ['-czf', path.join(dir, 'archive.tar.gz'), '-C', dir, 'package']);
    const archive = readFileSync(path.join(dir, 'archive.tar.gz'));
    const result = spawnSync('sh', ['-c', installCommand(sha256(archive))], {
        input: archive,
        env: { ...process.env, TEST_RESULT: path.join(dir, 'result'), TMPDIR: dir },
    });
    expect([result.status, readFileSync(path.join(dir, 'result'), 'utf8')]).toEqual([0, '--fresh-only']);
    expect(readdirSync(dir).sort()).toEqual(['archive.tar.gz', 'package', 'result']);
});

it.skipIf(process.platform === 'win32')('does not retry without the guard when an older installer rejects it', () => {
    writeFileSync(path.join(dir, 'package/install.sh'), '#!/bin/sh\n[ "$1" != --fresh-only ]\n', { mode: 0o755 });
    execFileSync('tar', ['-czf', path.join(dir, 'archive.tar.gz'), '-C', dir, 'package']);
    const archive = readFileSync(path.join(dir, 'archive.tar.gz'));
    const result = spawnSync('sh', ['-c', installCommand(sha256(archive))], {
        input: archive,
        env: { ...process.env, TMPDIR: dir },
    });
    expect(result.status).toBe(1);
});

it
    .skipIf(process.platform === 'win32')
    .each(['substituted', 'truncated', 'unavailable hash tool', 'missing hash tool'])(
    'rejects %s before extracting or executing',
    failure => {
        writeFileSync(path.join(dir, 'package/install.sh'), '#!/bin/sh\ntouch "$TEST_RESULT"\n', { mode: 0o755 });
        execFileSync('tar', ['-czf', path.join(dir, 'archive.tar.gz'), '-C', dir, 'package']);
        const archive = readFileSync(path.join(dir, 'archive.tar.gz'));
        let input = archive;
        if (failure === 'substituted') {
            writeFileSync(path.join(dir, 'package/install.sh'), '#!/bin/sh\necho substituted > "$TEST_RESULT"\n', {
                mode: 0o755,
            });
            execFileSync('tar', ['-czf', path.join(dir, 'substituted.tar.gz'), '-C', dir, 'package']);
            input = readFileSync(path.join(dir, 'substituted.tar.gz'));
        } else if (failure === 'truncated') input = archive.subarray(0, archive.length - 1);
        const bin = path.join(dir, 'bin');
        mkdirSync(bin);
        if (failure === 'unavailable hash tool')
            writeFileSync(path.join(bin, 'sha256sum'), '#!/bin/sh\nexit 127\n', { mode: 0o755 });
        if (failure === 'missing hash tool') {
            for (const name of ['mktemp', 'rm']) {
                symlinkSync(execFileSync('which', [name], { encoding: 'utf8' }).trim(), path.join(bin, name));
            }
            symlinkSync('/bin/sh', path.join(bin, 'sh'));
        }
        const result = spawnSync('/bin/sh', ['-c', installCommand(sha256(archive))], {
            input,
            env: {
                ...process.env,
                PATH: failure === 'missing hash tool' ? bin : `${bin}:${process.env.PATH}`,
                TEST_RESULT: path.join(dir, 'result'),
                TMPDIR: dir,
            },
        });
        expect(result.error).toBeUndefined();
        expect(result.status).not.toBe(0);
        if (failure === 'missing hash tool') {
            expect(result.status).toBe(1);
            expect(result.stderr.toString()).toContain('sha256sum is required');
        }
        expect(readdirSync(dir).some(name => name.startsWith('tmp.'))).toBe(false);
        expect(() => readFileSync(path.join(dir, 'result'))).toThrow();
    }
);

it('rejects a hash that could alter the remote shell command', () => {
    expect(() => installCommand('bad; touch /tmp/unexpected')).toThrow('Invalid server package hash');
});

it.each([
    {
        packages: 'git openssh-client',
        message:
            'Required Linux packages could not be installed. On the server, run sudo apt-get update && sudo apt-get install git openssh-client, then try again.',
    },
    {
        packages: 'git; other-command',
        message:
            'Server installation failed or the package does not support safe first installation. Check the server and try again',
    },
])('reports only recognized package guidance from the installer ($packages)', async ({ packages, message }) => {
    await expect(
        installServer(
            { id: 'env_12345678', name: 'host', host: 'host' },
            {
                run: async (_program, args) => {
                    if (args.includes('-G'))
                        return { code: 0, signal: null, stderr: '', stdout: 'hostname host\nport 22\n' };
                    if (args.includes(INSTALL_PROBE_COMMAND))
                        return { code: 0, signal: null, stderr: '', stdout: 'x64' };
                    return {
                        code: 6,
                        signal: null,
                        stdout: '',
                        stderr: `clowdy-server: install required packages with: sudo apt-get update && sudo apt-get install ${packages}\n`,
                    };
                },
                start: () => {
                    throw new Error('unexpected tunnel');
                },
            },
            { knownHosts: '/tmp/known-hosts', nullDevice: '/dev/null' },
            { has: async () => true } as never,
            {
                repo: 'example/repo',
                shellVersion: '1.0.0',
                bundleVersion: 42,
                protocol: 7,
                publicKey,
                fetch: async url => new Response(url.endsWith('.json') ? signed : bytes),
            }
        )
    ).rejects.toThrow(message);
});

it('does not start the installer when cancellation arrives during a download', async () => {
    const { generateKeyPairSync } = await import('node:crypto');
    const { installServer } = await import('./install');
    const { signServerManifest } = await import('../serverManifest');
    const { sha256 } = await import('../bundleManifest');
    const { vi } = await import('vitest');
    const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const archive = Buffer.from('verified package');
    const entry = (arch: string) => ({
        name: `clowdy-server-42-linux-${arch}.tar.gz`,
        size: archive.length,
        sha256: sha256(archive),
    });
    const manifest = signServerManifest(
        { version: 42, protocol: 7, archives: { x64: entry('x64'), arm64: entry('arm64') } },
        privateKey
    );
    const abort = new AbortController();
    const run = vi.fn(async (_program: string, args: readonly string[]) => ({
        code: 0,
        signal: null,
        stderr: '',
        stdout: args.includes('-G') ? 'hostname host\nport 22\n' : 'x64',
    }));
    const fetch = async (url: string) => {
        if (url.endsWith('.json')) return new Response(manifest);
        abort.abort();
        return new Response(archive);
    };
    await expect(
        installServer(
            { id: 'env_12345678', name: 'host', host: 'host' },
            {
                run,
                start: () => {
                    throw new Error('unexpected tunnel');
                },
            },
            { knownHosts: '/tmp/known-hosts', nullDevice: '/dev/null' },
            { has: async () => true } as never,
            { repo: 'example/repo', shellVersion: '1.0.0', bundleVersion: 42, protocol: 7, publicKey, fetch },
            abort.signal
        )
    ).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(2);
});

it.skipIf(process.platform === 'win32')('passes the update-only flag to the verified package', () => {
    writeFileSync(path.join(dir, 'package/install.sh'), '#!/bin/sh\nprintf "%s" "$1" > "$TEST_RESULT"\n', {
        mode: 0o755,
    });
    execFileSync('tar', ['-czf', path.join(dir, 'archive.tar.gz'), '-C', dir, 'package']);
    const archive = readFileSync(path.join(dir, 'archive.tar.gz'));
    const result = spawnSync('sh', ['-c', installCommand(sha256(archive), 'update')], {
        input: archive,
        env: { ...process.env, TEST_RESULT: path.join(dir, 'result'), TMPDIR: dir },
    });
    expect([result.status, readFileSync(path.join(dir, 'result'), 'utf8')]).toEqual([0, '--update-only']);
});
