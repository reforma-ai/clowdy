import type { Transport } from '../../daemon/transport';

export interface RemoteMode {
    /** The bound daemon runs on another machine: its paths and host programs are not this computer's. */
    remote: boolean;
}

/** Whether a transport points to another machine rather than this computer's local daemon. */
export function isRemoteDaemon(transport?: Pick<Transport, 'isLocal' | 'capabilities'>): boolean {
    if (transport?.capabilities) return !transport.capabilities.localFilesystem;
    return transport?.isLocal === false;
}

/** Where the given transport runs based on its locality. */
export function remoteMode(transport?: Pick<Transport, 'isLocal' | 'capabilities'>): RemoteMode {
    return { remote: isRemoteDaemon(transport) };
}

/**
 * Whether the active place's daemon is remote. Guards local-only actions (folder dialogs, Open with, file clipboard):
 * paths on a remote machine cannot be opened or browsed on this computer.
 */
export function useRemoteMode(transport?: Pick<Transport, 'isLocal' | 'capabilities'>): RemoteMode {
    return remoteMode(transport);
}

/**
 * The system's folder dialog when the daemon runs on this computer, or undefined when the daemon runs remotely
 * or in a plain browser where local paths have no meaning on the host.
 */
export function nativeFolderDialog(
    transport?: Pick<Transport, 'isLocal' | 'capabilities'>
): (() => Promise<string[]>) | undefined {
    return isRemoteDaemon(transport) ? undefined : window.desktop?.chooseDirectories;
}
