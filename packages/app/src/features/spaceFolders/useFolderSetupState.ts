import { folderNames } from '@clowdy/protocol';
import { useCallback, useSyncExternalStore } from 'react';

import { useOptionalRootStore } from '../../stores';
import { projectsInfoOf } from '../openWith/projectsInfoStore';

import type { FolderId, FolderSetupState, ProjectFolder, ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { FolderClone } from './spaceClones';

/** What a folder of a Space still needs on the device of `transport`, from the project info that is read anyway. Nothing for a folder that is ready. */
export function folderSetupOf(
    transport: Transport,
    projectId: ProjectId,
    folderId: FolderId | undefined
): FolderSetupState | undefined {
    return projectsInfoOf(transport)
        .get(projectId)
        ?.folders.find(folder => folder.folderId === folderId)?.setup;
}

export function useFolderSetupState(
    transport: Transport,
    projectId: ProjectId,
    folderId: FolderId | undefined
): FolderSetupState | undefined {
    const subscribe = useCallback((listener: () => void) => projectsInfoOf(transport).subscribe(listener), [transport]);
    return useSyncExternalStore(subscribe, () => folderSetupOf(transport, projectId, folderId));
}

/** The folder is not on the disk of the device, whether or not something can be cloned into its place. */
export function useIsFolderGone(transport: Transport, projectId: ProjectId, folderId: FolderId | undefined): boolean {
    const subscribe = useCallback((listener: () => void) => projectsInfoOf(transport).subscribe(listener), [transport]);
    return useSyncExternalStore(
        subscribe,
        () =>
            projectsInfoOf(transport)
                .get(projectId)
                ?.folders.find(folder => folder.folderId === folderId)?.exists === false
    );
}

/** The clone that would give a folder its repository; nothing for a folder that has one, or none to clone. */
export function useFolderClone(
    transport: Transport,
    projectId: ProjectId,
    folder: Pick<ProjectFolder, 'id' | 'path'> | undefined
): (FolderClone & { hasFiles?: true; cloning?: true }) | undefined {
    const root = useOptionalRootStore();
    const setup = useFolderSetupState(transport, projectId, folder?.id);
    if (!folder || !setup?.cloneUrl) return undefined;
    const daemonId = root?.daemonIdForTransport(transport);
    const deviceName = daemonId ? root?.daemonLabel(daemonId) : undefined;
    return {
        transport,
        projectId,
        folderId: folder.id,
        name: folderNames([folder])[0] ?? folder.path,
        url: setup.cloneUrl,
        path: folder.path,
        root,
        ...(deviceName && { deviceName }),
        ...(setup.hasFiles && { hasFiles: true }),
        ...(setup.cloning && { cloning: true }),
    };
}
