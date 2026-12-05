import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { useRootStore } from '../../stores';
import { onFolderGitRefresh } from '../openWith';
import { onTidyFinished } from './confirmTidyWorktrees';
import { type WorktreesRead, worktreeCache } from './worktreeCache';

import type { FolderWorktrees, ProjectId } from '@clowdy/protocol';

export interface ProjectWorktrees extends WorktreesRead {
    reload: () => Promise<void>;
}

/** Subscribes to a project's listing and reads it again on access, focus, a finished tidy and a Git change of the project. */
function useWorktreeReads(projectId: ProjectId, enabled: boolean) {
    const root = useRootStore();
    const cache = worktreeCache(root.transport);
    const subscribe = useCallback(
        (listener: () => void) => cache.projects.subscribe(projectId, listener),
        [cache, projectId]
    );
    const reload = useCallback(() => cache.project(projectId), [cache, projectId]);

    useEffect(() => {
        if (!enabled) return;
        const read = () => void reload();
        read();
        window.addEventListener('focus', read);
        const stop = onTidyFinished((owner, id) => {
            if (owner === root && id === projectId) read();
        });
        const stopGit = onFolderGitRefresh(id => {
            if (id === projectId) read();
        });
        return () => {
            stop();
            stopGit();
            window.removeEventListener('focus', read);
        };
    }, [reload, root, projectId, enabled]);

    return { cache, subscribe, reload };
}

/** Share the last project listing across consumers, refreshing on access and changes. */
export function useProjectWorktrees(projectId: ProjectId, enabled = true): ProjectWorktrees {
    const { cache, subscribe, reload } = useWorktreeReads(projectId, enabled);
    const snapshot = useCallback(() => cache.projects.entry(projectId).value, [cache, projectId]);
    const current = useSyncExternalStore(subscribe, snapshot);

    return { ...current, reload };
}

/**
 * Only the folders of the listing, for a list that does not show a read in progress (`refreshing`, `failed`, the snapshot): it is drawn again when the folders
 * change, not each time a read starts or ends.
 */
export function useProjectWorktreeFolders(
    projectId: ProjectId,
    enabled = true
): { folders: FolderWorktrees[] | undefined; reload: () => Promise<void> } {
    const { cache, subscribe, reload } = useWorktreeReads(projectId, enabled);
    const snapshot = useCallback(() => cache.projects.entry(projectId).value.folders, [cache, projectId]);
    const folders = useSyncExternalStore(subscribe, snapshot);

    return { folders, reload };
}
