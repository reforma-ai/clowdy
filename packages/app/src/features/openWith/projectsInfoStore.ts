import { keepEqual } from '../changes/keepEqual';

import type { ProjectId, ProjectInfo } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

export interface RefreshProjectOptions {
    /**
     * Reuse a request started earlier in the same synchronous turn (e.g. when multiple views react to the same `focus`
     * or `onFolderGitRefresh` event). Sequential events in later turns still trigger fresh requests. Defaults to `true`.
     */
    coalesce?: boolean;
}

export type RefreshProjectResult = { ok: true; applied: boolean; info: ProjectInfo | undefined } | { ok: false };

const keepKnown = (previous: ProjectInfo | undefined, next: ProjectInfo): ProjectInfo =>
    previous ? keepEqual(previous, next) : next;

/**
 * Single client-side cache of `ProjectInfo` per daemon `Transport`.
 *
 * Shared by `useFolderGit`, `useProjectsInfo`, and `useEnrolledBindingsData` (`infoByDaemon`) so any refresh updates
 * every reader on that transport. Preserves object and `Map` identity via `keepEqual` so unchanged daemon answers do
 * not cause views to re-render.
 */
export class ProjectsInfoStore {
    private items = new Map<ProjectId, ProjectInfo>();
    private listeners = new Set<() => void>();
    private sequence = 0;
    private allRequest = 0;
    private projectRequest = new Map<ProjectId, number>();
    private projectApplied = new Map<ProjectId, number>();
    private coalescedProject = new Map<ProjectId, Promise<RefreshProjectResult>>();
    private coalescedAll: Promise<boolean> | undefined;

    constructor(private readonly transport: Transport) {}

    get(projectId: ProjectId): ProjectInfo | undefined {
        return this.items.get(projectId);
    }

    snapshotMap(): ReadonlyMap<ProjectId, ProjectInfo> {
        return this.items;
    }

    /** Sequence number of the latest refresh started for `projectId` (via `refreshProject` or `refreshAll`). */
    latestRequestSeq(projectId: ProjectId): number {
        return Math.max(this.allRequest, this.projectRequest.get(projectId) ?? 0);
    }

    /** Sequence number of the latest response applied for `projectId`. */
    appliedSeq(projectId: ProjectId): number {
        return this.projectApplied.get(projectId) ?? 0;
    }

    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    refreshProject(projectId: ProjectId, options?: RefreshProjectOptions): Promise<RefreshProjectResult> {
        const coalesce = options?.coalesce ?? true;
        if (coalesce) {
            const scheduled = this.coalescedProject.get(projectId);
            if (scheduled) return scheduled;
        }

        const request = ++this.sequence;
        this.projectRequest.set(projectId, request);
        const promise: Promise<RefreshProjectResult> = this.transport.getProjectsInfo(projectId).then(
            infos => {
                if (
                    request < this.allRequest ||
                    this.projectRequest.get(projectId) !== request ||
                    request < (this.projectApplied.get(projectId) ?? 0)
                ) {
                    return { ok: true, applied: false, info: this.items.get(projectId) };
                }
                const entry = infos.find(candidate => candidate.projectId === projectId);
                this.projectApplied.set(projectId, request);
                this.applyProject(projectId, entry);
                return { ok: true, applied: true, info: this.items.get(projectId) };
            },
            () => ({ ok: false })
        );

        this.coalescedProject.set(projectId, promise);
        queueMicrotask(() => {
            if (this.coalescedProject.get(projectId) === promise) {
                this.coalescedProject.delete(projectId);
            }
        });

        return promise;
    }

    refreshAll(options?: RefreshProjectOptions): Promise<boolean> {
        const coalesce = options?.coalesce ?? true;
        if (coalesce && this.coalescedAll) return this.coalescedAll;

        const request = ++this.sequence;
        this.allRequest = request;
        const promise = this.transport.getProjectsInfo().then(
            entries => {
                if (request !== this.allRequest) return true;
                this.applyAll(entries, request);
                return true;
            },
            () => false
        );

        this.coalescedAll = promise;
        queueMicrotask(() => {
            if (this.coalescedAll === promise) {
                this.coalescedAll = undefined;
            }
        });

        return promise;
    }

    private applyProject(projectId: ProjectId, entry: ProjectInfo | undefined) {
        const previous = this.items.get(projectId);
        if (!entry) {
            if (!this.items.has(projectId)) return;
            const next = new Map(this.items);
            next.delete(projectId);
            this.items = next;
            this.notify();
            return;
        }
        const kept = keepKnown(previous, entry);
        if (previous === kept) return;
        const next = new Map(this.items);
        next.set(projectId, kept);
        this.items = next;
        this.notify();
    }

    private applyAll(entries: ProjectInfo[], request: number) {
        const next = new Map<ProjectId, ProjectInfo>();
        for (const entry of entries) {
            const applied = this.projectApplied.get(entry.projectId) ?? 0;
            if (applied > request) {
                const existing = this.items.get(entry.projectId);
                if (existing) next.set(entry.projectId, existing);
            } else {
                next.set(entry.projectId, keepKnown(this.items.get(entry.projectId), entry));
                this.projectApplied.set(entry.projectId, request);
            }
        }
        for (const [projectId, value] of this.items) {
            if (!next.has(projectId) && (this.projectApplied.get(projectId) ?? 0) > request) {
                next.set(projectId, value);
            }
        }
        const same = next.size === this.items.size && [...next].every(([id, value]) => this.items.get(id) === value);
        if (same) return;
        this.items = next;
        this.notify();
    }

    private notify() {
        for (const listener of this.listeners) listener();
    }
}

const stores = new WeakMap<Transport, ProjectsInfoStore>();

export function projectsInfoOf(transport: Transport): ProjectsInfoStore {
    let store = stores.get(transport);
    if (!store) {
        store = new ProjectsInfoStore(transport);
        stores.set(transport, store);
    }
    return store;
}
