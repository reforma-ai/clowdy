import { useEffect, useMemo, useState } from 'react';

import { useProjectState } from '../../stores';
import { useProjectWorktreeFolders } from '../worktrees/useProjectWorktrees';

import type { Chat, FolderWorktrees, ProjectId } from '@clowdy/protocol';

export type ReadyWorkspaceTokens = ReadonlyMap<string, string>;

const EMPTY_TOKENS: ReadyWorkspaceTokens = new Map();
const EMPTY_SET: ReadonlySet<string> = new Set();

/** Active chats whose worktree is marked ready, keyed by workspace ID with its path token. */
export function readyWorkspaceTokens(chats: Iterable<Chat>): Map<string, string> {
    const entries = new Map<string, string>();
    for (const chat of chats) {
        if (chat.archivedAt === undefined && chat.workspace?.ready) {
            entries.set(chat.workspace.id, `${chat.workspace.id}\0${chat.workspace.path}`);
        }
    }
    return entries;
}

/** Ready workspaces not yet confirmed by a worktree read since becoming ready or changing path. */
export function unsettledWorkspaceIds(
    ready: ReadyWorkspaceTokens,
    settled: ReadyWorkspaceTokens | undefined
): ReadonlySet<string> {
    const unsettled = new Set<string>();
    for (const [id, token] of ready) {
        if (settled?.get(id) !== token) unsettled.add(id);
    }
    return unsettled.size === 0 ? EMPTY_SET : unsettled;
}

export function sameReadyTokens(a: ReadyWorkspaceTokens, b: ReadyWorkspaceTokens): boolean {
    if (a.size !== b.size) return false;
    for (const [id, token] of a) {
        if (b.get(id) !== token) return false;
    }
    return true;
}

/** Drop entries whose workspace stopped being ready or changed path, keeping unchanged state intact. */
export function retainSettledTokens(settled: ReadyWorkspaceTokens, ready: ReadyWorkspaceTokens): ReadyWorkspaceTokens {
    let changed = false;
    const next = new Map<string, string>();
    for (const [id, token] of settled) {
        if (ready.get(id) === token) next.set(id, token);
        else changed = true;
    }
    return changed ? next : settled;
}

export interface SidebarWorktrees {
    worktrees: FolderWorktrees[] | undefined;
    unsettledWorkspaces: ReadonlySet<string>;
}

/** Read only while enabled, and refresh after folder Git changes, chat/workspace changes, and focus. */
export function useSidebarWorktrees(enabled: boolean): SidebarWorktrees {
    const project = useProjectState();
    const projectId = project.id;
    const { folders: read, reload } = useProjectWorktreeFolders(projectId, enabled);
    const links = enabled
        ? JSON.stringify(
              [...project.chats.values()]
                  .filter(chat => chat.workspace)
                  .map(chat => [
                      chat.id,
                      chat.archivedAt,
                      chat.workspace?.id,
                      chat.workspace?.ready,
                      chat.workspace?.path,
                  ])
          )
        : '';
    const folders = enabled ? JSON.stringify(project.project.folders.map(folder => [folder.id, folder.path])) : '';
    const ready = enabled ? readyWorkspaceTokens(project.chats.values()) : EMPTY_TOKENS;
    const [settled, setSettled] = useState<{ projectId: ProjectId; tokens: ReadyWorkspaceTokens }>(() => ({
        projectId,
        tokens: EMPTY_TOKENS,
    }));
    const unsettledKey = enabled
        ? [...unsettledWorkspaceIds(ready, settled.projectId === projectId ? settled.tokens : undefined)].join('\0')
        : '';
    const unsettledWorkspaces = useMemo(
        () => (unsettledKey ? new Set(unsettledKey.split('\0')) : EMPTY_SET),
        [unsettledKey]
    );

    useEffect(() => {
        if (!enabled) {
            setSettled(current => (current.tokens.size === 0 ? current : { projectId, tokens: EMPTY_TOKENS }));
            return;
        }
        const currentReady = readyWorkspaceTokens(project.chats.values());
        setSettled(current => {
            if (current.projectId !== projectId) return { projectId, tokens: EMPTY_TOKENS };
            const retained = retainSettledTokens(current.tokens, currentReady);
            return retained === current.tokens ? current : { projectId, tokens: retained };
        });
        let cancelled = false;
        let pendingRetry = false;
        const syncSettled = () => {
            void reload().then(ok => {
                if (cancelled) return;
                if (!ok) {
                    pendingRetry = true;
                    return;
                }
                pendingRetry = false;
                setSettled(current =>
                    current.projectId === projectId && sameReadyTokens(current.tokens, currentReady)
                        ? current
                        : { projectId, tokens: currentReady }
                );
            });
        };
        syncSettled();
        const onFocus = () => {
            if (pendingRetry) syncSettled();
        };
        window.addEventListener('focus', onFocus);
        return () => {
            cancelled = true;
            window.removeEventListener('focus', onFocus);
        };
    }, [enabled, project, projectId, reload, links, folders]);

    const worktrees = enabled ? read : undefined;
    return useMemo(() => ({ worktrees, unsettledWorkspaces }), [worktrees, unsettledWorkspaces]);
}
