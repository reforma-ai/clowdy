import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';

import { probeUpdateTarget } from './updateProbe';

import type { SshRunner } from './ssh';

const dir = mkdtempSync(path.join(tmpdir(), 'clowdy-update-'));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// The probe runs on the Linux server; the macOS release job executes this shell fixture.
it.skipIf(process.platform === 'win32').each([
    ['41', { version: 41, available: true }],
    ['42', { version: 42, available: false }],
    ['41-dev.20261222035628', { version: 41, available: true }],
    ['42-dev.20261222035628', { version: 42, available: false }],
])('checks the installed release %s', async (version, expected) => {
    mkdirSync(path.join(dir, '.local/share/clowdy/server'), { recursive: true });
    symlinkSync(`releases/${version}`, path.join(dir, '.local/share/clowdy/server/current'));
    mkdirSync(path.join(dir, 'bin'));
    writeFileSync(path.join(dir, 'bin/uname'), '#!/bin/sh\n[ "$1" = -s ] && echo Linux || echo x86_64\n', {
        mode: 0o755,
    });
    const runner = {
        run: async (_program: 'ssh' | 'ssh-keyscan', args: readonly string[]) => ({
            code: 0,
            signal: null,
            stderr: '',
            stdout: args.includes('-G')
                ? 'hostname host\nport 22\n'
                : execFileSync('sh', ['-c', args.at(-1)!], {
                      encoding: 'utf8',
                      env: { HOME: dir, PATH: `${dir}/bin:/usr/bin:/bin` },
                  }),
        }),
    } as unknown as SshRunner;
    expect(
        await probeUpdateTarget(
            { id: 'env_test', name: 'host', host: 'host' },
            runner,
            { knownHosts: '/tmp/known', nullDevice: '/dev/null' },
            { has: async () => true } as never,
            42
        )
    ).toMatchObject(expected);
});

it.each(['43', 'custom'])('refuses a newer or unknown installed version: %s', async version => {
    const runner = {
        run: async (_program: 'ssh' | 'ssh-keyscan', args: readonly string[]) => ({
            code: 0,
            signal: null,
            stderr: '',
            stdout: args.includes('-G') ? 'hostname host\nport 22\n' : `x64 ${version}`,
        }),
    } as unknown as SshRunner;
    await expect(
        probeUpdateTarget(
            { id: 'env_test', name: 'host', host: 'host' },
            runner,
            { knownHosts: '/tmp/known', nullDevice: '/dev/null' },
            { has: async () => true } as never,
            42
        )
    ).rejects.toThrow();
});
