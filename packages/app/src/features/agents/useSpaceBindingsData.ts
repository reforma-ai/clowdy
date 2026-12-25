import { useEffect, useState } from 'react';

import { projectsInfoOf } from '../openWith/projectsInfoStore';
import { onFolderGitRefresh } from '../openWith/useFolderGit';
import { onTidyFinished } from '../worktrees/confirmTidyWorktrees';
import { worktreeCache } from '../worktrees/worktreeCache';
import {
    type ReadyWorkspaceTokens,
    readyWorkspaceTokens,
    retainSettledTokens,
    sameReadyTokens,
    unsettledWorkspaceIds,
} from './useSidebarWorktrees';

import type { FolderWorktrees, ProjectInfo } from '@clowdy/protocol';
import type { DaemonProjectBinding, RootStore } from '../../stores/RootStore';

export interface EnrolledBindingsData {
    worktreesByDaemon: ReadonlyMap<string, readonly FolderWorktrees[]>;
    unsettledByDaemon: ReadonlyMap<string, ReadonlySet<string>>;
    infoByDaemon: ReadonlyMap<string, ProjectInfo>;
}

/**
 * Reads sidebar worktrees and folder info (`ProjectInfo`) for every connected enrolled peer binding in a Space.
 * Keeps a constant hook signature regardless of how many enrolled machines are online.
 */
export function useEnrolledBindingsData(
    root: RootStore,
    bindings: readonly DaemonProjectBinding[],
    worktreesEnabled: boolean,
    infoEnabled = true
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
    const [settledByDaemon, setSettledByDaemon] = useState<
        ReadonlyMap<string, { projectId: string; tokens: ReadyWorkspaceTokens }>
    >(() => new Map());
    const [infoByDaemon, setInfoByDaemon] = useState<ReadonlyMap<string, ProjectInfo>>(() => new Map());

    const unsettledByDaemon = new Map<string, ReadonlySet<string>>();
    if (worktreesEnabled) {
        for (const binding of enrolled) {
            const ready = readyWorkspaceTokens(binding.state!.chats.values());
            const settled = settledByDaemon.get(binding.daemonId);
            const unsettled = unsettledWorkspaceIds(
                ready,
                settled?.projectId === binding.project.id ? settled.tokens : undefined
            );
            if (unsettled.size > 0) unsettledByDaemon.set(binding.daemonId, unsettled);
        }
    }

    useEffect(() => {
        if (!worktreesEnabled || enrolled.length === 0) {
            setWorktreesByDaemon(current => (current.size === 0 ? current : new Map()));
            setSettledByDaemon(current => (current.size === 0 ? current : new Map()));
            return;
        }
        let disposed = false;
        const cleanups: Array<() => void> = [];
        const readyByDaemon = new Map(
            enrolled.map(binding => [binding.daemonId, readyWorkspaceTokens(binding.state!.chats.values())] as const)
        );
        setSettledByDaemon(current => {
            let changed = false;
            const next = new Map<string, { projectId: string; tokens: ReadyWorkspaceTokens }>();
            for (const binding of enrolled) {
                const entry = current.get(binding.daemonId);
                if (!entry || entry.projectId !== binding.project.id) {
                    if (entry) changed = true;
                    continue;
                }
                const retained = retainSettledTokens(entry.tokens, readyByDaemon.get(binding.daemonId)!);
                if (retained !== entry.tokens) changed = true;
                next.set(binding.daemonId, { projectId: entry.projectId, tokens: retained });
            }
            if (next.size !== current.size) changed = true;
            return changed ? next : current;
        });
        const settleDaemon = (binding: (typeof enrolled)[number]) => {
            if (binding.status === 'offline' || binding.status === 'revoked') return;
            const ready = readyByDaemon.get(binding.daemonId)!;
            void worktreeCache(binding.transport)
                .project(binding.project.id)
                .then(ok => {
                    if (disposed || !ok) return;
                    setSettledByDaemon(current => {
                        const existing = current.get(binding.daemonId);
                        if (existing?.projectId === binding.project.id && sameReadyTokens(existing.tokens, ready)) {
                            return current;
                        }
                        const next = new Map(current);
                        next.set(binding.daemonId, { projectId: binding.project.id, tokens: ready });
                        return next;
                    });
                });
        };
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
            for (const binding of enrolled) settleDaemon(binding);
        };
        for (const binding of enrolled) {
            const cache = worktreeCache(binding.transport);
            cleanups.push(cache.projects.subscribe(binding.project.id, sync));
            settleDaemon(binding);
        }
        sync();
        window.addEventListener('focus', refreshAll);
        const stopTidy = onTidyFinished((owner, id) => {
            if (owner === root && enrolled.some(b => b.project.id === id)) refreshAll();
        });
        const stopGit = onFolderGitRefresh(id => {
            for (const binding of enrolled) {
                if (binding.project.id === id) settleDaemon(binding);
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
        if (!infoEnabled || enrolled.length === 0) {
            if (enrolled.length === 0) setInfoByDaemon(current => (current.size === 0 ? current : new Map()));
            return;
        }
        let disposed = false;
        const cleanups: Array<() => void> = [];
        const sync = () => {
            if (disposed) return;
            setInfoByDaemon(current => {
                const next = new Map<string, ProjectInfo>();
                for (const binding of enrolled) {
                    const match = projectsInfoOf(binding.transport).get(binding.project.id);
                    if (match) next.set(binding.daemonId, match);
                }
                if (
                    next.size === current.size &&
                    [...next].every(([daemonId, value]) => current.get(daemonId) === value)
                ) {
                    return current;
                }
                return next;
            });
        };
        const refreshBinding = (binding: (typeof enrolled)[number]) => {
            if (binding.status === 'offline' || binding.status === 'revoked') return;
            void projectsInfoOf(binding.transport).refreshProject(binding.project.id);
        };
        const refreshAll = () => {
            for (const binding of enrolled) refreshBinding(binding);
        };
        for (const binding of enrolled) {
            cleanups.push(projectsInfoOf(binding.transport).subscribe(sync));
            refreshBinding(binding);
        }
        sync();
        window.addEventListener('focus', refreshAll);
        const stopGit = onFolderGitRefresh(id => {
            for (const binding of enrolled) {
                if (binding.project.id === id) refreshBinding(binding);
            }
        });
        return () => {
            disposed = true;
            for (const stop of cleanups) stop();
            stopGit();
            window.removeEventListener('focus', refreshAll);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [infoEnabled, key]);

    return { worktreesByDaemon, unsettledByDaemon, infoByDaemon };
}
