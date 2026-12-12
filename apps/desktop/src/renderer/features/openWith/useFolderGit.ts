import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { keepEqual } from '../changes/keepEqual';
import { type WorkspaceRef, workspaceHead } from './workspaceHead';

import type { FolderId, ProjectId, ProjectWorkspaceInfo } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { FolderGit } from './openTarget';

interface Read {
    /** The folder's own head, `undefined` when the answer has no such folder. */
    git: FolderGit | undefined;
    workspaces: ProjectWorkspaceInfo[] | undefined;
    head?: { branch?: string; detached?: boolean };
}

/** Last answers belong to a transport and a particular place, and idle places are bounded. */
class FolderGitStore {
    private entries = new Map<string, { read?: Read; request: number; listeners: Set<() => void> }>();

    constructor(private transport: Transport) {}

    entry(key: string) {
        let entry = this.entries.get(key);
        if (!entry) {
            entry = { request: 0, listeners: new Set() };
            this.entries.set(key, entry);
        }
        return entry;
    }

    subscribe(key: string, listener: () => void): () => void {
        const entry = this.entry(key);
        entry.listeners.add(listener);
        return () => {
            entry.listeners.delete(listener);
            this.trim();
        };
    }

    invalidate(key: string) {
        const entry = this.entries.get(key);
        if (!entry) return;
        entry.request++;
        entry.read = undefined;
        for (const listener of entry.listeners) listener();
    }

    private trim() {
        const idle = [...this.entries].filter(([, entry]) => entry.listeners.size === 0);
        for (const [key] of idle.slice(0, Math.max(0, idle.length - 8))) this.entries.delete(key);
    }

    /** Keeps the last answer when the new one says the same, and tells the views only of what changed: they are not drawn again for a read that found nothing. */
    private settle(entry: { read?: Read; listeners: Set<() => void> }, read: Read) {
        const kept = keepEqual(entry.read, read);

        if (kept === entry.read) return;

        entry.read = kept;
        for (const listener of entry.listeners) listener();
    }

    refresh(key: string, projectId: ProjectId, folderId: FolderId, workspace?: WorkspaceRef) {
        const entry = this.entry(key);
        // Move recently used places to the end of the idle eviction order.
        this.entries.delete(key);
        this.entries.set(key, entry);
        this.trim();
        const request = ++entry.request;
        let answeredHead = false;
        if ((!workspace || workspace.ready) && typeof this.transport.getGitHead === 'function') {
            void this.transport
                .getGitHead(projectId, {
                    folderId,
                    ...(workspace && { workspaceId: workspace.id }),
                })
                .then(
                    head => {
                        if (request !== entry.request || this.entries.get(key) !== entry) return;
                        answeredHead = true;
                        const workspaces = entry.read?.workspaces;
                        this.settle(entry, {
                            git: entry.read?.git,
                            workspaces:
                                workspace && head.branch && workspaces
                                    ? workspaces.map(row =>
                                          row.workspaceId === workspace.id ? { ...row, exists: true } : row
                                      )
                                    : workspaces,
                            head: head.branch ? head : undefined,
                        });
                    },
                    () => undefined
                );
        }
        this.transport.getProjectsInfo(projectId).then(
            infos => {
                if (request !== entry.request || this.entries.get(key) !== entry) return;
                const info = infos.find(candidate => candidate.projectId === projectId);
                const folder = info?.folders.find(candidate => candidate.folderId === folderId);
                const foundWorkspace = workspace && info?.workspaces?.find(row => row.workspaceId === workspace.id);
                const missing = folder?.exists === false || foundWorkspace?.exists === false;
                this.settle(entry, {
                    git: folder && { remoteUrl: folder.remoteUrl, branch: folder.branch, detached: folder.detached },
                    workspaces: info?.workspaces,
                    head: answeredHead && !missing ? entry.read?.head : undefined,
                });
            },
            () => undefined
        );
    }
}

