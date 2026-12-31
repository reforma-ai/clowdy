import { observable, runInAction } from 'mobx';

import { TransportError } from '../../daemon/transport';
import { nextGitReadSeq } from '../changes/gitFacts';
import { keepEqual } from '../changes/keepEqual';

import type { FolderGit, FolderId, FolderWorktrees, GitWorktree, ProjectId, ProjectSnapshot } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

type Listener = () => void;
interface Entry<T> {
    value: T;
    version: number;
    listeners: Set<Listener>;
    worktrees?: GitWorktree[];
    worktreesVersion?: number;
    foldersOk?: boolean;
}

/** Window-lifetime answers, separated by daemon and place. Later requests supersede earlier ones. */
class Cache<T> {
    private entries = new Map<string, Entry<T>>();
    constructor(private initial: () => T) {}

    entry(key: string): Entry<T> {
        let entry = this.entries.get(key);
        if (!entry) {
            entry = { value: this.initial(), version: 0, listeners: new Set() };
            this.entries.set(key, entry);
        }
        return entry;
    }

    subscribe(key: string, listener: Listener): () => void {
        const entry = this.entry(key);
        entry.listeners.add(listener);
        return () => {
            entry.listeners.delete(listener);
            const idle = [...this.entries].filter(([, item]) => item.listeners.size === 0);
            for (const [old] of idle.slice(0, Math.max(0, idle.length - 32))) this.entries.delete(old);
        };
    }

    set(entry: Entry<T>, value: T) {
        entry.value = value;
        for (const listener of entry.listeners) listener();
    }

    /** Like `set`, but an answer that says what the entry already says leaves the entry as it was and wakes nobody. */
    replace(entry: Entry<T>, value: T) {
        const kept = keepEqual(entry.value, value);

        if (kept !== entry.value) this.set(entry, kept);
    }

    current(key: string, entry: Entry<T>, version: number): boolean {
        return this.entries.get(key) === entry && entry.version === version;
    }
}

export type RepositoryRead =
    | { status: 'loading'; worktrees?: GitWorktree[] }
    | { status: 'failed'; reason: string; gitNotInstalled?: true }
    | { status: 'ready'; git: FolderGit };

export interface WorktreesRead {
    folders?: FolderWorktrees[];
    snapshot?: ProjectSnapshot;
    failed: boolean;
    refreshing: boolean;
    worktreesSeq: number;
}

export class WorktreeCache {
    readonly repositories = new Cache<RepositoryRead>(() => ({ status: 'loading' }));
    readonly projects = new Cache<WorktreesRead>(() => ({ failed: false, refreshing: false, worktreesSeq: 0 }));
    private readonly projectSeqs = observable.map<ProjectId, number>(undefined, { deep: false });
    private scheduledProjects = new Map<ProjectId, Promise<boolean>>();
    private activeProjects = new Map<ProjectId, Promise<boolean>>();
    /** How many views of each project use the chats of the listing (`wantSnapshot`). */
    private snapshotUsers = new Map<ProjectId, number>();
    private sequence = 0;
    constructor(private transport: Transport) {}

    /** Monotonic sequence of the last successful `getProjectWorktrees` read for `projectId` (0 until one succeeds). */
    projectSeq(projectId: ProjectId): number {
        return this.projectSeqs.get(projectId) ?? 0;
    }

    /** Resets a folder's cached git read to `loading` and supersedes any in-flight read (for example after cloning into it). */
    invalidateRepository(projectId: ProjectId, folderId: FolderId): void {
        const key = JSON.stringify([projectId, folderId]);
        const entry = this.repositories.entry(key);
        entry.version++;
        this.repositories.set(entry, { status: 'loading' });
    }

    async repository(projectId: ProjectId, folderId: FolderId) {
        const key = JSON.stringify([projectId, folderId]);
        const entry = this.repositories.entry(key);
        const version = ++entry.version;
        const sequence = ++this.sequence;
        try {
            const git = await this.transport.getFolderGit(projectId, folderId);
            if (!this.repositories.current(key, entry, version)) return;
            if (git.isRepository) {
                if (sequence >= (entry.worktreesVersion ?? 0)) {
                    entry.worktrees = keepEqual(entry.worktrees, git.worktrees);
                    entry.worktreesVersion = sequence;
                }
                this.repositories.replace(entry, {
                    status: 'ready',
                    git: { ...git, worktrees: entry.worktrees ?? git.worktrees },
                });
            } else this.repositories.replace(entry, { status: 'ready', git });
        } catch (error) {
            const unavailable = error instanceof TransportError && error.status === 503 ? error : undefined;
            const details = unavailable?.details as { reason?: string } | undefined;
            const gitNotInstalled = details?.reason === 'git_not_installed';
            if (!this.repositories.current(key, entry, version) || (entry.value.status === 'ready' && !gitNotInstalled))
                return;
            this.repositories.replace(entry, {
                status: 'failed',
                reason: unavailable?.message ?? '',
                ...(gitNotInstalled && { gitNotInstalled: true }),
            });
        }
    }

