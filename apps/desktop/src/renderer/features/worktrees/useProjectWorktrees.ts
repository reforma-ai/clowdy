import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { useRootStore } from '../../stores';
import { onFolderGitRefresh } from '../openWith';
import { onTidyFinished } from './confirmTidyWorktrees';
import { type WorktreesRead, worktreeCache } from './worktreeCache';

import type { ProjectId } from '@clowdy/protocol';

export interface ProjectWorktrees extends WorktreesRead {
    reload: () => Promise<void>;
}

/** Share the last project listing across consumers, refreshing on access and changes. */
export function useProjectWorktrees(projectId: ProjectId, enabled = true): ProjectWorktrees {
    const root = useRootStore();
    const cache = worktreeCache(root.transport);
    const subscribe = useCallback(
        (listener: () => void) => cache.projects.subscribe(projectId, listener),
        [cache, projectId]
    );
    const snapshot = useCallback(() => cache.projects.entry(projectId).value, [cache, projectId]);
    const current = useSyncExternalStore(subscribe, snapshot);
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
    return { ...current, reload };
}
