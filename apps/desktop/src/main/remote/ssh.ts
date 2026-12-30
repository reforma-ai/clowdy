import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import { isValidRemoteUser, type RemoteEnvironment, type RemoteFailure } from '../../shared/remote';

/**
 * The system OpenSSH client, driven as three kinds of process (https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-280-remote-linux/plan.md, decisions 1 to 3):
 * `ssh-keyscan` to look at a host's key, `ssh` to read its `daemon.json`, and `ssh -N -L` to carry the daemon's port.
 *
 * Every command is an argument array, never a shell string. What the person typed (host, user, identity file, data folder)
 * reaches `ssh` as one argument each, after `--` where `ssh` takes it, and the remote command is fixed text: the data
 * folder travels on its standard input, so no value is ever part of a command a shell parses.
 *
 * The person's `~/.ssh/config` is honoured (aliases, `ProxyJump`, `IdentityFile`): no `-F` is passed. Our `-o` options come
 * first on the command line, and the first value `ssh` obtains for an option wins, so a config cannot weaken them.
 */

/** Where the app's own trust lives and which file is the null device here. */
export interface SshPaths {
    /** `<userData>/remote/known_hosts`: the only file that decides which host keys are trusted. */
    knownHosts: string;
    /** `/dev/null`, or `NUL` on Windows. */
    nullDevice: string;
    /** Private `0o700` socket folder for Clowdy-managed SSH ControlMaster multiplexing (POSIX only). */
    controlDir?: string;
    /** The resolved peer's name in a private snapshot of the known-hosts file. */
    pinnedHostKeyName?: string;
}

const SSH_CONTROL_PERSIST_SECONDS = 600;

/**
 * Ensures a short user-private directory for OpenSSH ControlPath sockets so paths stay well under macOS's 104-byte UNIX
 * socket limit and cannot be swapped or read by other local users.
 */
export function sshControlDir(
    root = '/tmp',
    uid = process.getuid?.(),
    platform: NodeJS.Platform = process.platform
): string | undefined {
    if (platform === 'win32' || uid === undefined) return undefined;

    const dir = path.posix.join(root, `clowdy-ssh-${uid}`);

    try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const info = lstatSync(dir);

        if (info.isSymbolicLink() || !info.isDirectory() || info.uid !== uid) return undefined;

        if ((info.mode & 0o077) !== 0) chmodSync(dir, 0o700);

        return dir;
    } catch {
        return undefined;
    }
}

export function sshPaths(
    knownHosts: string,
    platform: NodeJS.Platform = process.platform,
    controlDir?: string
): SshPaths {
    // On Windows the path goes inside `-o`, which ssh parses as a configuration line: forward slashes need no escape there.
    return platform === 'win32'
        ? { knownHosts: knownHosts.replaceAll('\\', '/'), nullDevice: 'NUL' }
        : { knownHosts, nullDevice: '/dev/null', ...(controlDir && { controlDir }) };
}

/** Deterministic per-target ControlPath inside `paths.controlDir`, scoped to knownHosts, target and identityFile. */
export function sshControlSocket(target: SshTarget, paths: SshPaths): string | undefined {
    if (!paths.controlDir || paths.pinnedHostKeyName) return undefined;

    const digest = createHash('sha256')
        .update(
            JSON.stringify([
                paths.knownHosts,
                target.host,
                target.user ?? '',
                target.port ?? 22,
                target.identityFile ?? '',
            ])
        )
        .digest('hex')
        .slice(0, 20);

    return `${paths.controlDir}/c-${digest}.sock`;
}

/** The part of an environment that decides how `ssh` is started. */
export type SshTarget = Pick<RemoteEnvironment, 'host' | 'user' | 'port' | 'identityFile'>;

/** A failure of the program, or that it could not be started (`error`, `ENOENT` when `ssh` is not installed). */
export class RemoteError extends Error {
    constructor(
        readonly failure: RemoteFailure,
        message: string
    ) {
        super(message);
    }
}

export interface SshExit {
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
    /** Set when the program could not be started. */
    error?: NodeJS.ErrnoException;
    /** The program was stopped because it ran out of time. */
    timedOut?: boolean;
    /** The program printed more than the output limit allows and was stopped: `stdout` is only its beginning. */
    truncated?: boolean;
}

/** A tunnel process: it runs until it is killed or the connection ends. */
export interface SshProcess {
    readonly pid: number | undefined;
    /** Settles when the process has ended, whoever ended it. */
    readonly exited: Promise<SshExit>;
    /** Asks it to end (and ends it for good after a short grace). Safe to call again. */
    kill(): void;
}

