import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { keepEqual } from '../changes/keepEqual';
import { type ProjectsInfoStore, projectsInfoOf } from './projectsInfoStore';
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

interface PlaceEntry {
    projectId: ProjectId;
    folderId: FolderId;
    workspaceId?: string;
    read?: Read;
    head?: { branch?: string; detached?: boolean };
    /** `ProjectsInfoStore` request sequence associated with `head`. */
    headRefreshSeq: number;
    /** True while the latest refresh's `getGitHead` call for this place is still in flight. */
    headPending: boolean;
    request: number;
    /** Suppresses cached `ProjectInfo` until `projectsInfo.appliedSeq(projectId) > invalidatedAtSeq`. */
    invalidatedAtSeq?: number;
    listeners: Set<() => void>;
}

/**
 * Per-transport overlay for `useFolderGit`: reads `ProjectInfo` from the shared `ProjectsInfoStore` and layers the
 * fast `getGitHead` answer per place on top. Idle place overlays are bounded.
 */
class FolderGitStore {
    private entries = new Map<string, PlaceEntry>();
    private coalescedKeys = new Set<string>();
    private readonly projectsInfo: ProjectsInfoStore;
    private stopProjectsInfo: (() => void) | undefined;

    constructor(private readonly transport: Transport) {
        this.projectsInfo = projectsInfoOf(transport);
    }

    entry(key: string, projectId: ProjectId, folderId: FolderId, workspaceId?: string): PlaceEntry {
        let entry = this.entries.get(key);
        if (!entry) {
            entry = {
                projectId,
                folderId,
                workspaceId,
                headRefreshSeq: 0,
                headPending: false,
                request: 0,
                listeners: new Set(),
            };
            this.entries.set(key, entry);
        }
        return entry;
    }

    subscribe(
        key: string,
        projectId: ProjectId,
        folderId: FolderId,
        workspaceId: string | undefined,
        listener: () => void
    ): () => void {
        const entry = this.entry(key, projectId, folderId, workspaceId);
        entry.listeners.add(listener);
        if (!this.stopProjectsInfo) {
            this.stopProjectsInfo = this.projectsInfo.subscribe(() => this.onProjectsInfoChange());
        }
        return () => {
            entry.listeners.delete(listener);
            this.trim();
            if (this.stopProjectsInfo && !this.hasActiveListeners()) {
                this.stopProjectsInfo();
                this.stopProjectsInfo = undefined;
            }
        };
    }

    snapshot(key: string, projectId: ProjectId, folderId: FolderId, workspaceId?: string): Read | undefined {
        const entry = this.entry(key, projectId, folderId, workspaceId);
        const next = this.computeRead(entry);
        const kept = keepEqual(entry.read, next);
        if (kept !== entry.read) entry.read = kept;
        return entry.read;
    }

    invalidate(key: string, projectId: ProjectId, folderId: FolderId, workspaceId?: string) {
        const existing = this.entries.get(key);
        const entry =
            existing ??
            (this.projectsInfo.get(projectId) ? this.entry(key, projectId, folderId, workspaceId) : undefined);
        if (!entry) return;
        entry.request++;
        entry.head = undefined;
        entry.headRefreshSeq = 0;
        entry.headPending = false;
        entry.invalidatedAtSeq = this.projectsInfo.appliedSeq(projectId);
        entry.read = undefined;
        for (const listener of entry.listeners) listener();
    }

    private hasActiveListeners(): boolean {
        for (const entry of this.entries.values()) {
            if (entry.listeners.size > 0) return true;
        }
        return false;
    }

    private trim() {
        const idle = [...this.entries].filter(([, entry]) => entry.listeners.size === 0);
        for (const [key] of idle.slice(0, Math.max(0, idle.length - 8))) this.entries.delete(key);
    }

    private computeRead(entry: PlaceEntry): Read | undefined {
        const appliedSeq = this.projectsInfo.appliedSeq(entry.projectId);
        if (entry.invalidatedAtSeq !== undefined && appliedSeq > entry.invalidatedAtSeq) {
            entry.invalidatedAtSeq = undefined;
        }
        const suppressed = entry.invalidatedAtSeq !== undefined && appliedSeq <= entry.invalidatedAtSeq;
        const info = suppressed ? undefined : this.projectsInfo.get(entry.projectId);
        const folder = info?.folders.find(candidate => candidate.folderId === entry.folderId);
        const git: FolderGit | undefined = folder && {
            remoteUrl: folder.remoteUrl,
            branch: folder.branch,
            detached: folder.detached,
        };
        const foundWorkspace =
            entry.workspaceId !== undefined
                ? info?.workspaces?.find(row => row.workspaceId === entry.workspaceId)
                : undefined;
        const missing = folder?.exists === false || foundWorkspace?.exists === false;

        if (entry.head && (missing || (!entry.headPending && appliedSeq > entry.headRefreshSeq))) {
            entry.head = undefined;
        }

        const head = entry.head;
        const redundantHead =
            head !== undefined &&
            (entry.workspaceId === undefined
                ? git !== undefined && head.branch === git.branch && Boolean(head.detached) === Boolean(git.detached)
                : foundWorkspace?.exists === true &&
                  head.branch === foundWorkspace.branch &&
                  Boolean(head.detached) === Boolean(foundWorkspace.detached));
        const effectiveHead = redundantHead ? undefined : head;
        const workspaces =
            entry.workspaceId !== undefined && effectiveHead?.branch && info?.workspaces
                ? info.workspaces.map(row => (row.workspaceId === entry.workspaceId ? { ...row, exists: true } : row))
                : info?.workspaces;

        if (git === undefined && workspaces === undefined && effectiveHead === undefined) return undefined;
        return { git, workspaces, head: effectiveHead };
    }

