/**
 * The contract between the main process, the preload bridge and the renderer for remote environments: a Clowdy daemon that
 * runs on a Linux host the person controls, reached through an SSH local forward (https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-280-remote-linux/plan.md).
 * Types only, plus the pure checks both sides share.
 */

import type { ServerAutoUpdateSettings, ServerUpdateOperation, ServerUpdateStatus } from '@clowdy/protocol';

/** A remote host the app can connect to. Stored by the main process; the renderer never sees a secret (there is none: the key stays with SSH). */
export interface RemoteEnvironment {
    /** `env_` and a random suffix, set when the environment is saved. */
    id: string;
    /** Retired saved-record marker only; never connect or convert these records to SSH */
    transport?: 'direct';
    /** Destination address captured when a direct server is saved. */
    pinnedAddress?: string;
    /** Direct credential must carry a matching destination binding. */
    secretBound?: boolean;
    /** What the person calls it: `Build server`. */
    name: string;
    /** A host name, an address, or an alias of the person's `~/.ssh/config`. */
    host: string;
    user?: string;
    /** SSH port; 22 when absent. */
    port?: number;
    /** A private key file passed as `ssh -i`; absent means what SSH finds on its own (the agent, `~/.ssh/config`, default keys). */
    identityFile?: string;
    /** The daemon's data folder on the host, when it is not the default `~/.local/share/clowdy/daemon`. */
    dataDir?: string;
    /** Whether to reconnect automatically when the app starts (defaults to true; set false by explicit Disconnect). */
    autoConnect?: boolean;
    /** Recorded remote backend machine IDs for this SSH host (`backendId -> machineId`). */
    remoteMachineIds?: Record<string, string>;
    /** Last detected Linux distribution ID reported by the remote daemon (e.g. `ubuntu`, `debian`, `linux`). */
    distro?: string;
}

/** What the person fills in. */
export type RemoteEnvironmentInput = Omit<RemoteEnvironment, 'id'> & { id?: string };

/** Why a connection is not up. The message beside it says what the person can do. */
export type RemoteFailure =
    | 'ssh-missing' // no `ssh` program on this machine
    | 'unreachable' // no route, refused, DNS, timeout before the handshake
    | 'host-key-changed' // the host's key differs from the one the person trusted: never accepted automatically
    | 'auth' // SSH refused the key (BatchMode: no password prompts)
    | 'no-daemon' // SSH works, but no Clowdy daemon is running there (`daemon.json` missing, or its process does not answer)
    | 'protocol-mismatch' // the daemon speaks another protocol than this app
    | 'unknown';

export type RemoteStatus =
    /** Not the environment this app uses. */
    | { state: 'idle' }
    /** First contact: the host's key is not trusted yet. The connection waits for `trust` with this exact fingerprint. */
    | { state: 'needs-trust'; keyType: string; fingerprint: string }
    | { state: 'connecting' }
    | { state: 'connected'; serverVersion: string; protocol: number; distro?: string }
    /** The tunnel or the daemon went away; the main process is trying again. */
    | { state: 'reconnecting'; since: number; reason: string }
    | { state: 'failed'; failure: RemoteFailure; message: string };

/** Everything the remote SSH machines panel shows. */
export interface RemoteState {
    environments: RemoteEnvironment[];
    /** Per-environment status (`idle` omitted). */
    statuses: Record<string, RemoteStatus>;
    /** The environment whose installation is still running. */
    installingId?: string;
    updatingId?: string;
    uninstallingId?: string;
    updateResult?: { id: string; message: string; failed: boolean };
    /** Recent installation requests, including requests waiting for the service queue. */
    installations?: Record<string, 'pending' | 'failed' | 'succeeded'>;
}

/** Live direct SSH daemon binding returned by `RemoteBridge.ensureDaemon`. */
export interface RemoteDaemonBinding {
    daemonId: string;
    environmentId: string;
    url: string;
    token: string;
    status: 'connecting' | 'connected' | 'offline' | 'failed';
    error?: string;
}

/** `window.desktop.remote`. Manages saved SSH machines and their tunnels. */
export interface RemoteBridge {
    state: () => Promise<RemoteState>;
    /** Adds an environment, or replaces the one with the same `id`. Rejects an invalid host, user, port or path. */
    save: (input: RemoteEnvironmentInput) => Promise<RemoteEnvironment>;
    /** Removes it, and its trusted host key; disconnects first when connected. */
    remove: (id: string) => Promise<void>;
    /** Connects the SSH machine. Resolves when the status is settled: connected, `needs-trust` or `failed`. */
    connect: (id: string) => Promise<void>;
    /** Ensures a saved SSH machine is connected and returns its live loopback daemon binding. */
    ensureDaemon?: (id: string) => Promise<RemoteDaemonBinding>;
    /** Disconnects an active SSH machine tunnel. */
    disconnect: (id: string) => Promise<void>;
    /** Trusts the host key of the environment whose status is `needs-trust`, when `fingerprint` is the one shown; then connects. */
    trust: (id: string, fingerprint: string) => Promise<void>;
    /** Install only on a trusted, saved environment after checking for an existing server. */
    install: (id: string, operationId?: string) => Promise<void>;
    checkInstall: (id: string) => Promise<void>;
    checkServerUpdate?: (id: string, statusOnly?: boolean) => Promise<ServerUpdateStatus>;
    applyServerUpdate?: (id: string, version: number) => Promise<ServerUpdateOperation>;
    checkUpdate: (id: string) => Promise<{ version: number; available: boolean }>;
    serverAutoUpdate: (id: string, enabled?: boolean) => Promise<ServerAutoUpdateSettings | null>;
    update: (id: string, operationId?: string) => Promise<void>;
    uninstall: (id: string, purge?: boolean) => Promise<void>;
    /** The state changed. Returns a function that stops listening. */
    onChange: (listener: (state: RemoteState) => void) => () => void;
}

export const REMOTE_CHANNELS = {
    state: 'desktop:remote-state',
    save: 'desktop:remote-save',
    remove: 'desktop:remote-remove',
    connect: 'desktop:remote-connect',
    ensureDaemon: 'desktop:remote-ensure-daemon',
    disconnect: 'desktop:remote-disconnect',
    trust: 'desktop:remote-trust',
    install: 'desktop:remote-install',
    checkInstall: 'desktop:remote-check-install',
    checkUpdate: 'desktop:remote-check-update',
    checkServerUpdate: 'desktop:remote-check-server-update',
    applyServerUpdate: 'desktop:remote-apply-server-update',
    serverAutoUpdate: 'desktop:remote-server-auto-update',
    update: 'desktop:remote-update',
    uninstall: 'desktop:remote-uninstall',
    /** Main to renderer: the `RemoteState` changed. */
    changed: 'desktop:remote-changed',
} as const;

/**
 * A host name, an IPv4 or IPv6 address, or an ssh alias: no spaces, no option-looking leading dash, nothing a shell or `ssh`
 * would read as a flag. An IPv6 address that starts with `::` (`::1`) is the one thing that may start with a colon.
 */
export function isValidRemoteHost(host: string): boolean {
    return /^(?:[A-Za-z0-9_][A-Za-z0-9_.:-]{0,252}|::[0-9A-Fa-f:.]{0,45})$/.test(host);
}

/** A login name as Linux allows it, and as `ssh user@host` takes it. */
export function isValidRemoteUser(user: string): boolean {
    return /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/.test(user);
}

export function isValidRemotePort(port: number): boolean {
    return Number.isInteger(port) && port >= 1 && port <= 65535;
}