export interface SshRunner {
    /** Runs a program to its end, with `input` on its standard input. Never rejects: a failure is in the result. */
    run(
        program: 'ssh' | 'ssh-keyscan',
        args: readonly string[],
        options: { input?: string | Uint8Array; timeoutMs: number; signal?: AbortSignal }
    ): Promise<SshExit>;
    /** Starts `ssh` as a process that is left running. */
    start(args: readonly string[]): SshProcess;
}

const OUTPUT_LIMIT_BYTES = 64 * 1024;
const KILL_GRACE_MS = 2000;

/** What the child sees: the app's environment without Electron's, and a fixed locale so the messages we classify stay English. */
export function sshEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const result: NodeJS.ProcessEnv = {};

    for (const [name, value] of Object.entries(env)) {
        const upper = name.toUpperCase();

        if (value !== undefined && !upper.startsWith('ELECTRON_') && upper !== 'LC_ALL' && upper !== 'LANGUAGE') {
            result[name] = value;
        }
    }

    result.LC_ALL = 'C';

    return result;
}

function collect(limit: number) {
    let text = '';
    let truncated = false;

    return {
        add(chunk: Buffer | string) {
            if (truncated) return;

            text += chunk.toString();

            if (text.length > limit) {
                text = text.slice(0, limit);
                truncated = true;
            }
        },
        text: () => text,
        truncated: () => truncated,
    };
}

/** `ssh` and `ssh-keyscan` from the PATH, started with `spawn` and no shell. */
export function nodeSshRunner(env: NodeJS.ProcessEnv = process.env): SshRunner {
    return {
        run(program, args, { input, timeoutMs, signal }) {
            return new Promise(resolve => {
                const out = collect(OUTPUT_LIMIT_BYTES);
                const err = collect(OUTPUT_LIMIT_BYTES);
                let timedOut = false;
                let settled = false;
                const finish = (exit: Omit<SshExit, 'stdout' | 'stderr'>) => {
                    if (settled) return;

                    settled = true;
                    clearTimeout(timer);
                    signal?.removeEventListener('abort', cancel);
                    resolve({
                        ...exit,
                        stdout: out.text(),
                        stderr: err.text(),
                        ...(timedOut && { timedOut }),
                        ...(out.truncated() && { truncated: true }),
                    });
                };
                let child: ReturnType<typeof spawn>;

                try {
                    child = spawn(program, [...args], {
                        env: sshEnvironment(env),
                        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
                        windowsHide: true,
                    });
                } catch (error) {
                    resolve({
                        code: null,
                        signal: null,
                        stdout: '',
                        stderr: '',
                        error: error as NodeJS.ErrnoException,
                    });

                    return;
                }

                const timer = setTimeout(() => {
                    timedOut = true;
                    child.kill('SIGKILL');
                }, timeoutMs);
                const cancel = () => child.kill('SIGKILL');

                if (signal?.aborted) cancel();
                else signal?.addEventListener('abort', cancel, { once: true });

                child.stdout?.on('data', chunk => {
                    out.add(chunk);

                    // A host that answers with more than a `daemon.json` is not one.
                    if (out.truncated()) child.kill('SIGKILL');
                });
                child.stderr?.on('data', chunk => err.add(chunk));
                child.on('error', error => finish({ code: null, signal: null, error: error as NodeJS.ErrnoException }));
                child.on('close', (code, signal) => finish({ code, signal }));

                if (input !== undefined) {
                    child.stdin?.on('error', () => undefined);
                    child.stdin?.end(input);
                }
            });
        },

        start(args) {
            const err = collect(16 * 1024);
            let ended = false;
            let child: ReturnType<typeof spawn> | undefined;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const exited = new Promise<SshExit>(resolve => {
                const finish = (exit: Omit<SshExit, 'stdout' | 'stderr'>) => {
                    if (ended) return;

                    ended = true;
                    clearTimeout(timer);
                    resolve({ ...exit, stdout: '', stderr: err.text() });
                };

                try {
                    child = spawn('ssh', [...args], {
                        env: sshEnvironment(env),
                        stdio: ['pipe', 'ignore', 'pipe'],
                        windowsHide: true,
                    });
                } catch (error) {
                    finish({ code: null, signal: null, error: error as NodeJS.ErrnoException });

                    return;
                }

                child.stderr?.on('data', chunk => err.add(chunk));
                child.on('error', error => finish({ code: null, signal: null, error: error as NodeJS.ErrnoException }));
                child.on('close', (code, signal) => finish({ code, signal }));
            });

            return {
                pid: child?.pid,
                exited,
                kill() {
                    if (ended || !child) return;

                    child.stdin?.destroy();
                    child.kill('SIGTERM');
                    timer ??= setTimeout(() => child?.kill('SIGKILL'), KILL_GRACE_MS);
                    timer.unref();
                },
            };
        },
    };
}

