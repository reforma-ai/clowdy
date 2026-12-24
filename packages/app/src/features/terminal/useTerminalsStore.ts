import { useEffect } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { TerminalsStore } from './TerminalsStore';

import type { FolderId, ProjectId, WorkspaceId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

const stores = new WeakMap<Transport, TerminalsStore>();

/** The terminals of a transport: made on first use, and kept for as long as the app runs, so a shell shown once is still there, scrollback and all, when the tab comes back. */
export function terminalsStoreOf(transport: Transport): TerminalsStore {
    let store = stores.get(transport);

    if (!store) {
        store = new TerminalsStore(transport);
        stores.set(transport, store);
    }

    return store;
}

/** The terminals of the active transport. */
export function useTerminalsStore(): TerminalsStore {
    return terminalsStoreOf(usePlaceTransport());
}

/** Number of terminals running foreground commands in `place`, observing `projectId` while `enabled`. */
export function useBusyTerminalCount(
    transport: Transport | undefined,
    projectId: ProjectId | undefined,
    folderId: FolderId | undefined,
    workspaceId?: WorkspaceId,
    enabled = true
): number {
    const fallback = usePlaceTransport();
    const store = terminalsStoreOf(transport ?? fallback);

    useEffect(() => {
        if (!enabled || !projectId) return undefined;

        return store.observeProject(projectId);
    }, [store, projectId, enabled]);

    if (!enabled || !projectId || !folderId) return 0;

    return store.busyCountOf(projectId, folderId, workspaceId);
}
