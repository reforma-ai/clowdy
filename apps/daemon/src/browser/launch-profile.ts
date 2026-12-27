import { constants } from 'node:fs';
import { access, chmod, chown, lstat, mkdir, mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { unavailable } from '../errors';
import { runProgram } from '../process/run';

const USER = 'clowdy-browser';
const COMMENT = 'Clowdy browser';
const HOME = '/nonexistent';
const SHELL = '/usr/sbin/nologin';
const SETPRIV = '/usr/bin/setpriv';
// setpriv also accepts account names, even for strings of digits when resolved through NSS.
const VERIFY_IDENTITY = `
    uid=$1 gid=$2
    shift 2
    [ "$(/usr/bin/id -u)" = "$uid" ] && [ "$(/usr/bin/id -g)" = "$gid" ] || exit 126
    exec "$@"
`;
const ENV = { LANG: 'C.UTF-8', PATH: '/usr/sbin:/usr/bin:/sbin:/bin' };
const UTILITY_OPTIONS = { cwd: '/', env: ENV, timeoutMs: 10_000, maxChars: 0 };

interface BrowserIdentity {
    uid: number;
    gid: number;
}

interface BrowserLaunch {
    program: string;
    prefix: string[];
    profile: string;
    dispose(): Promise<void>;
}

let preparingIdentity: Promise<BrowserIdentity> | undefined;

function isUnprivilegedId(id: number): boolean {
    return Number.isInteger(id) && id > 0 && id < 0xffffffff;
}

/** Adopt only the dedicated local account and group. Never reuse an interactive account or a shared identity. */
async function readBrowserIdentity(): Promise<BrowserIdentity | undefined> {
    const [passwd, group] = await Promise.all([readFile('/etc/passwd', 'utf8'), readFile('/etc/group', 'utf8')]);
    const users = passwd.split('\n').map(line => line.split(':'));
    const groups = group.split('\n').map(line => line.split(':'));
    const account = users.find(entry => entry[0] === USER);
    if (!account) return undefined;
    const [, , userId, groupId, comment, home, shell] = account;
    const uid = Number(userId);
    const gid = Number(groupId);
    const privateGroup = groups.find(entry => entry[0] === USER);
    if (
        !isUnprivilegedId(uid) ||
        !isUnprivilegedId(gid) ||
        comment !== COMMENT ||
        home !== HOME ||
        shell !== SHELL ||
        !privateGroup ||
        Number(privateGroup[2]) !== gid ||
        privateGroup[3] !== '' ||
        users.some(
            entry => entry !== account && (entry[0] === USER || Number(entry[2]) === uid || Number(entry[3]) === gid)
        ) ||
        groups.some(entry => entry !== privateGroup && (entry[0] === USER || Number(entry[2]) === gid))
    ) {
        throw unavailable('The reserved clowdy-browser system user or group is already in use');
    }
    return { uid, gid };
}

async function provisionBrowserIdentity(): Promise<BrowserIdentity> {
    await access(SETPRIV, constants.X_OK).catch(() => {
        throw unavailable('Install the setpriv utility on this device to launch Chromium from a root daemon');
    });
    const current = await readBrowserIdentity();
    if (current) return current;
    await runProgram(
        '/usr/sbin/useradd',
        [
            '--system',
            '--user-group',
            '--no-create-home',
            '--home-dir',
            HOME,
            '--shell',
            SHELL,
            '--comment',
            COMMENT,
            '--password',
            '!',
            USER,
        ],
        { ...UTILITY_OPTIONS, stopSignal: 'SIGTERM', untilGone: true }
    );
    // A second daemon could have created the account while useradd was acquiring its lock.
    const created = await readBrowserIdentity();
    if (!created) throw unavailable('Couldn’t create the clowdy-browser system user on this device');
    return created;
}

function browserIdentity(): Promise<BrowserIdentity> {
    // Concurrent tabs share account creation. Recheck the account on later launches rather than caching a UID.
    return (preparingIdentity ??= provisionBrowserIdentity().finally(() => (preparingIdentity = undefined)));
}

function privilegeArgs({ uid, gid }: BrowserIdentity): string[] {
    return [
        `--reuid=${uid}`,
        `--regid=${gid}`,
        '--clear-groups',
        '--bounding-set=-all',
        '--inh-caps=-all',
        '--ambient-caps=-all',
        '--no-new-privs',
        '--',
        '/bin/sh',
        '-c',
        VERIFY_IDENTITY,
        USER,
        String(uid),
        String(gid),
    ];
}

async function systemBrowserLaunch(executable: string, signal: AbortSignal): Promise<BrowserLaunch> {
    // The daemon’s TMPDIR may be private. A shared /tmp must protect the root-owned profile parent from replacement.
    const temporary = await lstat('/tmp').catch(() => undefined);
    if (!temporary?.isDirectory() || temporary.uid !== 0 || (temporary.mode & 0o022 && !(temporary.mode & 0o1000))) {
        throw unavailable('Chromium needs a protected system temporary directory on this device');
    }
    const identity = await browserIdentity();
    signal.throwIfAborted();
    const args = privilegeArgs(identity);
    const container = await mkdtemp('/tmp/clowdy-browser-');
    const profile = join(container, 'profile');
    try {
        await mkdir(profile, { mode: 0o700 });
        await chown(profile, identity.uid, identity.gid);
        await chown(container, 0, identity.gid);
        // Chromium can enter the root-owned parent without being able to replace its profile entry.
        await chmod(container, 0o710);
    } catch (error) {
        // The parent was never opened to the browser user.
        await rm(container, { recursive: true, force: true });
        throw error;
    }

    let cleanup: Promise<void> | undefined;
    return {
        program: SETPRIV,
        prefix: [...args, executable],
        profile,
        dispose() {
            return (cleanup ??= (async () => {
                try {
                    // Let the browser identity remove the profile. Root never traverses files the browser wrote.
                    await chmod(container, 0o730);
                    const removed = await runProgram(
                        SETPRIV,
                        [...args, '/bin/rm', '-rf', '--', profile],
                        UTILITY_OPTIONS
                    );
                    if (removed.code !== 0) throw new Error('The browser profile could not be removed');
                    await rmdir(container);
                } catch {
                    await chmod(container, 0o700).catch(() => undefined);
                    console.warn('[clowdy] Could not remove a temporary browser profile');
                }
            })());
        },
    };
}

export async function prepareBrowserLaunch(
    executable: string,
    useSystemUser: boolean,
    signal: AbortSignal
): Promise<BrowserLaunch> {
    if (useSystemUser && process.geteuid?.() === 0) return systemBrowserLaunch(executable, signal);
    const profile = await mkdtemp(join(tmpdir(), 'clowdy-browser-'));
    return {
        program: executable,
        prefix: [],
        profile,
        dispose: () => rm(profile, { recursive: true, force: true }),
    };
}
