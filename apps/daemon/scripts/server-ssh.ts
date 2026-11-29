/**
 * `./clowdy server install <user@host>`: builds the server package for the host's architecture, copies it over SSH, and runs its installer.
 * Every command is an argument array for `ssh` and `scp`, never a shell string on this machine, and the few words that reach the remote
 * shell are fixed or already checked (`isValidVersion`, `ServerTarget`). `BatchMode=yes`: key or agent authentication only, no prompts.
 */
import path from 'node:path';

import { buildServerPackage } from './server-bundle';
import { isValidVersion, packageName, type ServerTarget, tarballName, targetForMachine } from './server-target';

export interface RemoteHost {
    /** Absent when the name is an alias of the person's `~/.ssh/config`, which says the user. */
    user?: string;
    host: string;
    port?: number;
    /** A private key file, used alone (`IdentitiesOnly`). */
    identity?: string;
    /** Extra `Key=value` options for `ssh -o`, such as a `UserKnownHostsFile` of a test host. */
    options: string[];
}

const USER = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/;
// A host name, an IPv4 or an IPv6 address (colons), or an alias: never a leading dash, which ssh would read as an option.
const HOST = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;
// What a test host or a jump host needs, nothing a shell or ssh could read as more than one word.
const OPTION = /^[A-Za-z][A-Za-z0-9]*=[A-Za-z0-9._:/@%+,~-]+$/;

/** `user@host` or `host`, checked. IPv6 may come in brackets. */
export function parseDestination(text: string): { user?: string; host: string } {
    const at = text.lastIndexOf('@');
    const user = at === -1 ? undefined : text.slice(0, at);
    const bare = at === -1 ? text : text.slice(at + 1);
    const host = bare.startsWith('[') && bare.endsWith(']') ? bare.slice(1, -1) : bare;

    if (user !== undefined && !USER.test(user)) throw new Error(`"${user}" is not a user name`);

    if (!HOST.test(host)) throw new Error(`"${bare}" is not a host name or address`);

    return { user, host };
}

export function parsePort(text: string): number {
    const port = Number(text);

    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`"${text}" is not a port`);

    return port;
}

export function parseOption(text: string): string {
    if (!OPTION.test(text)) throw new Error(`"${text}" is not an ssh option of the form Key=value`);

    return text;
}

/** The identity must be a path that cannot be read as an option. */
export function parseIdentity(text: string): string {
    if (text === '' || text.startsWith('-') || /[\0\r\n]/.test(text)) throw new Error(`"${text}" is not a key file`);

    return path.resolve(text);
}

const BASE_OPTIONS = [
    'BatchMode=yes',
    'ConnectTimeout=15',
    'ServerAliveInterval=15',
    'ServerAliveCountMax=3',
    'ForwardAgent=no',
    'ForwardX11=no',
    'ClearAllForwardings=yes',
];

function destination({ user, host }: RemoteHost): string {
    return `${user === undefined ? '' : `${user}@`}${host}`;
}

function connectionOptions(remote: RemoteHost, portFlag: '-p' | '-P'): string[] {
    const args: string[] = [];

    for (const option of [...BASE_OPTIONS, ...remote.options]) args.push('-o', option);

    if (remote.port !== undefined) args.push(portFlag, String(remote.port));

    if (remote.identity !== undefined) args.push('-i', remote.identity, '-o', 'IdentitiesOnly=yes');

    return args;
}

/** `ssh` arguments that run `command` (one string, which the remote shell reads) on the host, without a terminal. */
export function sshArgs(remote: RemoteHost, command: string): string[] {
    return ['-T', ...connectionOptions(remote, '-p'), '--', destination(remote), command];
}

/** `scp` arguments that copy `files` into `remoteDir` on the host. */
export function scpArgs(remote: RemoteHost, files: readonly string[], remoteDir: string): string[] {
    const host = remote.host.includes(':') ? `[${remote.host}]` : remote.host;
    const target = `${remote.user === undefined ? '' : `${remote.user}@`}${host}:${remoteDir}/`;

    return ['-q', ...connectionOptions(remote, '-P'), '--', ...files, target];
}

const UPLOAD_DIR = '.cache/clowdy-server-upload';

/** `uname -sm` of the host: `Linux aarch64`. */
export const PROBE_COMMAND = 'uname -sm';

export const PREPARE_COMMAND = `sh -c 'umask 077; mkdir -p "$HOME/${UPLOAD_DIR}"'`;

/**
 * Unpacks the uploaded package on the host and runs its installer, then removes what was uploaded, whatever the installer said.
 * Wrapped in `sh -c` so that the person's login shell (fish, say) only has to start `sh`.
 */