const stores = new WeakMap<Transport, FolderGitStore>();
function storeOf(transport: Transport): FolderGitStore {
    let store = stores.get(transport);
    if (!store) {
        store = new FolderGitStore(transport);
        stores.set(transport, store);
    }
    return store;
}

/** The reads of the folders that are on show now, each asked to read again by `refreshFolderGit`. */
const listeners = new Set<(projectId: ProjectId, folderId: FolderId) => void>();

/**
 * Asks everything that shows a folder's branch (`useFolderGit`: the chat's folder chip, the Files and Info tabs, the Changes sidebar) to read it again at once: what changed the branch
 * (a switch made from the Changes sidebar) knows it before the window's next focus does.
 */
export function refreshFolderGit(projectId: ProjectId, folderId: FolderId): void {
    for (const listener of listeners) listener(projectId, folderId);
}

/** Listens for `refreshFolderGit`, for a reader of the folder's git that is not `useFolderGit` (the new-chat page's branches and worktrees); gives back what ends the listening. */
export function onFolderGitRefresh(listener: (projectId: ProjectId, folderId: FolderId) => void): () => void {
    listeners.add(listener);

    return () => void listeners.delete(listener);
}

/**
 * What git says about a folder of a project (its `origin` and the branch that is checked out), read from the daemon when the component is drawn, when the folder
 * changes and when the window gets focus again, since the branch changes in a terminal or by an agent while the app is in the background. Nothing until the
 * answer for this folder comes (never another folder's). A failed refresh keeps the last successful answer.
 *
 * With the `workspace` of a chat that works in a worktree, the branch is the worktree's, read the same way (`ProjectInfo.workspaces`, see `workspaceHead`): the branch it has
 * now, nothing until the read has answered, the branch it will be made on while it is not made yet, and `gone` once it was made and is no longer on the disk. The `origin`
 * and `checkoutBranch` refer to the folder's own checkout, with no `checkoutBranch` on a detached HEAD.
 */
export function useFolderGit(
    projectId: ProjectId,
    folderId: FolderId,
    workspace?: WorkspaceRef,
    enabled = true
): (FolderGit & { checkoutBranch?: string }) | undefined {
    const store = storeOf(usePlaceTransport());
    const key = JSON.stringify([projectId, folderId, workspace?.id ?? null, workspace?.ready ?? null]);
    const subscribe = useCallback((listener: () => void) => store.subscribe(key, listener), [store, key]);
    const snapshot = useCallback(() => store.entry(key).read, [store, key]);
    const current = useSyncExternalStore(subscribe, snapshot);

    useEffect(() => {
        if (!enabled) return;
        const readGit = () => store.refresh(key, projectId, folderId, workspace);
        const onRefresh = (changedProject: ProjectId, changedFolder: FolderId) => {
            if (changedProject === projectId && changedFolder === folderId) readGit();
        };

        if (workspace && !workspace.ready) {
            store.invalidate(JSON.stringify([projectId, folderId, workspace.id, true]));
        }
        readGit();
        window.addEventListener('focus', readGit);
        listeners.add(onRefresh);
        return () => {
            window.removeEventListener('focus', readGit);
            listeners.delete(onRefresh);
        };
    }, [store, projectId, folderId, key, workspace?.id, workspace?.ready, workspace?.branch, enabled]);

    if (!enabled) return undefined;

    if (!workspace)
        return current?.head
            ? { ...current.git, ...current.head, detached: current.head.detached === true }
            : current?.git;

    const head = workspaceHead(workspace, current?.workspaces);

    const checkoutBranch = current?.git?.detached ? undefined : current?.git?.branch;

    return (
        (head || current?.head) && {
            remoteUrl: current?.git?.remoteUrl,
            ...head,
            ...current?.head,
            ...(current?.head && { detached: current.head.detached === true }),
            checkoutBranch,
        }
    );
}
