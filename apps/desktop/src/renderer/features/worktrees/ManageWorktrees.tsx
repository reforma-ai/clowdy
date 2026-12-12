import { openFormDialog } from '@clowdy/components/modals';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { RootStoreProvider } from '../../stores';
import { FolderWorktreesList } from './FolderWorktreesList';

import type { FolderId, ProjectId } from '@clowdy/protocol';
import type { RootStore } from '../../stores';

export interface ManageWorktreesProps {
    root: RootStore;
    projectId: ProjectId;
    daemonId?: string;
    folderId?: FolderId;
    initialTidy?: boolean;
}

/** Open worktree management for one space. */
export function openManageWorktrees({
    root,
    projectId,
    daemonId,
    folderId,
    initialTidy = false,
}: ManageWorktreesProps): void {
    const resolvedDaemonId = daemonId ?? root.resolveDaemonId({ projectId });
    const folders = root.projectById(projectId)?.folders;
    if (!folders?.length || (folderId && !folders.some(folder => folder.id === folderId))) return;
    const transport = root.transportFor({ projectId, daemonId: resolvedDaemonId });
    openFormDialog({
        width: 540,
        component: (
            <RootStoreProvider value={root}>
                <PlaceTransportProvider value={transport}>
                    <FolderWorktreesList projectId={projectId} daemonId={resolvedDaemonId} initialTidy={initialTidy} />
                </PlaceTransportProvider>
            </RootStoreProvider>
        ),
    });
}
