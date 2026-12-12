import { remoteEnvironments } from './remoteStore';

import type { Transport } from '../../daemon/transport';

export interface RemoteMode {
    /** The active daemon works on another machine: its paths and host programs are not this computer's. */
    remote: boolean;
    /** The remote environment's name when connected through an SSH environment. */
    environmentName: string | undefined;
}

/** Whether a transport points to another machine rather than this computer's local daemon. */
export function isRemoteDaemon(transport?: Pick<Transport, 'isLocal'>): boolean {
    return transport?.isLocal === false || remoteEnvironments.remote;
}

/** Where the active or given transport runs, combining per-transport locality with any active window SSH mode. */
export function remoteMode(transport?: Pick<Transport, 'isLocal'>): RemoteMode {
    const remote = isRemoteDaemon(transport);
    return { remote, environmentName: transport?.isLocal === false ? undefined : remoteEnvironments.environmentName };
}

/**
 * Whether the active place's daemon is remote. Guards local-only actions (folder dialogs, Open with, file clipboard):
 * paths on a remote machine cannot be opened or browsed on this computer.
 */
export function useRemoteMode(transport?: Pick<Transport, 'isLocal'>): RemoteMode {
    return remoteMode(transport);
}

/**
 * The system's folder dialog when the daemon runs on this computer, or undefined when the daemon runs remotely
 * or in a plain browser where local paths have no meaning on the host.
 */
export function nativeFolderDialog(transport?: Pick<Transport, 'isLocal'>): (() => Promise<string[]>) | undefined {
    return isRemoteDaemon(transport) ? undefined : window.desktop?.chooseDirectories;
}
