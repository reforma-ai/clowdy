import { useEffect, useMemo, useState } from 'react';

import { projectsInfoOf } from '../openWith/projectsInfoStore';
import { onFolderGitRefresh } from '../openWith/useFolderGit';
import { isFolderMissing } from '../settings/projects/projectView';
import { onTidyFinished } from '../worktrees/confirmTidyWorktrees';
import { worktreeCache } from '../worktrees/worktreeCache';
import {
    type ReadyWorkspaceTokens,
    readyWorkspaceTokens,
    retainSettledTokens,
    sameReadyTokens,
    unsettledWorkspaceIds,
} from './workspaceReadiness';

import type { FolderWorktrees, ProjectInfo } from '@clowdy/protocol';
import type { DaemonProjectBinding, RootStore } from '../../stores/RootStore';

export interface SpaceBindingData {
    worktrees?: readonly FolderWorktrees[];
    unsettledWorkspaces?: ReadonlySet<string>;
    info?: ProjectInfo;
    missing: ReadonlySet<string>;
}

export const EMPTY_BINDING_DATA: SpaceBindingData = { missing: new Set() };

export interface SpaceBindingsData {
    worktreesByDaemon: ReadonlyMap<string, readonly FolderWorktrees[]>;
    unsettledByDaemon: ReadonlyMap<string, ReadonlySet<string>>;
    infoByDaemon: ReadonlyMap<string, ProjectInfo>;
    missingByDaemon: ReadonlyMap<string, ReadonlySet<string>>;
    dataOf: (daemonId: string) => SpaceBindingData;
}

const sameEntries = <T>(a: ReadonlyMap<string, T>, b: ReadonlyMap<string, T>) =>
    a.size === b.size && [...a].every(([id, value]) => b.get(id) === value);

/**
 * Publishes the answers of the daemons when they changed. React may draw once more even for a state that stays the same, so an answer
 * that brings nothing new does not reach it.
 */
function publisher<T>(publish: (update: (current: ReadonlyMap<string, T>) => ReadonlyMap<string, T>) => void) {
    let shown: ReadonlyMap<string, T> | undefined;
    return (next: ReadonlyMap<string, T>) => {
        if (shown && sameEntries(shown, next)) return;
        shown = next;
        publish(current => (sameEntries(current, next) ? current : next));
    };
}

/**
 * Reads sidebar worktrees and folder info (`ProjectInfo`) for every daemon binding in a Space.
 * Pausing reads while a chat loads keeps the last answers visible.
 * Keeps a constant hook signature regardless of how many devices are online.
 */