/**
 * The value of `-o Name=value` for a path: ssh reads it as a configuration line, where whitespace separates values and `%`
 * and `${` start an expansion. Quoted, with the quote and the backslash escaped, and `%` doubled; a `${` has no escape, so
 * such a path is refused (the app's own folder never has one).
 */
export function sshPathOption(name: string, value: string): string {
    if (value.includes('${') || /[\0\r\n]/.test(value)) throw new Error(`Cannot pass ${name} to ssh: ${value}`);

    return `${name}="${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`;
}

/** The text of a path as `-i` takes it: ssh expands `%` tokens in it, so a literal `%` is doubled. */
function identityArgument(file: string): string {
    return file.replaceAll('%', '%%');
}

/**
 * The options of every `ssh` run. Trust comes from the app's own known_hosts only; nothing is forwarded except what a
 * caller adds; no prompt can open (`BatchMode`); and a config file cannot hand out the agent, a display or a control socket.
 * `IgnoreUnknown` comes first so older OpenSSH clients still run.
 */
export function commonOptions(
    { knownHosts, nullDevice, pinnedHostKeyName }: SshPaths,
    controlSocket?: string
): string[] {
    const options: string[] = [
        'IgnoreUnknown=KnownHostsCommand,ForkAfterAuthentication',
        'BatchMode=yes',
        'StrictHostKeyChecking=yes',
        sshPathOption('UserKnownHostsFile', knownHosts),
        `GlobalKnownHostsFile=${nullDevice}`,
        'KnownHostsCommand=none',
        'CheckHostIP=no',
        'VerifyHostKeyDNS=no',
        'UpdateHostKeys=no',
        'HashKnownHosts=no',
        ...(pinnedHostKeyName ? [`HostKeyAlias=${pinnedHostKeyName}`, 'ForkAfterAuthentication=no'] : []),
        'ExitOnForwardFailure=yes',
        'ServerAliveInterval=15',
        'ServerAliveCountMax=3',
        'ConnectTimeout=10',
        'ForwardAgent=no',
        'ForwardX11=no',
        'ForwardX11Trusted=no',
        // Not `yes`: that would clear the one `-L` as well. `no` keeps it when the config says `ClearAllForwardings yes`.
        'ClearAllForwardings=no',
        ...(controlSocket
            ? [
                  'ControlMaster=auto',
                  sshPathOption('ControlPath', controlSocket),
                  `ControlPersist=${SSH_CONTROL_PERSIST_SECONDS}`,
              ]
            : ['ControlMaster=no', 'ControlPath=none']),
        'LogLevel=ERROR',
        'PermitLocalCommand=no',
        'RemoteCommand=none',
        'Tunnel=no',
    ];

    return options.flatMap(option => ['-o', option]);
}

/**
 * The connection part every run shares: our options, then the environment's own port, user and key. `-p`, `-l` and `-i`
 * given here win over the config's `Port`, `User` and the order of its `IdentityFile`s.
 */
export function baseArguments(target: SshTarget, paths: SshPaths): string[] {
    return [
        ...commonOptions(paths, sshControlSocket(target, paths)),
        ...(target.identityFile ? ['-i', identityArgument(target.identityFile), '-o', 'IdentitiesOnly=yes'] : []),
        ...(target.port === undefined ? [] : ['-p', String(target.port)]),
        ...(target.user ? ['-l', target.user] : []),
    ];
}

/** Closes any persisted OpenSSH ControlMaster for `target` without touching the remote host. */
export async function closeControlMaster(runner: SshRunner, target: SshTarget, paths: SshPaths): Promise<void> {
    if (!sshControlSocket(target, paths)) return;

    await runner
        .run('ssh', [...baseArguments(target, paths), '-O', 'exit', '--', target.host], { timeoutMs: 2000 })
        .catch(() => undefined);
}

