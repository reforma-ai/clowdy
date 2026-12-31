import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, win32 } from 'node:path';

import { windowsPowerShell } from '../../process/powershell';
import { windowsScriptCommand } from '../../process/windows-command';
import { existingUserToolDirs, mergeToolPath, readClowdyInstalledDirs } from '../../tools/paths';
import { buildAgentEnv } from './env';

import type { SystemNode } from '../../providers/node-runtime';

type Env = Record<string, string | undefined>;

const SHELL_TIMEOUT_MS = 4000;
const VERSION_TIMEOUT_MS = 5000;
const MARKER = '__CLOWDY_PATH__';

/** What `find` returns: the program that was found and the name it was found under. */
export interface Found {
    path: string;
    name: string;
}

export interface DiscoveryOptions {
    env?: Env;
    platform?: NodeJS.Platform;
    home?: string;
    /** Reads the login shell's PATH or the saved Windows user PATH; tests replace it. */
    loginPath?: () => Promise<string | undefined>;
    /** Folders searched after the paths above; the usual install folders by default. */
    installDirs?: string[];
    /** Provider-declared paths relative to the home directory. */
    providerInstallDirs?: readonly string[];
    /** Folders put after every other in `path()`, asked each time: the program of the person with the same name wins (the private Node.js of Clowdy, `providers/node-runtime.ts`). */
    fallbackDirs?: () => readonly string[];
}

/** Folders where agents get installed that a GUI app's `PATH` does not have. */
function installDirs(home: string, providerDirs: readonly string[]): string[] {
    return [
        join(home, '.local', 'bin'),
        join(home, '.bun', 'bin'),
        join(home, '.cargo', 'bin'),
        join(home, '.npm-global', 'bin'),
        ...providerDirs.map(dir => join(home, dir)),
        '/opt/homebrew/bin',
        '/usr/local/bin',
    ];
}

/** Output beyond this is dropped: a startup file that chatters must not fill the daemon's memory. */
const CAPTURE_LIMIT = 64 * 1024;

/**
 * Runs a program and answers with what it printed once it has ended, or at the deadline with what it printed so far. A
 * program that leaves a process behind holding its pipes open never ends as far as `close` is concerned, and neither
 * may the daemon wait on it for ever. `undefined` when the program cannot be started.
 */
function capture(
    command: string,
    args: string[],
    {
        env,
        timeoutMs,
        stderr = false,
        mustSucceed = false,
    }: {
        env: Env;
        timeoutMs: number;
        stderr?: boolean;
        mustSucceed?: boolean;
    }
): Promise<string | undefined> {
    return new Promise(resolve => {
        const child = spawn(command, args, {
            stdio: ['ignore', 'pipe', stderr ? 'pipe' : 'ignore'],
            env,
            windowsHide: true,
        });
        let out = '';
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            resolve(mustSucceed ? undefined : out);
        }, timeoutMs);
        const collect = (text: string) => {
            if (out.length < CAPTURE_LIMIT) {
                out += text;
            }
        };

        child.stdout?.setEncoding('utf8').on('data', collect);
        child.stderr?.setEncoding('utf8').on('data', collect);
        child.once('error', () => {
            clearTimeout(timer);
            resolve(undefined);
        });
        child.once('close', code => {
            clearTimeout(timer);
            resolve(mustSucceed && code !== 0 ? undefined : out);
        });
    });
}

/** The `PATH` of the user's login shell. An app started from the dock has a bare one, and agents live in what the shell adds. */
export async function readLoginPath(env: Env, timeoutMs = SHELL_TIMEOUT_MS): Promise<string | undefined> {
    const out = await capture(env.SHELL || '/bin/zsh', ['-ilc', `printf '${MARKER}%s${MARKER}' "$PATH"`], {
        env: { ...env, TERM: 'dumb' },
        timeoutMs,
    });

    return out === undefined ? undefined : new RegExp(`${MARKER}(.*?)${MARKER}`, 's').exec(out)?.[1] || undefined;
}

/** Windows installers can add to the user PATH after the daemon has already started. */
async function readWindowsUserPath(env: Env): Promise<string | undefined> {
    const shell = windowsPowerShell(env.SystemRoot);
    if (!shell) return undefined;
    const args = [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Console]::Write([Environment]::GetEnvironmentVariable('Path', 'User'))",
    ];
    return capture(shell, args, { env, timeoutMs: SHELL_TIMEOUT_MS });
}

/**
 * Finds programs the way the user's terminal would: the login shell's `PATH` (read once), the daemon's own, and the usual
 * install folders. It answers "is this agent installed here, where, and which version" and nothing more.
 */
export class Discovery {
    private env: Env;
    private platform: NodeJS.Platform;
    private home: string;
    private readLogin: () => Promise<string | undefined>;
    private customInstallDirs: boolean;
    private extraDirs: string[];
    private fallbackDirs: () => readonly string[];
    private dirsPromise?: Promise<string[]>;
    private nodePromise?: Promise<SystemNode>;

