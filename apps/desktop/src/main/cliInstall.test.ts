import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';

import { cliLauncher, createCliInstaller } from './cliInstall';

let home: string;
let dataDir: string;
let executable: string;

beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'clowdy cli-'));
    dataDir = path.join(home, "User's Clowdy");
    executable = path.join(home, 'Clowdy.app', 'Clowdy');
    await mkdir(path.join(dataDir, 'bin'), { recursive: true });
});

afterEach(() => rm(home, { recursive: true, force: true }));

test.skipIf(process.platform === 'win32')(
    'installs only the public launcher and preserves a custom shell profile',
    async () => {
        const { installed, install } = createCliInstaller({
            platform: 'darwin',
            home,
            dataDir,
            executable,
            env: {},
            shell: '/bin/bash',
        });
        const profile = path.join(home, '.profile');
        await writeFile(profile, '# Existing PATH setup\n');
        await writeFile(
            path.join(dataDir, 'bin', 'clowdy'),
            '#!/bin/sh\nprintf "%s\\n" "$CLOWDY_DATA_DIR" "$CLOWDY_CLI_DESKTOP" "$@"\nexit 9\n',
            { mode: 0o755 }
        );
        expect(await installed()).toBe(false);
        await Promise.all([install(), install()]);
        await install();
        expect(await installed()).toBe(true);
        const contents = await readFile(profile, 'utf8');
        expect(contents.match(/Added by Clowdy CLI/g)).toHaveLength(1);
        expect(contents).toMatch(/^# Existing PATH setup/);
        const lookupPath = execFileSync('/bin/sh', ['-c', '. "$1"; . "$1"; printf "%s" "$PATH"', 'sh', profile], {
            encoding: 'utf8',
            env: { PATH: '/usr/bin' },
        });
        expect(lookupPath.split(':')).toEqual([path.join(dataDir, 'cli'), '/usr/bin']);
        try {
            execFileSync(path.join(dataDir, 'cli', 'clowdy'), ['run', '--prompt', 'spaces and $characters'], {
                encoding: 'utf8',
                env: { PATH: lookupPath },
            });
            expect.unreachable('The launcher must return the wrapped command exit code');
        } catch (error) {
            expect(error).toMatchObject({
                status: 9,
                stdout: [dataDir, executable, 'run', '--prompt', 'spaces and $characters', ''].join('\n'),
            });
        }
    }
);

test('quotes the Windows launcher path without reparsing the command arguments', () => {
    const cmd = cliLauncher('win32', 'C:\\A B\\100%!', 'C:\\Program Files\\Clowdy.exe');
    expect(cmd).toContain('setlocal DisableDelayedExpansion');
    expect(cmd).toContain('set "CLOWDY_DATA_DIR=C:\\A B\\100%%!"');
    expect(cmd).toContain('set "CLOWDY_CLI_DESKTOP=C:\\Program Files\\Clowdy.exe"');
    expect(cmd).toContain('\r\n"C:\\A B\\100%%!\\bin\\clowdy.cmd" %*\r\n');
});