export function installCommand(version: string, target: ServerTarget, force: boolean): string {
    if (!isValidVersion(version)) throw new Error(`"${version}" is not a version`);

    const name = tarballName(version, target);
    const folder = packageName(version, target);
    const script = [
        `d="$HOME/${UPLOAD_DIR}"`,
        'cd "$d"',
        `sha256sum -c ${name}.sha256 >/dev/null`,
        `tar -xzf ${name}`,
        `"$d/${folder}/install.sh"${force ? ' --force' : ''}`,
    ].join(' && ');

    return `sh -c '${script}; rc=$?; cd "$HOME"; rm -rf "$d"; exit $rc'`;
}

export interface InstallOptions {
    remote: RemoteHost;
    version: string;
    /** An existing package to copy (with its `.sha256` beside it) instead of building one for the host. */
    tarball?: string;
    force: boolean;
    /** Where a package that is built is written. */
    outdir: string;
}

/** Runs `program args`, passing its output through; the exit code. */
async function run(program: string, args: string[]): Promise<number> {
    const child = Bun.spawn([program, ...args], { stdio: ['inherit', 'inherit', 'inherit'] });

    return child.exited;
}

/**
 * Why `ssh` could not log in, in words that say what to do. An unknown host key is the common first-contact failure: ssh cannot ask in batch mode, so it
 * stops, and the person is told how to trust the host first (trust on first use). A key that changed is not offered that way out, since it is the one
 * case where trusting would be wrong.
 */
export function loginFailure(remote: RemoteHost, stderr: string, code: number): string {
    const where = destination(remote);
    const reason = `Could not log in to ${where}: ${stderr.trim() || `ssh exited with ${code}`}`;
    const port = remote.port === undefined ? '' : `-p ${remote.port} `;

    if (/REMOTE HOST IDENTIFICATION HAS CHANGED|host key for .* has changed/i.test(stderr)) {
        return `${reason}\nThe host key of ${remote.host} is not the one in your known_hosts. That can be a reinstalled host or someone in between: check it with whoever runs the host before you remove the old entry (ssh-keygen -R ${remote.host}).`;
    }

    if (/host key verification failed/i.test(stderr)) {
        return `${reason}\nThe host key of ${remote.host} is not in your known_hosts yet, and ssh cannot ask in batch mode. Trust it first, on first use: run \`ssh ${port}${where}\` once and check the fingerprint it shows against the host's own, or pass \`--ssh-option StrictHostKeyChecking=accept-new\`, which records the key at this first connection without asking (the same trust on first use, with no check by you).`;
    }

    return `${reason}\nThe host must accept your key without a prompt (ssh BatchMode): load it in your ssh agent or pass --identity <key-file>.`;
}

/** The first line `ssh` prints for a command, or why it failed. */
async function probe(remote: RemoteHost): Promise<string> {
    const child = Bun.spawn(['ssh', ...sshArgs(remote, PROBE_COMMAND)], {
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);

    if (code !== 0) throw new Error(loginFailure(remote, err, code));

    return out.trim();
}

/** Builds (or takes) the package for the host and installs it there; the exit code of the host's installer. */
export async function installOnHost(options: InstallOptions): Promise<number> {
    const { remote, version, force } = options;
    const [system, machine] = (await probe(remote)).split(/\s+/);

    if (system !== 'Linux') throw new Error(`${destination(remote)} runs ${system}: the server package is for Linux`);

    const target = targetForMachine(machine ?? '');

    console.log(`Host ${destination(remote)} is ${target}`);

    let tarball = options.tarball;

    if (tarball === undefined) {
        console.log(`Building the server package ${version} for ${target}`);
        tarball = (await buildServerPackage(options.outdir, version, target)).tarball;
    }

    const checksum = `${tarball}.sha256`;

    if (path.basename(tarball) !== tarballName(version, target)) {
        throw new Error(`${tarball} is not ${tarballName(version, target)}: pass the package of this version and host`);
    }

    if (!(await Bun.file(checksum).exists()))
        throw new Error(`No ${checksum}: the package is copied with its checksum`);

    if ((await run('ssh', sshArgs(remote, PREPARE_COMMAND))) !== 0) {
        throw new Error(`Could not prepare the upload folder on ${destination(remote)}`);
    }

    console.log(`Copying ${path.basename(tarball)}`);

    if ((await run('scp', scpArgs(remote, [tarball, checksum], UPLOAD_DIR))) !== 0) {
        throw new Error(`Could not copy the package to ${destination(remote)}`);
    }

    return run('ssh', sshArgs(remote, installCommand(version, target, force)));
}
