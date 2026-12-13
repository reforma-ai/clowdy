import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type SshRunner, sshPaths } from './ssh';
import { uninstallCommand, uninstallServer } from './uninstall';

import type { KnownHosts } from './trust';

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('uninstallCommand', () => {
    it('passes --yes by default and adds --purge only when requested', () => {
        expect(uninstallCommand(false)).toContain('exec "$bin" uninstall --yes');
        expect(uninstallCommand(false)).not.toContain('--purge');
        expect(uninstallCommand(true)).toContain('exec "$bin" uninstall --yes --purge');
    });
});

describe('uninstallServer', () => {
    const env = { id: 'env_1', name: 'Box', host: 'build.example.com', user: 'deploy' };

    it('verifies trust, runs clowdy-server uninstall over SSH, and reports missing server clearly', async () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'clowdy-uninstall-'));
        dirs.push(dir);
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, 'known_hosts'), '');

        let remoteExitCode = 0;
        const runs: string[][] = [];
        const runner: SshRunner = {
            run: async (_program, args) => {
                runs.push([...args]);
                if (args.includes('-G'))
                    return { code: 0, signal: null, stdout: 'hostname build.example.com\nport 22\n', stderr: '' };
                return { code: remoteExitCode, signal: null, stdout: '', stderr: '' };
            },
            start: () => {
                throw new Error('unexpected start');
            },
        };
        const known = { has: vi.fn(async () => true) } as unknown as KnownHosts;
        const paths = sshPaths(path.join(dir, 'known_hosts'), 'linux');

        await uninstallServer(env, runner, paths, known, true);
        expect(runs.at(-1)?.at(-1)).toContain('--yes --purge');

        remoteExitCode = 41;
        await expect(uninstallServer(env, runner, paths, known, false)).rejects.toThrow('not installed');

        const untrusted = { has: vi.fn(async () => false) } as unknown as KnownHosts;
        await expect(uninstallServer(env, runner, paths, untrusted, false)).rejects.toThrow(
            'Verify the host fingerprint'
        );
    });
});
