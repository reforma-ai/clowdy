import { openFormDialog } from '@clowdy/components/modals';
import { folderNames } from '@clowdy/protocol';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { RootStoreProvider } from '../../stores';
import { openFolderWorkspace } from '../settings/projects/FolderWorkspaceDialog';
import { FolderWorktreesList } from './FolderWorktreesList';

import type { FolderId, ProjectId } from '@clowdy/protocol';
import type { RootStore } from '../../stores';

export interface ManageWorktreesProps {
    root: RootStore;
    projectId: ProjectId;
    daemonId?: string;
    folderId?: FolderId;
    initialTab?: 'settings' | 'worktrees';
    initialTidy?: boolean;
}

/** Open the settings and worktrees of the folder that supplied the entry point. */
export function openManageWorktrees({
    root,
    projectId,
    daemonId,
    folderId,
    initialTab = 'worktrees',
    initialTidy = false,
}: ManageWorktreesProps): void {
    const resolvedDaemonId = daemonId ?? root.resolveDaemonId({ projectId });
    const project =
        root.navigationProjects.find(candidate => candidate.id === projectId) ?? root.projectState(projectId)?.project;
    const index = folderId ? project?.folders.findIndex(folder => folder.id === folderId) : 0;
    const folder = index === undefined || index < 0 ? undefined : project?.folders[index];
    if (!folder || !project) return;

    if (initialTab === 'settings') {
        openFolderWorkspace({
            root,
            projectId,
            folderId: folder.id,
            name: folderNames(project.folders)[index!] ?? folder.path,
        });
        return;
    }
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