/** Cancels active port forwards on a persisted ControlMaster so the master connection stays warm without holding ports. */
export async function cancelControlForwards(
    runner: SshRunner,
    target: SshTarget,
    paths: SshPaths,
    localPort: number,
    remotePort: number
): Promise<void> {
    if (!sshControlSocket(target, paths)) return;

    await runner
        .run(
            'ssh',
            [
                ...baseArguments(target, paths),
                '-O',
                'cancel',
                '-L',
                `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
                '--',
                target.host,
            ],
            { timeoutMs: 2000 }
        )
        .catch(() => undefined);
}

/**
 * Runs on the host, under whatever the account's login shell is (bash, zsh, dash, fish, csh): one single-quoted `sh -c` script with no
 * `'`, `\` or `!` in it. It reads the data folder from its standard input (an empty line: the default) and prints `daemon.json`, so
 * a path with spaces, quotes or `$` is data to it, never code. `CLOWDY_DATA_DIR` is what the daemon itself honours.
 */
export const DISCOVERY_COMMAND =
    'sh -c \'IFS= read -r d; [ -n "$d" ] || d=${CLOWDY_DATA_DIR:-$HOME/.local/share/clowdy/daemon}; exec cat -- "$d/daemon.json"\'';

/** What goes to the discovery command's standard input: the environment's data folder, or an empty line for the default. */
export function discoveryInput(dataDir: string | undefined): string {
    return `${dataDir ?? ''}\n`;
}

export function discoveryArguments(target: SshTarget, paths: SshPaths): string[] {
    return [...baseArguments(target, paths), '-T', '--', target.host, DISCOVERY_COMMAND];
}

/** The effective configuration of a host (`ssh -G`): what its alias and the config files make of it. */
export function configArguments(target: SshTarget, paths: SshPaths): string[] {
    // A user's background preference can make OpenSSH reject -G because it has no remote command.
    return [...baseArguments(target, paths), '-o', 'ForkAfterAuthentication=no', '-G', '--', target.host];
}

/**
 * Held open on multiplexed SSH tunnels instead of `-N`: OpenSSH sends `-L` to an existing `ControlMaster` and
 * exits `0` immediately when `-N` is passed, whereas a stdin-blocking command stays alive as a supervised process.
 */
export const TUNNEL_HOLD_COMMAND = "sh -c 'exec cat >/dev/null'";

/**
 * The tunnel: one forward from a loopback port here to the daemon's loopback port there, no session, no terminal.
 * `ClearAllForwardings=yes` is not an option: it clears these forwards as well (the command line is not exempt), so a
 * config's own forwards are refused instead (`resolveHost`), and `ClearAllForwardings=no` (in the common options) keeps
 * them when the config asks to clear all.
 */
export interface BrowserForwardSockets {
    daemon: string;
    socks: string;
}

export function tunnelArguments(
    target: SshTarget,
    paths: SshPaths,
    localPort: number,
    remotePort: number,
    browser?: BrowserForwardSockets
): string[] {
    if (!Number.isInteger(localPort) || !Number.isInteger(remotePort)) throw new Error('A forward needs two ports');

    // A new foreground carrier keeps both forwards on one SSH connection. OpenSSH does not add a Unix SOCKS
    // listener to an existing master, and the carrier must close its own browser streams when it exits.
    const tunnelPaths = browser ? { ...paths, controlDir: undefined } : paths;
    const holdOpen = sshControlSocket(target, tunnelPaths) !== undefined;

    return [
        ...baseArguments(target, tunnelPaths),
        ...(holdOpen ? ['-T'] : ['-N', '-T']),
        '-L',
        `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
        ...(browser
            ? [
                  '-o',
                  'StreamLocalBindMask=0177',
                  '-o',
                  'StreamLocalBindUnlink=no',
                  '-L',
                  `${browser.daemon}:127.0.0.1:${remotePort}`,
                  '-D',
                  browser.socks,
              ]
            : []),
        '--',
        target.host,
        ...(holdOpen ? [TUNNEL_HOLD_COMMAND] : []),
    ];
}

export function keyscanArguments(hostname: string, port: number): string[] {
    return ['-p', String(port), '-t', 'ed25519,ecdsa,rsa', '-T', '10', '--', hostname];
}

/** What `ssh -G` says about a host that matters here. */
export interface EffectiveConfig {
    hostname: string;
    port: number;
    user?: string;
    /** The name known_hosts entries are keyed by when `HostKeyAlias` is set. */
    hostKeyAlias?: string;
    /** The host is reached through `ProxyJump` or `ProxyCommand`. */
    proxied: boolean;
    /** `LocalForward`, `RemoteForward` and `DynamicForward` lines the config adds. */
    forwards: string[];
}

/** The settings of `ssh -G` output (one `name value` per line). */
export function parseEffectiveConfig(output: string): EffectiveConfig | undefined {
    const settings = new Map<string, string[]>();

    for (const line of output.split(/\r?\n/)) {
        const [name, ...rest] = line.trim().split(/\s+/);

        if (!name) continue;

        const key = name.toLowerCase();

        settings.set(key, [...(settings.get(key) ?? []), rest.join(' ')]);
    }

    const hostname = settings.get('hostname')?.[0];
    const port = Number(settings.get('port')?.[0]);
    const user = settings.get('user')?.[0];

    if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;

    const set = (key: string) => settings.get(key)?.filter(value => value !== '' && value.toLowerCase() !== 'none');

    return {
        hostname: hostname.toLowerCase(),
        port,
        ...(user && isValidRemoteUser(user) && { user }),
        ...(set('hostkeyalias')?.[0] && { hostKeyAlias: set('hostkeyalias')?.[0] }),
        proxied: Boolean(set('proxyjump')?.length || set('proxycommand')?.length),
        forwards: ['localforward', 'remoteforward', 'dynamicforward'].flatMap(key =>
            (set(key) ?? []).map(value => `${key} ${value}`)
        ),
    };
}

/** The name `known_hosts` knows a host by: the host, with the port in brackets unless it is 22. */
export function knownHostsName({
    hostname,
    port,
    hostKeyAlias,
}: Pick<EffectiveConfig, 'hostname' | 'port' | 'hostKeyAlias'>): string {
    const name = hostKeyAlias ?? hostname;

    return port === 22 ? name : `[${name}]:${port}`;
}

export interface HostKey {
    /** `ssh-ed25519`, `ecdsa-sha2-nistp256`, `ssh-rsa`, ... */
    keyType: string;
    /** The key as base64, as known_hosts holds it. */
    key: string;
    /** `SHA256:` and the unpadded base64 of the key's SHA-256, as `ssh-keygen -l` prints it. */
    fingerprint: string;
}

const KEY_TYPES = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521))$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_KEY_BYTES = 8 * 1024;

/** The fingerprint of a public key blob. Computed here from the key itself, never read from any program's text. */
export function fingerprintOf(blob: Buffer): string {
    return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

/** The key type a public key blob starts with: a length and a string. */
function blobKeyType(blob: Buffer): string | undefined {
    if (blob.length < 4) return undefined;

    const length = blob.readUInt32BE(0);

    return length > 0 && length <= 64 && blob.length >= 4 + length
        ? blob.subarray(4, 4 + length).toString('latin1')
        : undefined;
}

/** A key from a known_hosts-style line's two fields; undefined when it is not a key of a kind this app trusts. */
export function parseHostKey(keyType: string | undefined, base64: string | undefined): HostKey | undefined {
    if (!keyType || !base64 || !KEY_TYPES.test(keyType) || !BASE64.test(base64)) return undefined;

    const blob = Buffer.from(base64, 'base64');

    // The key says what it is itself: a line that names another type than its key is not trusted.
    if (blob.length === 0 || blob.length > MAX_KEY_BYTES || blobKeyType(blob) !== keyType) return undefined;

    return { keyType, key: base64, fingerprint: fingerprintOf(blob) };
}

/** The keys in `ssh-keyscan` output (`host type base64` per line, `#` comments), without duplicates. */
export function parseKeyscan(output: string): HostKey[] {
    const keys = new Map<string, HostKey>();

    for (const line of output.split(/\r?\n/)) {
        if (line.startsWith('#')) continue;

        const [, keyType, base64] = line.trim().split(/\s+/);
        const key = parseHostKey(keyType, base64);

        if (key) keys.set(`${key.keyType} ${key.key}`, key);
    }

    return [...keys.values()];
}

const KEY_PREFERENCE = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa'];

/** The key to show the person: the strongest one the host offers. */
export function bestKey(keys: readonly HostKey[]): HostKey | undefined {
    return [...keys].sort((a, b) => KEY_PREFERENCE.indexOf(a.keyType) - KEY_PREFERENCE.indexOf(b.keyType))[0];
}

/** The first line of a program's complaint, safe to show: no control characters, no more than 200 characters. */
export function firstLine(text: string): string {
    const line = text.split(/\r?\n/).find(candidate => candidate.trim() !== '') ?? '';

    return (
        line
            // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed
            .replace(/[\u0000-\u001f\u007f]/g, ' ')
            .trim()
            .slice(0, 200)
    );
}

export const SSH_MISSING_MESSAGE = 'SSH is not installed on this computer. Install the OpenSSH client and try again.';

/** What `ssh` reported, as a failure the person can act on. `host-key-unknown` is for the caller to turn into a trust question. */
export interface SshProblem {
    failure: RemoteFailure | 'host-key-unknown' | 'bind';
    message: string;
}

/**
 * Names what went wrong from how the program ended and its stderr. The message says what to do and never carries the
 * command line (which holds paths and a port) or the program's own words beyond one line it did not match.
 */
export function classifySsh(exit: SshExit, host: string, user?: string): SshProblem {
    const text = exit.stderr;
    const who = user ? `${user}@${host}` : host;

    if (exit.error?.code === 'ENOENT') {
        return { failure: 'ssh-missing', message: SSH_MISSING_MESSAGE };
    }

    if (exit.error)
        return { failure: 'unknown', message: `SSH could not be started: ${firstLine(exit.error.message)}` };

    // `ssh` itself ends with 255. Any other code is the remote command's, and what it printed says nothing about ssh: a `cat` that the
    // file's permissions refuse must not read as a refused key.
    if (exit.code !== null && exit.code !== 0 && exit.code !== 255 && !exit.timedOut) {
        return {
            failure: 'no-daemon',
            message: `SSH connected, but Clowdy could not read the server record on ${host}. Check its data folder and service.`,
        };
    }

    if (
        /REMOTE HOST IDENTIFICATION HAS CHANGED|POSSIBLE DNS SPOOFING|Offending .* key in|key (?:for \S+ )?has changed/i.test(
            text
        )
    ) {
        return hostKeyChanged(host);
    }

    if (/No matching host key type found|no hostkey alg/i.test(text)) return hostKeyChanged(host);

    if (/No \S+ host key is known|Host key is not known|host key is not trusted/i.test(text)) {
        return { failure: 'host-key-unknown', message: `The host key of ${host} is not trusted yet` };
    }

    if (/Host key verification failed/i.test(text)) return hostKeyChanged(host);

    if (/Permission denied|Too many authentication failures|No more authentication methods/i.test(text)) {
        return {
            failure: 'auth',
            message: `Could not authenticate ${who} over SSH. Check the username and authorized keys, or load a passphrase-protected key into your SSH agent.`,
        };
    }

    if (
        /Address already in use|cannot listen to port|Could not request local forwarding|remote port forwarding failed|bind \[/i.test(
            text
        )
    ) {
        return { failure: 'bind', message: 'The local port for the tunnel is taken' };
    }

    if (
        /Could not resolve hostname|Name or service not known|nodename nor servname|Temporary failure in name resolution/i.test(
            text
        )
    ) {
        return {
            failure: 'unreachable',
            message: `Could not find a host named ${host}. Check the address and your network connection.`,
        };
    }

    if (/Connection refused/i.test(text)) {
        return {
            failure: 'unreachable',
            message: `${host} refused the connection. Check that SSH runs there and that the port is right.`,
        };
    }

    if (
        exit.timedOut ||
        /timed out|No route to host|Network is unreachable|Host is down|Connection closed by|Connection reset by|kex_exchange_identification|ssh_dispatch_run_fatal|banner exchange/i.test(
            text
        )
    ) {
        return {
            failure: 'unreachable',
            message: `${host} did not answer in time. Check that it is on and that this network can reach it.`,
        };
    }

    if (
        /Bad configuration option|Bad owner or permissions|Unsupported option|Unknown option|invalid format|Load key/i.test(
            text
        )
    ) {
        return { failure: 'unknown', message: `SSH did not accept its settings: ${firstLine(text)}` };
    }

    const line = firstLine(text);

    // ssh gave up without a word: a host whose sshd is down behind a port that still accepts a connection, or a connection cut at once.
    if (exit.code === 255 && line === '') {
        return {
            failure: 'unreachable',
            message: `${host} closed the connection before SSH could start. Check that SSH runs there and that this network can reach it.`,
        };
    }

    return { failure: 'unknown', message: line ? `SSH failed: ${line}` : 'SSH ended without saying why' };
}

export function hostKeyChanged(host: string): SshProblem {
    return {
        failure: 'host-key-changed',
        message: `The host key of ${host} is not the one you trusted. Clowdy will not connect: the server may have been reinstalled, or someone may be intercepting the connection. Remove the environment and add it again only if you expected the change.`,
    };
}
