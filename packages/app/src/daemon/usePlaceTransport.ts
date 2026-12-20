import { createContext, use } from 'react';

import { useOptionalProjectState, useOptionalRootStore } from '../stores/hooks';

import type { ChatId, ProjectId, RunId, WorkspaceId } from '@clowdy/protocol';
import type { Transport } from './transport';

const PlaceTransportContext = createContext<Transport | null>(null);

/** Binds an explicit daemon transport to a subtree (e.g., a chat card, worktree row, or side-panel place). */
export const PlaceTransportProvider = PlaceTransportContext.Provider;

export interface PlaceTransportTarget {
    projectId?: ProjectId | null;
    chatId?: ChatId | null;
    runId?: RunId | null;
    workspaceId?: WorkspaceId | null;
    daemonId?: string | null;
}

/** Returns the explicit `PlaceTransportProvider` transport when inside a bound chat/draft/panel place, or `null` outside one. */
export function useBoundPlaceTransport(): Transport | null {
    return use(PlaceTransportContext);
}

/** Returns the daemon transport if any `PlaceTransportProvider`, `RootStoreProvider`, or `ProjectProvider` is mounted. */
export function useOptionalPlaceTransport(target?: PlaceTransportTarget): Transport | undefined {
    const root = useOptionalRootStore();
    const bound = use(PlaceTransportContext);
    const project = useOptionalProjectState();

    if (root && target) {
        return typeof root.transportFor === 'function' ? root.transportFor(target) : root.transport;
    }
    if (bound) return bound;
    if (root) {
        if (project) {
            const ui =
                typeof root.projectUi === 'function'
                    ? root.projectUi(project.id)
                    : typeof root.ui?.forProject === 'function'
                      ? root.ui.forProject(project.id)
                      : undefined;
            const resolvedTarget: PlaceTransportTarget = ui?.draft
                ? {
                      projectId: project.id,
                      daemonId:
                          ui.draftDaemonId ??
                          (typeof root.resolveDaemonId === 'function'
                              ? root.resolveDaemonId({ projectId: project.id })
                              : root.daemons?.primaryId),
                      workspaceId: ui.draftWorkspaceRow?.id,
                  }
                : {
                      projectId: project.id,
                      ...(ui && {
                          chatId: ui.chatId,
                          runId: ui.runId,
                          workspaceId: ui.sidePanelPlace?.workspace?.id ?? ui.draftWorkspaceRow?.id,
                      }),
                  };
            return typeof root.transportFor === 'function' ? root.transportFor(resolvedTarget) : root.transport;
        }
        return typeof root.transportFor === 'function' ? root.transportFor() : root.transport;
    }
    return project?.transport;
}

/**
 * Returns the daemon transport bound to the explicit target, the enclosing `PlaceTransportProvider`,
 * the active chat/worktree of the current project, or the root primary transport when unmounted.
 */
export function usePlaceTransport(target?: PlaceTransportTarget): Transport {
    const transport = useOptionalPlaceTransport(target);
    if (!transport)
        throw new Error('usePlaceTransport needs a RootStoreProvider, PlaceTransportProvider, or ProjectProvider');
    return transport;
}