export function useSpaceBindingsData(
    root: RootStore,
    bindings: readonly DaemonProjectBinding[],
    worktreesEnabled: boolean,
    readsEnabled: boolean
): SpaceBindingsData {
    const scopedBindings = bindings.filter(binding => binding.state && !binding.state.backendOnly);
    const scopeKey = JSON.stringify(
        scopedBindings.map(binding => [binding.daemonId, binding.project.id, binding.status, binding.state?.status])
    );
    const key = scopedBindings
        .map(binding => {
            const chats = [...(binding.state?.chats.values() ?? [])]
                .filter(chat => chat.workspace)
                .map(
                    chat =>
                        `${chat.id}:${chat.archivedAt ?? ''}:${chat.workspace?.id ?? ''}:${chat.workspace?.ready ?? ''}:${chat.workspace?.path ?? ''}`
                )
                .join(',');
            const folders = binding.project.folders.map(f => `${f.id}:${f.path}`).join(',');
            return `${folders}:${chats}`;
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
        for (const binding of scopedBindings) {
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
        if (!worktreesEnabled || scopedBindings.length === 0) {
            setWorktreesByDaemon(current => (current.size === 0 ? current : new Map()));
            return;
        }
        const publish = publisher(setWorktreesByDaemon);
        const sync = () => {
            const next = new Map<string, readonly FolderWorktrees[]>();
            for (const binding of scopedBindings) {
                const cache = worktreeCache(binding.transport);
                const folders = cache.projects.entry(binding.project.id).value.folders;
                if (folders) next.set(binding.daemonId, folders);
            }
            publish(next);
        };
        // Leave the listings subscribed while a chat loads so the cache keeps their entries alive.
        const cleanups = scopedBindings.map(binding =>
            worktreeCache(binding.transport).projects.subscribe(binding.project.id, sync)
        );
        sync();
        return () => {
            for (const stop of cleanups) stop();
        };
    }, [worktreesEnabled, scopeKey]);

    useEffect(() => {
        if (!worktreesEnabled || scopedBindings.length === 0) {
            setSettledByDaemon(current => (current.size === 0 ? current : new Map()));
            return;
        }
        let disposed = false;
        const readyByDaemon = new Map(
            scopedBindings.map(
                binding => [binding.daemonId, readyWorkspaceTokens(binding.state!.chats.values())] as const
            )
        );
        setSettledByDaemon(current => {
            let changed = false;
            const next = new Map<string, { projectId: string; tokens: ReadyWorkspaceTokens }>();
            for (const binding of scopedBindings) {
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
        const settled = new Set<string>();
        const settleDaemon = (binding: (typeof scopedBindings)[number]) => {
            if (!readsEnabled || binding.status !== 'connected' || binding.state?.status !== 'ready') return;
            const ready = readyByDaemon.get(binding.daemonId)!;
            void worktreeCache(binding.transport)
                .project(binding.project.id)
                .then(ok => {
                    if (disposed || !ok || settled.has(binding.daemonId)) return;
                    settled.add(binding.daemonId);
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
        const refreshAll = () => {
            for (const binding of scopedBindings) settleDaemon(binding);
        };
        refreshAll();
        window.addEventListener('focus', refreshAll);
        const stopTidy = onTidyFinished((owner, id) => {
            if (owner === root && scopedBindings.some(b => b.project.id === id)) refreshAll();
        });
        const stopGit = onFolderGitRefresh(id => {
            for (const binding of scopedBindings) {
                if (binding.project.id === id) settleDaemon(binding);
            }
        });
        return () => {
            disposed = true;
            stopTidy();
            stopGit();
            window.removeEventListener('focus', refreshAll);
        };
    }, [root, worktreesEnabled, readsEnabled, scopeKey, key]);

    useEffect(() => {
        if (scopedBindings.length === 0) {
            setInfoByDaemon(current => (current.size === 0 ? current : new Map()));
            return;
        }
        let disposed = false;
        const cleanups: Array<() => void> = [];
        const publish = publisher(setInfoByDaemon);
        const sync = () => {
            if (disposed) return;
            const next = new Map<string, ProjectInfo>();
            for (const binding of scopedBindings) {
                const match = projectsInfoOf(binding.transport).get(binding.project.id);
                if (match) next.set(binding.daemonId, match);
            }
            publish(next);
        };
        const refreshBinding = (binding: (typeof scopedBindings)[number]) => {
            if (!readsEnabled || binding.status !== 'connected' || binding.state?.status !== 'ready') return;
            void projectsInfoOf(binding.transport).refreshProject(binding.project.id);
        };
        const refreshAll = () => {
            for (const binding of scopedBindings) refreshBinding(binding);
        };
        for (const binding of scopedBindings) {
            cleanups.push(projectsInfoOf(binding.transport).subscribe(sync));
            refreshBinding(binding);
        }
        sync();
        const onFocus = () => {
            if (!readsEnabled) return;
            for (const binding of scopedBindings) {
                if (binding.status === 'connected' && binding.state?.status === 'ready')
                    void projectsInfoOf(binding.transport).refreshAll();
            }
        };
        window.addEventListener('focus', onFocus);
        const timer = setInterval(() => {
            if (!document.hidden) refreshAll();
        }, 60_000);
        const stopGit = onFolderGitRefresh(id => {
            for (const binding of scopedBindings) {
                if (binding.project.id === id) refreshBinding(binding);
            }
        });
        return () => {
            disposed = true;
            for (const stop of cleanups) stop();
            stopGit();
            window.removeEventListener('focus', onFocus);
            clearInterval(timer);
        };
    }, [readsEnabled, scopeKey, key]);

    const unsettledKey = JSON.stringify([...unsettledByDaemon].map(([id, values]) => [id, [...values]]));
    return useMemo(() => {
        const missingByDaemon = new Map(
            [...infoByDaemon].map(([daemonId, info]) => [
                daemonId,
                new Set(info.folders.filter(isFolderMissing).map(folder => folder.folderId)),
            ])
        );
        const dataOf = (daemonId: string): SpaceBindingData => ({
            worktrees: worktreesByDaemon.get(daemonId),
            unsettledWorkspaces: unsettledByDaemon.get(daemonId),
            info: infoByDaemon.get(daemonId),
            missing: missingByDaemon.get(daemonId) ?? EMPTY_BINDING_DATA.missing,
        });
        return { worktreesByDaemon, unsettledByDaemon, infoByDaemon, missingByDaemon, dataOf };
    }, [worktreesByDaemon, infoByDaemon, unsettledKey]);
}