    /**
     * Reads of the project's listing take its snapshot too while a view that uses it (Manage worktrees) is shown; the sidebar's own reads, asked at every focus, leave out
     * those megabytes. Gives back what ends the use.
     */
    wantSnapshot(projectId: ProjectId): () => void {
        this.snapshotUsers.set(projectId, (this.snapshotUsers.get(projectId) ?? 0) + 1);

        return () => {
            const users = (this.snapshotUsers.get(projectId) ?? 1) - 1;

            if (users > 0) this.snapshotUsers.set(projectId, users);
            else this.snapshotUsers.delete(projectId);
        };
    }

    project(projectId: ProjectId): Promise<boolean> {
        const scheduled = this.scheduledProjects.get(projectId);
        if (scheduled) return scheduled;
        const entry = this.projects.entry(projectId);
        const version = ++entry.version;
        const sequence = ++this.sequence;
        this.projects.set(entry, { ...entry.value, refreshing: true });
        // Several views react to the same mount, focus or change event. Start one read for that event;
        // a later event still starts a newer read, even while this one is in flight.
        const result = Promise.resolve().then(async () => {
            this.scheduledProjects.delete(projectId);
            const settled = await this.readProject(projectId, entry, version, sequence);
            if (this.activeProjects.get(projectId) === result) this.activeProjects.delete(projectId);
            if (settled !== undefined) return settled;
            const active = this.activeProjects.get(projectId);
            return active ? active : (entry.foldersOk ?? false);
        });
        this.scheduledProjects.set(projectId, result);
        this.activeProjects.set(projectId, result);
        return result;
    }

    private async readProject(
        projectId: ProjectId,
        entry: Entry<WorktreesRead>,
        version: number,
        sequence: number
    ): Promise<boolean | undefined> {
        const readSeq = nextGitReadSeq(this.transport);
        const withSnapshot = this.snapshotUsers.has(projectId);
        const [folders, snapshot] = await Promise.allSettled([
            this.transport.getProjectWorktrees(projectId),
            withSnapshot ? this.transport.getProjectSnapshot(projectId) : Promise.resolve(undefined),
        ]);
        if (!this.projects.current(projectId, entry, version)) return undefined;
        if (folders.status === 'fulfilled') {
            for (const folder of folders.value) {
                if (!folder.isRepository) continue;
                const key = JSON.stringify([projectId, folder.folderId]);
                const repository = this.repositories.entry(key);
                if (sequence < (repository.worktreesVersion ?? 0)) continue;
                const listed = folder.worktrees
                    .filter(row => !row.missing)
                    .map(row => ({
                        path: row.path,
                        ...(row.branch !== undefined && { branch: row.branch }),
                        head: row.head,
                        main: row.main,
                        dirty: row.changes > 0,
                    }));
                const worktrees = repository.worktrees ? keepEqual(repository.worktrees, listed) : listed;
                repository.worktrees = worktrees;
                repository.worktreesVersion = sequence;
                const read = repository.value;
                if (read.status === 'loading') this.repositories.replace(repository, { status: 'loading', worktrees });
                else if (read.status === 'ready' && read.git.isRepository)
                    this.repositories.replace(repository, { status: 'ready', git: { ...read.git, worktrees } });
            }
        }
        // The daemon answers with the same listing in new objects: what did not change stays the object it was, so a view of the folders is not drawn again for a read that found nothing.
        const known = entry.value;
        const ok = folders.status === 'fulfilled';
        entry.foldersOk = ok;
        const worktreesSeq = ok ? readSeq : known.worktreesSeq;
        if (ok) {
            runInAction(() => {
                this.projectSeqs.set(projectId, readSeq);
            });
        }
        this.projects.set(entry, {
            folders: ok ? keepEqual(known.folders, folders.value) : known.folders,
            // A read without the snapshot drops the one kept: a view that starts to use it waits for one read with it, never acts on an old one.
            snapshot:
                snapshot.status === 'fulfilled'
                    ? snapshot.value && keepEqual(known.snapshot, snapshot.value)
                    : known.snapshot,
            failed: !ok || snapshot.status === 'rejected',
            refreshing: false,
            worktreesSeq,
        });
        return ok;
    }
}

const caches = new WeakMap<Transport, WorktreeCache>();
export function worktreeCache(transport: Transport): WorktreeCache {
    let cache = caches.get(transport);
    if (!cache) {
        cache = new WorktreeCache(transport);
        caches.set(transport, cache);
    }
    return cache;
}
