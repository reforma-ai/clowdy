import type { RemoteEnvironment, RemoteFailure, RemoteStatus } from '../../../shared/remote';
import type { StatusTone } from '../../shared';

/** What this computer is called next to a remote environment: the Mac the app runs on, or the computer on other systems. */
export function thisComputerName(platform: string | undefined = globalThis.window?.desktop?.platform): string {
    return platform === 'win32' || platform === 'linux' ? 'This computer' : 'This Mac';
}

/** The name in the middle of a sentence: `this Mac`, `this computer`. */
export function thisComputerInSentence(platform?: string): string {
    return thisComputerName(platform).replace(/^This/, 'this');
}

/** Why an action that acts on this computer's disk or programs is off while the window works on a remote environment. */
export function localOnlyHint(): string {
    return `Available on ${thisComputerInSentence()} only`;
}

/** `user@host:port` as the person would type it to `ssh`, with the port always said and an IPv6 address in brackets. */
export function addressOf({ host, user, port }: Pick<RemoteEnvironment, 'host' | 'user' | 'port'>): string {
    const name = host.includes(':') ? `[${host}]` : host;

    return `${user ? `${user}@` : ''}${name}:${port ?? 22}`;
}

/** The `user@host` an `ssh` or `./clowdy server install` command takes, with the port left out. */
export function loginOf({ host, user }: Pick<RemoteEnvironment, 'host' | 'user'>): string {
    return `${user ? `${user}@` : ''}${host}`;
}

/** What a shell takes as one word as it is: anything else is put in single quotes. */
const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,./~-]+$/;

function shellWord(text: string): string {
    return SHELL_SAFE.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
}

/** The `./clowdy server install` command for an environment: its login, and its port and identity file when it has them, so it reaches the host the way the app does. */
export function installCommandOf({
    host,
    user,
    port,
    identityFile,
}: Pick<RemoteEnvironment, 'host' | 'user' | 'port' | 'identityFile'>): string {
    const options = [
        port !== undefined && port !== 22 ? `--port ${port}` : '',
        identityFile ? `--identity ${shellWord(identityFile)}` : '',
    ].filter(Boolean);

    return ['./clowdy server install', loginOf({ host, user }), ...options].join(' ');
}

/**
 * What the person runs on the server to see that it runs. The full path, since the install puts the script in `~/.local/bin`, which a shell that was open before may not have on its
 * `PATH` yet (a new login has it).
 */
export const STATUS_COMMAND = '~/.local/bin/clowdy-server status';

/**
 * The environment the setup steps are written for: the one whose server is missing or of another version, else the first that is not connected, so the install command has its login,
 * port and key. Nothing when every environment is connected, or there is none.
 */
export function setupTargetOf(
    environments: readonly RemoteEnvironment[],
    statusOf: (id: string) => RemoteStatus
): RemoteEnvironment | undefined {
    const needsServer = (status: RemoteStatus) =>
        status.state === 'failed' && (status.failure === 'no-daemon' || status.failure === 'protocol-mismatch');

    return (
        environments.find(environment => needsServer(statusOf(environment.id))) ??
        environments.find(environment => statusOf(environment.id).state !== 'connected')
    );
}

export interface StatusView {
    /** The badge: what state the connection is in, in a word or two. */
    label: string;
    tone: StatusTone;
}

const FAILURE_LABELS: Record<RemoteFailure, string> = {
    'ssh-missing': 'SSH missing',
    unreachable: 'Unreachable',
    'host-key-changed': 'Host key changed',
    auth: 'Key refused',
    'no-daemon': 'No server running',
    'protocol-mismatch': 'Version mismatch',
    unknown: 'Failed',
};

/** The badge of a status. */
export function statusView(status: RemoteStatus): StatusView {
    switch (status.state) {
        case 'idle':
            return { label: 'Not connected', tone: 'neutral' };
        case 'needs-trust':
            return { label: 'Needs trust', tone: 'warning' };
        case 'connecting':
            return { label: 'Connecting', tone: 'accent' };
        case 'connected':
            return { label: 'Connected', tone: 'success' };
        case 'reconnecting':
            return { label: 'Reconnecting', tone: 'warning' };
        case 'failed':
            return { label: FAILURE_LABELS[status.failure], tone: 'danger' };
    }
}

