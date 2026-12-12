import { useEffect, useState } from 'react';

import { onFolderGitRefresh } from '../openWith/useFolderGit';
import { onTidyFinished } from '../worktrees/confirmTidyWorktrees';
import { worktreeCache } from '../worktrees/worktreeCache';

import type { FolderWorktrees, ProjectInfo } from '@clowdy/protocol';
import type { DaemonProjectBinding, RootStore } from '../../stores/RootStore';

export interface EnrolledBindingsData {
    worktreesByDaemon: ReadonlyMap<string, readonly FolderWorktrees[]>;
    infoByDaemon: ReadonlyMap<string, ProjectInfo>;
}

/**
 * Reads sidebar worktrees and folder info (`ProjectInfo`) for every connected enrolled peer binding in a Space.
 * Keeps a constant hook signature regardless of how many enrolled machines are online.
 */
export function useEnrolledBindingsData(
    root: RootStore,
    bindings: readonly DaemonProjectBinding[],
    worktreesEnabled: boolean
): EnrolledBindingsData {
    const enrolled = bindings.filter(binding => !binding.isLocal && binding.state);
    const key = enrolled
        .map(binding => {
            const chats = [...(binding.state?.chats.values() ?? [])]
                .filter(chat => chat.workspace)
                .map(
                    chat =>
                        `${chat.id}:${chat.archivedAt ?? ''}:${chat.workspace?.id ?? ''}:${chat.workspace?.ready ?? ''}:${chat.workspace?.path ?? ''}`
                )
                .join(',');
            const folders = binding.project.folders.map(f => `${f.id}:${f.path}`).join(',');
            return `${binding.daemonId}:${binding.project.id}:${binding.status}:${folders}:${chats}`;
        })
        .join('|');

    const [worktreesByDaemon, setWorktreesByDaemon] = useState<ReadonlyMap<string, readonly FolderWorktrees[]>>(
        () => new Map()
    );
    const [infoByDaemon, setInfoByDaemon] = useState<ReadonlyMap<string, ProjectInfo>>(() => new Map());

    useEffect(() => {
        if (!worktreesEnabled || enrolled.length === 0) {
            setWorktreesByDaemon(current => (current.size === 0 ? current : new Map()));
            return;
        }
        let disposed = false;
        const cleanups: Array<() => void> = [];
        const sync = () => {
            if (disposed) return;
            const next = new Map<string, readonly FolderWorktrees[]>();
            for (const binding of enrolled) {
                const cache = worktreeCache(binding.transport);
                const folders = cache.projects.entry(binding.project.id).value.folders;
                if (folders) next.set(binding.daemonId, folders);
            }
            setWorktreesByDaemon(next);
        };
        const refreshAll = () => {
            for (const binding of enrolled) {
                if (binding.status === 'offline' || binding.status === 'revoked') continue;
                void worktreeCache(binding.transport).project(binding.project.id);
            }
        };
        for (const binding of enrolled) {
            const cache = worktreeCache(binding.transport);
            cleanups.push(cache.projects.subscribe(binding.project.id, sync));
            if (binding.status !== 'offline' && binding.status !== 'revoked') {
                void cache.project(binding.project.id);
            }
        }
        sync();
        window.addEventListener('focus', refreshAll);
        const stopTidy = onTidyFinished((owner, id) => {
            if (owner === root && enrolled.some(b => b.project.id === id)) refreshAll();
        });
        const stopGit = onFolderGitRefresh(id => {
            for (const binding of enrolled) {
                if (binding.project.id === id && binding.status !== 'offline' && binding.status !== 'revoked') {
                    void worktreeCache(binding.transport).project(binding.project.id);
                }
            }
        });
        return () => {
            disposed = true;
            for (const stop of cleanups) stop();
            stopTidy();
            stopGit();
            window.removeEventListener('focus', refreshAll);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [root, worktreesEnabled, key]);

    useEffect(() => {
        if (enrolled.length === 0) {
            setInfoByDaemon(current => (current.size === 0 ? current : new Map()));
            return;
        }
        let cancelled = false;
        const readAll = () => {
            void Promise.all(
                enrolled.map(async binding => {
                    if (binding.status === 'offline' || binding.status === 'revoked') return null;
                    try {
                        const infos = await binding.transport.getProjectsInfo(binding.project.id);
                        const match = infos.find(item => item.projectId === binding.project.id);
                        return match ? ([binding.daemonId, match] as const) : null;
                    } catch {
                        return null;
                    }
                })
            ).then(entries => {
                if (cancelled) return;
                const next = new Map<string, ProjectInfo>();
                for (const entry of entries) {
                    if (entry) next.set(entry[0], entry[1]);
                }
                setInfoByDaemon(next);
            });
        };
        readAll();
        window.addEventListener('focus', readAll);
        return () => {
            cancelled = true;
            window.removeEventListener('focus', readAll);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key]);

    return { worktreesByDaemon, infoByDaemon };
}