    constructor(options: DiscoveryOptions = {}) {
        this.env = options.env ?? process.env;
        this.platform = options.platform ?? process.platform;
        this.home = options.home ?? homedir();
        this.readLogin =
            options.loginPath ??
            (() => (this.platform === 'win32' ? readWindowsUserPath(this.env) : readLoginPath(this.env)));
        this.customInstallDirs = options.installDirs !== undefined;
        this.extraDirs = options.installDirs ?? installDirs(this.home, options.providerInstallDirs ?? []);
        if (!options.installDirs && this.platform === 'win32') {
            const local = this.env.LOCALAPPDATA || win32.join(this.home, 'AppData', 'Local');
            this.extraDirs.push(win32.join(local, 'Microsoft', 'WinGet', 'Links'));
        }
        this.fallbackDirs = options.fallbackDirs ?? (() => []);
    }

    /** The folders searched, in order, without repeats. */
    dirs(): Promise<string[]> {
        this.dirsPromise ??= (async () => {
            const login = await this.readLogin().catch(() => undefined);
            const windows = this.platform === 'win32';
            const sepChar = windows ? win32.delimiter : delimiter;
            const search = windows ? [this.env.PATH, login] : [login, this.env.PATH];
            const raw = search.flatMap(path => path?.split(sepChar) ?? []).filter(Boolean);
            const toolDirs = this.customInstallDirs ? [] : existingUserToolDirs(this.home, this.platform, this.env);
            const merged =
                toolDirs.length > 0
                    ? mergeToolPath(
                          raw.join(sepChar),
                          toolDirs,
                          this.platform,
                          readClowdyInstalledDirs(this.home)
                      ).split(sepChar)
                    : raw;

            return [...new Set([...merged, ...this.extraDirs].filter(Boolean))];
        })();

        return this.dirsPromise;
    }

    /** The search path of the person's own environment, without what Clowdy adds after it. */
    async systemPath(): Promise<string> {
        return (await this.dirs()).join(delimiter);
    }

    /** The search path as a string, for the environment of an agent: the person's own, then the fallback folders. */
    async path(): Promise<string> {
        return [...new Set([...(await this.dirs()), ...this.fallbackDirs()])].join(delimiter);
    }

    /** The person's own `node` and `npm` and the version of that `node`; read once, until `refresh` or `fresh`. */
    systemNode(fresh = false): Promise<SystemNode> {
        if (fresh) {
            this.nodePromise = undefined;
        }

        this.nodePromise ??= (async () => {
            const PATH = await this.systemPath();
            const node = Bun.which('node', { PATH });
            const npm = Bun.which('npm', { PATH });
            const out = node
                ? await capture(node, ['--version'], {
                      env: buildAgentEnv({ daemonEnv: this.env, path: PATH }),
                      timeoutMs: VERSION_TIMEOUT_MS,
                  })
                : undefined;
            const version = out ? parseVersion(out) : undefined;

            return {
                ...(node && { node }),
                ...(npm && { npm }),
                ...(version && /^\d+\.\d+\.\d+$/.test(version) && { version }),
            };
        })();

        return this.nodePromise;
    }

    /** The first of `names` that exists as a program. A name with a path separator is checked as it is. */
    async find(names: string[]): Promise<Found | undefined> {
        const PATH = await this.path();

        for (const name of names) {
            let path = Bun.which(name, { PATH }) ?? undefined;
            if (!path && this.platform === 'win32' && /^[\w.-]+\.ps1$/i.test(name)) {
                path = (await this.dirs())
                    .map(dir => win32.join(dir, name))
                    .find(file => {
                        try {
                            return statSync(file, { throwIfNoEntry: false })?.isFile();
                        } catch {
                            return false;
                        }
                    });
            }

            if (path) {
                return { path, name };
            }
        }

        return undefined;
    }

    /** Forgets the cached search path, for when the user installed something and asks to look again. */
    refresh(): void {
        this.dirsPromise = undefined;
        this.nodePromise = undefined;
    }

    /** What `<program> --version` prints as a version, or `undefined` when it prints nothing usable in time. `path` is the search path it runs with (an agent's own, see `AgentRegistry.pathFor`). */
    async version(program: string, path?: string): Promise<string | undefined> {
        // The program is the user's, possibly one they pointed us at by hand: it gets what an agent gets, not the daemon's secrets.
        const env = buildAgentEnv({ daemonEnv: this.env, path: path ?? (await this.path()) });
        const launch = windowsScriptCommand(program, ['--version'], this.platform, env);
        const out = await capture(launch.command, launch.args, {
            env: launch.env,
            timeoutMs: VERSION_TIMEOUT_MS,
            stderr: true,
            mustSucceed: this.platform === 'win32',
        });

        return out === undefined ? undefined : parseVersion(out);
    }
}

/** `2.1.325 (Claude Code)` is `2.1.325`; `2026.09.01-abcdef` is itself; a line of prose is cut short. */
export function parseVersion(output: string): string | undefined {
    const line = output
        .split('\n')
        .map(text => text.trim())
        .find(Boolean);

    if (!line) {
        return undefined;
    }

    return /\bv?(\d+(?:\.\d+)+(?:[-+][\w.]+)?)/.exec(line)?.[1] ?? line.slice(0, 40);
}