export interface Advice {
    title: string;
    /** What happened and the next step, in plain words. */
    body: string;
    /** A command to run, which the page shows in a field that copies. */
    command?: string;
}

/** What a failed connection means for the person and what to do next. The main process's own message is shown beside it. */
export function failureAdvice(failure: RemoteFailure, environment: RemoteEnvironment): Advice {
    switch (failure) {
        case 'ssh-missing':
            return {
                title: "SSH isn't installed on this computer",
                body: 'Clowdy reaches your server through the ssh program. Install an OpenSSH client, then connect again.',
            };
        case 'unreachable':
            return {
                title: `Can't reach ${environment.host}`,
                body: 'Check the host name and the port, that the server is on, and that your network lets the connection through. Then connect again.',
            };
        case 'host-key-changed':
            return {
                title: "The server's identity changed",
                body: `${environment.host} presented a different key than the one you trusted, so Clowdy refuses to connect. The server may have been reinstalled, or someone may be intercepting the connection. Check the new key with whoever runs the server. To trust it, remove this environment and add it again.`,
            };
        case 'auth':
            return {
                title: 'The server refused your key',
                body: "Check that the key in ~/.ssh is listed in the server's authorized_keys, or choose the key file in this environment's settings. Clowdy doesn't ask for passwords.",
            };
        case 'no-daemon':
            return {
                title: 'No Clowdy server is running there',
                body: "SSH works, but the server didn't answer. Run this on the server to see why. If it isn't installed yet, see How to set up a server below.",
                command: STATUS_COMMAND,
            };
        case 'protocol-mismatch':
            return {
                title: 'The server and the app are different versions',
                body: 'Update whichever is older, so both run the same version. To update the server, install it again from a Clowdy checkout. To update this app, see Settings > About.',
                command: installCommandOf(environment),
            };
        case 'unknown':
            return {
                title: 'Something went wrong',
                body: 'Connect again. If it keeps failing, check the details below.',
            };
    }
}

export interface UnreachableText {
    /** The heading: what the window is waiting for, or what failed. */
    title: string;
    /** What it means and what to do, when there is more to say than the heading. */
    body?: string;
    /** A command to run, in a field that copies. */
    command?: string;
    /** The main process's own words for a failure. */
    detail?: string;
    /** The way forward: connecting waits, trusting happens on the Environments page, and a failure may be tried again (a changed host key never is). */
    action: 'wait' | 'trust' | 'retry' | 'none';
}

/**
 * What the page that has no daemon says while the window's remote environment is not connected: the daemon of this computer is never given to such a window, so the page is told
 * where the connection stands. Nothing for a connection that is up or being brought back, whose server simply did not answer.
 */
export function unreachableTextOf(environment: RemoteEnvironment, status: RemoteStatus): UnreachableText | undefined {
    switch (status.state) {
        case 'connecting':
            return { title: `Connecting to ${environment.name}`, action: 'wait' };
        case 'needs-trust':
            return {
                title: `Trust the host key of ${environment.name} to connect`,
                body: 'The first connection to a server waits for you to compare its fingerprint with the one the server shows. Open the environments to do it.',
                action: 'trust',
            };
        case 'failed': {
            const advice = failureAdvice(status.failure, environment);

            return {
                title: advice.title,
                body: advice.body,
                command: advice.command,
                detail: status.message || undefined,
                action: status.failure === 'host-key-changed' ? 'none' : 'retry',
            };
        }
        default:
            return undefined;
    }
}

/** The file of the server's public host key for a key type SSH reports, which the person compares the fingerprint with (`ssh-keygen -lf <file>` on the server). */
export function hostKeyFile(keyType: string): string {
    const kind = /^ssh-ed25519\b/.test(keyType)
        ? 'ed25519'
        : /^ssh-rsa\b/.test(keyType)
          ? 'rsa'
          : /^ecdsa-/.test(keyType)
            ? 'ecdsa'
            : 'ed25519';

    return `/etc/ssh/ssh_host_${kind}_key.pub`;
}

/** The command the server's owner runs to see the fingerprint of the host key the app was shown. */
export function fingerprintCommand(keyType: string): string {
    return `ssh-keygen -lf ${hostKeyFile(keyType)}`;
}
