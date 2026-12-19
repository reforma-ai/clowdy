import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { onFolderGitRefresh } from '../openWith';
import { type RepositoryRead, worktreeCache } from '../worktrees/worktreeCache';

import type { FolderId, ProjectId } from '@clowdy/protocol';

export type FolderRepository = RepositoryRead;

/** Keep the last answer for this daemon and folder while refreshing on access and focus. */
export function useFolderRepository(projectId: ProjectId, folderId: FolderId): FolderRepository {
    const cache = worktreeCache(usePlaceTransport({ projectId }));
    const key = JSON.stringify([projectId, folderId]);
    const subscribe = useCallback((listener: () => void) => cache.repositories.subscribe(key, listener), [cache, key]);
    const snapshot = useCallback(() => cache.repositories.entry(key).value, [cache, key]);
    const current = useSyncExternalStore(subscribe, snapshot);

    useEffect(() => {
        const read = () => void cache.repository(projectId, folderId);
        read();
        window.addEventListener('focus', read);
        const stop = onFolderGitRefresh((project, folder) => {
            if (project === projectId && folder === folderId) read();
        });
        return () => {
            stop();
            window.removeEventListener('focus', read);
        };
    }, [cache, projectId, folderId]);
    return current;
}
