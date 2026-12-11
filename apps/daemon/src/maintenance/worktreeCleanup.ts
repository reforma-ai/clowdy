import { readSweptAt } from '../db/appSettings';
import { listProjects } from '../db/projects';
import { listWorkspacesOfProject } from '../db/workspaces';
import { clockIsBelieved } from '../domain/archiveRetention';
import { idleArchivedWorktree, removeWorktree } from '../domain/workspaceRemoval';
import { placeOf } from '../domain/workspaces';
import { CommandError } from '../errors';
import { isBelow } from '../fs/paths';

import type { Services } from '../commands/context';

const idleAfter = 12 * 60 * 60_000;

export interface WorktreeCleanupOptions {
    now?: () => number;
    firstDelayMs?: number;
    intervalMs?: number;
}

/** Reclaims only merged checkouts of long-archived chats, through the same guarded removal as Tidy up. */
export class WorktreeCleanup {
    #timer: ReturnType<typeof setTimeout> | undefined;
    #running: Promise<void> | undefined;
    readonly #stopper = new AbortController();

    constructor(
        private readonly services: Services,
        private readonly options: WorktreeCleanupOptions = {}
    ) {}

    start(): void {
        // Normally reclaim eligible worktrees before archive retention purges their records.
        // The two maintenance jobs remain independent: retention never waits for Git.
        this.#schedule(this.options.firstDelayMs ?? 30_000);
    }

    async stop(): Promise<void> {
        this.#stopper.abort();
        clearTimeout(this.#timer);
        await this.#running?.catch(() => undefined);
    }

    sweep(): Promise<void> {
        return (this.#running ??= this.#sweep().finally(() => {
            this.#running = undefined;
        }));
    }

    #schedule(ms: number): void {
        if (this.#stopper.signal.aborted) return;
        this.#timer = setTimeout(() => {
            void this.sweep()
                .catch(error => console.warn('[clowdy] Worktree cleanup failed:', error))
                .finally(() => {
                    this.#schedule(this.options.intervalMs ?? 15 * 60_000);
                });
        }, ms);
        this.#timer.unref?.();
    }

    async #sweep(): Promise<void> {
        const { store, config, attachments, terminals } = this.services;
        const now = (this.options.now ?? Date.now)();
        if (!clockIsBelieved(store.db, now, readSweptAt(store.db))) return;
        const cutoff = now - idleAfter;
        for (const project of listProjects(store.db)) {
            for (const record of listWorkspacesOfProject(store.db, project.id)) {
                if (this.#stopper.signal.aborted) return;
                if (!idleArchivedWorktree(store, record, cutoff)) continue;
                const inUse = () =>
                    terminals
                        .list()
                        .some(
                            terminal =>
                                terminal.state === 'running' &&
                                (terminal.workspaceId === record.id ||
                                    isBelow(placeOf(record.path), placeOf(terminal.cwd), { allowSelf: true }))
                        );
                try {
                    await removeWorktree(
                        store,
                        config,
                        project,
                        { folderId: record.folderId, path: record.path, tidy: true },
                        attachments,
                        {
                            idleCleanup: { workspaceId: record.id, cutoff, inUse, signal: this.#stopper.signal },
                        }
                    );
                } catch (error) {
                    // Dirty, unmerged, busy, missing or otherwise ineligible trees remain untouched and can be retried later.
                    if (!this.#stopper.signal.aborted && !(error instanceof CommandError))
                        console.warn('[clowdy] Worktree cleanup failed:', error);
                }
            }
        }
    }
}
