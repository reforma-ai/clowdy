import type { DaemonAddress } from './connection';

/**
 * Which daemon a window talks to: the tunnel's, this machine's own, or none. A window never talks to this machine's daemon while a
 * remote environment is active, so an environment that has no address yet (its first connection is being made, it failed, or its
 * host key waits for the person) gives the window nothing, and the window says so instead of showing the wrong machine's data.
 */
export type DaemonSource = 'tunnel' | 'enrolled' | 'local' | 'none';

export function daemonSource(activeId: string | null, address: DaemonAddress | undefined): DaemonSource {
    if (activeId === null) return 'local';

    return address ? 'tunnel' : 'none';
}

/** What a window was given: the source, and the tunnel's address when it is the tunnel. */
export interface WindowDaemon {
    source: DaemonSource;
    selectionKey?: string;
    address?: DaemonAddress;
}

/** Whether windows that were given `before` must load again to be given `after`. */
export function windowsMustReload(before: WindowDaemon, after: WindowDaemon): boolean {
    if (before.selectionKey !== after.selectionKey) return true;
    if (before.source !== after.source) return true;

    return (
        (before.source === 'tunnel' || before.source === 'enrolled') &&
        (before.address?.url !== after.address?.url || before.address?.token !== after.address?.token)
    );
}
