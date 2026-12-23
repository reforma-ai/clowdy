import { reaction } from 'mobx';
import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useOptionalProjectState, useOptionalRootStore } from '../../stores';
import { daemonGitHub } from '../../stores/daemonScope';
import { onFolderGitRefresh } from '../openWith';
import { type RepositoryRead, worktreeCache } from '../worktrees/worktreeCache';

import type { FolderId, ProjectId } from '@clowdy/protocol';

export type FolderRepository = RepositoryRead;

/** Keep the last answer for this daemon and folder while refreshing on access and focus. */
export function useFolderRepository(
    projectId: ProjectId,
    folderId: FolderId | undefined,
    daemonId?: string
): FolderRepository {
    const project = useOptionalProjectState();
    const skip = Boolean(project && (project.backendOnly || project.status === 'loading')) || !folderId;
    const transport = usePlaceTransport({ projectId, daemonId });
    const root = useOptionalRootStore();
    const github = root ? daemonGitHub(root, transport) : undefined;
    const cache = worktreeCache(transport);
    const key = JSON.stringify([projectId, folderId ?? '']);
    const subscribe = useCallback((listener: () => void) => cache.repositories.subscribe(key, listener), [cache, key]);
    const snapshot = useCallback(() => cache.repositories.entry(key).value, [cache, key]);
    const current = useSyncExternalStore(subscribe, snapshot);

    useEffect(() => {
        if (skip || !folderId) return;
        const read = () => void cache.repository(projectId, folderId);
        read();
        window.addEventListener('focus', read);
        const stop = onFolderGitRefresh((project, folder) => {
            if (project === projectId && folder === folderId) read();
        });
        const stopSetup = reaction(
            () => github?.setup?.git.installed,
            installed => {
                const repository = snapshot();
                if (installed && repository.status === 'failed' && repository.gitNotInstalled) {
                    read();
                }
            }
        );
        return () => {
            stop();
            stopSetup();
            window.removeEventListener('focus', read);
        };
    }, [cache, projectId, folderId, github, snapshot, skip]);
    return current;
}