    /** Keeps the last answer when the new one says the same, and tells the views only of what changed: they are not drawn again for a read that found nothing. */
    private syncEntry(entry: PlaceEntry) {
        const next = this.computeRead(entry);
        const kept = keepEqual(entry.read, next);
        if (kept === entry.read) return;
        entry.read = kept;
        for (const listener of entry.listeners) listener();
    }

    private onProjectsInfoChange() {
        for (const entry of this.entries.values()) {
            if (entry.listeners.size > 0) this.syncEntry(entry);
        }
    }

    refresh(
        key: string,
        projectId: ProjectId,
        folderId: FolderId,
        workspace?: WorkspaceRef,
        options?: { coalesce?: boolean }
    ) {
        const coalesce = options?.coalesce ?? true;
        if (coalesce && this.coalescedKeys.has(key)) return;

        const entry = this.entry(key, projectId, folderId, workspace?.id);
        // Move recently used places to the end of the idle eviction order.
        this.entries.delete(key);
        this.entries.set(key, entry);
        this.trim();

        this.coalescedKeys.add(key);
        queueMicrotask(() => {
            this.coalescedKeys.delete(key);
        });

        const request = ++entry.request;
        let headState: 'none' | 'pending' | 'answered' | 'failed' = 'none';
        let projectSettled = false;
        let refreshSeq = 0;

        if ((!workspace || workspace.ready) && typeof this.transport.getGitHead === 'function') {
            headState = 'pending';
            entry.headPending = true;
            void this.transport
                .getGitHead(projectId, {
                    folderId,
                    ...(workspace && { workspaceId: workspace.id }),
                })
                .then(
                    head => {
                        if (request !== entry.request || this.entries.get(key) !== entry) return;
                        headState = 'answered';
                        entry.headPending = false;
                        entry.head = keepEqual(entry.head, head.branch ? head : undefined);
                        entry.headRefreshSeq = refreshSeq;
                        this.syncEntry(entry);
                    },
                    () => {
                        if (request !== entry.request || this.entries.get(key) !== entry) return;
                        headState = 'failed';
                        entry.headPending = false;
                        if (projectSettled) {
                            entry.head = undefined;
                            this.syncEntry(entry);
                        }
                    }
                );
        } else {
            entry.headPending = false;
        }

        const projectPromise = this.projectsInfo.refreshProject(projectId, options);
        refreshSeq = this.projectsInfo.latestRequestSeq(projectId);
        void projectPromise.then(result => {
            if (!result.ok) return;
            if (request !== entry.request || this.entries.get(key) !== entry) return;
            projectSettled = true;
            if (headState === 'none' || headState === 'failed') {
                entry.head = undefined;
            }
            this.syncEntry(entry);
        });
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
    const workspaceId = workspace?.id;
    const subscribe = useCallback(
        (listener: () => void) => store.subscribe(key, projectId, folderId, workspaceId, listener),
        [store, key, projectId, folderId, workspaceId]
    );
    const snapshot = useCallback(
        () => store.snapshot(key, projectId, folderId, workspaceId),
        [store, key, projectId, folderId, workspaceId]
    );
    const current = useSyncExternalStore(subscribe, snapshot);

    useEffect(() => {
        if (!enabled) return;
        const readGit = (coalesce: boolean) => store.refresh(key, projectId, folderId, workspace, { coalesce });
        const onEvent = () => readGit(true);
        const onRefresh = (changedProject: ProjectId, changedFolder: FolderId) => {
            if (changedProject === projectId && changedFolder === folderId) readGit(true);
        };

        if (workspace && !workspace.ready) {
            store.invalidate(
                JSON.stringify([projectId, folderId, workspace.id, true]),
                projectId,
                folderId,
                workspace.id
            );
        }
        readGit(false);
        window.addEventListener('focus', onEvent);
        listeners.add(onRefresh);
        return () => {
            window.removeEventListener('focus', onEvent);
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
