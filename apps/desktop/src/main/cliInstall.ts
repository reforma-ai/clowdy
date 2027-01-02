import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { renameWhenFree } from './bundle';

const owner = 'Clowdy CLI launcher';
const quoteShell = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const batch = (value: string) => value.replaceAll('%', '%%');

async function read(file: string): Promise<string | undefined> {
    try {
        return await readFile(file, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return undefined;
    }
}

export function cliLauncher(platform: 'darwin' | 'win32', dataDir: string, executable: string): string {
    if (platform === 'win32') {
        const source = path.win32.join(dataDir, 'bin', 'clowdy.cmd');
        // Transfer to the daemon's batch file without CALL's second round of argument expansion.
        return [
            '@echo off',
            'setlocal DisableDelayedExpansion',
            'rem ' + owner,
            'set "CLOWDY_DATA_DIR=' + batch(dataDir) + '"',
            'set "CLOWDY_CLI_DESKTOP=' + batch(executable) + '"',
            '"' + batch(source) + '" %*',
            '',
        ].join('\r\n');
    }
    return [
        '#!/bin/sh',
        '# ' + owner,
        'export CLOWDY_DATA_DIR=' + quoteShell(dataDir),
        'export CLOWDY_CLI_DESKTOP=' + quoteShell(executable),
        'exec ' + quoteShell(path.join(dataDir, 'bin', 'clowdy')) + ' "$@"',
        '',
    ].join('\n');
}

async function shellPath(home: string, shell: string, env: NodeJS.ProcessEnv, dir: string, install: boolean) {
    const quoted = quoteShell(dir);
    const exportPath = `case ":$PATH:" in *:${quoted}:*) ;; *) export PATH=${quoted}:"$PATH" ;; esac`;
    let files: string[];
    let command = exportPath;
    switch (path.basename(shell)) {
        case 'zsh':
            files = [path.join(env.ZDOTDIR || home, '.zshrc')];
            break;
        case 'bash': {
            const profiles = ['.bash_profile', '.bash_login', '.profile'].map(name => path.join(home, name));
            let loginProfile = profiles[0];
            for (const profile of profiles) {
                if ((await read(profile)) === undefined) continue;
                loginProfile = profile;
                break;
            }
            files = [loginProfile, path.join(home, '.bashrc')];
            break;
        }
        case 'fish': {
            files = [path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'fish', 'config.fish')];
            const escaped = dir.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
            command = `fish_add_path --path '${escaped}'`;
            break;
        }
        default:
            return false;
    }
    for (const file of files) {
        const previous = await read(file);
        if (previous?.split(/\r?\n/).includes(command)) continue;
        if (!install) return false;
        await mkdir(path.dirname(file), { recursive: true });
        await appendFile(file, `${previous === undefined ? '' : '\n'}# Added by Clowdy CLI\n${command}\n`, {
            mode: 0o600,
        });
    }
    return true;
}

// Preserve the raw user Path (including %VARIABLE% entries) and its registry value type.
const windowsPathScript = String.raw`
$ErrorActionPreference = 'Stop'
$dir = $env:CLOWDY_CLI_INSTALL_DIR
$install = $env:CLOWDY_CLI_INSTALL_WRITE -eq '1'
$key = if ($install) {
    [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
} else {
    [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
}
if ($null -eq $key) { exit 0 }
try {
    $value = $key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $present = @($value -split ';' | Where-Object {
        $segment = [Environment]::ExpandEnvironmentVariables($_.Trim().Trim('"')).TrimEnd('\')
        $segment -eq $dir
    }).Count -gt 0
    if ($install -and !$present) {
        $kind = if ($null -eq $value) { [Microsoft.Win32.RegistryValueKind]::ExpandString } else { $key.GetValueKind('Path') }
        if ($kind -notin @('String', 'ExpandString')) { throw 'Unsupported user Path registry value' }
        $newPath = if ($value) { $value + ';' + $dir } else { $dir }
        $key.SetValue('Path', $newPath, $kind)
    }
} finally { $key.Dispose() }
if ($install) {
    Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class ClowdyEnvironment {
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr wParam, string lParam,
        uint flags, uint timeout, out UIntPtr result);
}
'@
    $result = [UIntPtr]::Zero
    [void][ClowdyEnvironment]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [UIntPtr]::Zero, 'Environment', 2, 1000, [ref]$result)
}
if ($install -or $present) { 'installed' }
`;

async function windowsPath(env: NodeJS.ProcessEnv, dir: string, install: boolean) {
    const systemRoot = env.SystemRoot;
    if (!systemRoot || !path.win32.isAbsolute(systemRoot) || /[;%]/.test(dir)) {
        throw new Error('Cannot configure the Windows user PATH for this folder');
    }
    const powershell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = Buffer.from(windowsPathScript, 'utf16le').toString('base64');
    const { stdout } = await promisify(execFile)(
        powershell,
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', script],
        {
            timeout: 15_000,
            windowsHide: true,
            env: { ...env, CLOWDY_CLI_INSTALL_DIR: dir, CLOWDY_CLI_INSTALL_WRITE: install ? '1' : '0' },
        }
    );
    return stdout.trim() === 'installed';
}

type CliLocation = {
    platform: 'darwin' | 'win32';
    home: string;
    shell: string;
    env: NodeJS.ProcessEnv;
    dataDir: string;
    executable: string;
};

export function createCliInstaller({ platform, home, shell, env, dataDir, executable }: CliLocation) {
    const dir = path.join(dataDir, 'cli');
    const filename = platform === 'win32' ? 'clowdy.cmd' : 'clowdy';
    const target = path.join(dir, filename);
    const content = cliLauncher(platform, dataDir, executable);
    const configure = (install: boolean) =>
        platform === 'win32' ? windowsPath(env, dir, install) : shellPath(home, shell, env, dir, install);
    let installing: Promise<void> | undefined;

    async function install() {
        // The running daemon refreshes this file when the app's bundle or runtime changes.
        await access(path.join(dataDir, 'bin', filename));
        if (platform === 'darwin' && (dir.includes(':') || !['zsh', 'bash', 'fish'].includes(path.basename(shell)))) {
            throw new Error('Unsupported shell or PATH directory');
        }
        const previous = await read(target);
        if (previous !== content) {
            const header = previous?.split(/\r?\n/, 3);
            if (header && !header.includes('# ' + owner) && !header.includes('rem ' + owner)) {
                throw new Error('There is already a different command at the Clowdy launcher path');
            }
            await mkdir(dir, { recursive: true });
            const temp = `${target}.${randomUUID()}`;
            try {
                await writeFile(temp, content, { mode: 0o755, flag: 'wx' });
                await renameWhenFree(temp, target);
            } finally {
                await rm(temp, { force: true });
            }
        }
        if (!(await configure(true))) throw new Error('Could not add the Clowdy launcher to PATH');
    }

    return {
        installed: async () => (await read(target)) === content && (await configure(false)),
        install: () =>
            (installing ??= install().finally(() => {
                installing = undefined;
            })),
    };
}
