import { createContext, use } from 'react';

import type { ProjectId } from '@clowdy/protocol';
import type { TransportCapabilities } from '../daemon/channelConfig';
import type { DaemonEntryStatus } from '../daemon/registry';
import type { Transport } from '../daemon/transport';
import type { ProjectState } from './ProjectState';
import type { DaemonProjectBinding, RootStore } from './RootStore';

/** The UI Space and the daemon project that currently serves its chat, draft, or panel place. */
export interface WorkspaceBinding {
    uiProjectId: ProjectId;
    daemonId: string;
    nativeProjectId: ProjectId;
    space?: { backendId: string; spaceId: string };
    isLocal: boolean;
    status: DaemonEntryStatus;
    transport: Transport;
    capabilities?: TransportCapabilities;
    state?: ProjectState;
}

const WorkspaceBindingContext = createContext<WorkspaceBinding | null>(null);

export const WorkspaceBindingProvider = WorkspaceBindingContext.Provider;

export function useWorkspaceBinding(): WorkspaceBinding | null {
    return use(WorkspaceBindingContext);
}

export function workspaceBinding(
    root: RootStore,
    uiProjectId: ProjectId,
    binding: DaemonProjectBinding | undefined,
    daemonId = binding?.daemonId ?? root.resolveDaemonId({ projectId: uiProjectId }),
    nativeProjectId = binding?.project.id ?? uiProjectId
): WorkspaceBinding {
    const transport = binding?.transport ?? root.daemons.transportOf(daemonId);
    return {
        uiProjectId,
        daemonId,
        nativeProjectId,
        ...(root.spaceForUiProject(uiProjectId) && { space: root.spaceForUiProject(uiProjectId) }),
        isLocal: binding?.isLocal ?? (root.primarySession !== undefined && daemonId === root.daemons.primaryId),
        status: binding?.status ?? root.daemons.entryOf(daemonId)?.status ?? 'unavailable',
        transport,
        capabilities: transport.capabilities,
        state: binding?.state,
    };
}
