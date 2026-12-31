import { deleteOriginBranch } from '../commands/originBranch';
import { readGitAutoSync, readSweptAt, readWorktreeCleanupDelay } from '../db/appSettings';
import { getChat, runsOfChat } from '../db/chats';
import { listProjects } from '../db/projects';
import { chatsOfWorkspace, listWorkspacesOfProject } from '../db/workspaces';
import { clockIsBelieved } from '../domain/archiveRetention';
import { idleArchivedWorktree, removeWorktree } from '../domain/workspaceRemoval';
import { placeOf } from '../domain/workspaces';
import { CommandError } from '../errors';
import { isBelow } from '../fs/paths';

import type { WorktreeCleanupDelay } from '@clowdy/protocol';
import type { Services } from '../commands/context';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

const DELAY_MS: Record<Exclude<WorktreeCleanupDelay, 'off'>, number> = {
    '1h': HOUR_MS,
    '12h': 12 * HOUR_MS,
    '1d': DAY_MS,
    '3d': 3 * DAY_MS,
    '7d': 7 * DAY_MS,
};

export interface WorktreeCleanupOptions {
    now?: () => number;
    firstDelayMs?: number;
    intervalMs?: number;
}

/**
 * Reclaims clean, integrated Clowdy worktrees (chat-created and standalone) once idle past the configured delay,
 * deleting the integrated local branch and (when Source Control Sync is enabled) its matching `origin` branch.
 */
export class WorktreeCleanup {
    #timer: ReturnType<typeof setTimeout> | undefined;
    #running: Promise<void> | undefined;
    #started = false;
    readonly #stopper = new AbortController();

    constructor(
        private readonly services: Services,
        private readonly options: WorktreeCleanupOptions = {}
    ) {}

    start(): void {
        // Normally reclaim eligible worktrees before archive retention purges their records.
        // The two maintenance jobs remain independent: retention never waits for Git.
        this.#started = true;
        this.#schedule(this.options.firstDelayMs ?? 30_000);
    }

    /** Reschedules background cleanup when the user changes the idle delay setting. */
    reconfigure(): void {
        if (!this.#started || this.#stopper.signal.aborted) return;
        clearTimeout(this.#timer);
        this.#timer = undefined;
        const delay = this.#readDelay();
        if (delay === 'off') return;
        this.#schedule(this.options.firstDelayMs ?? 5_000);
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

    #readDelay(): WorktreeCleanupDelay {
        try {
            return readWorktreeCleanupDelay(this.services.store.db);
        } catch {
            return 'off';
        }
    }

    #nextIntervalMs(delay: WorktreeCleanupDelay): number {
        if (this.options.intervalMs !== undefined) return this.options.intervalMs;
        return delay === '1h' ? 15 * 60_000 : HOUR_MS;
    }

    #schedule(ms: number): void {
        if (this.#stopper.signal.aborted) return;
        const delay = this.#readDelay();
        if (delay === 'off') return;
        this.#timer = setTimeout(() => {
            void this.sweep()
                .catch(error => console.warn('[clowdy] Worktree cleanup failed:', error))
                .finally(() => {
                    const current = this.#readDelay();
                    if (current !== 'off') this.#schedule(this.#nextIntervalMs(current));
                });
        }, ms);
        this.#timer.unref?.();
    }

    async #sweep(): Promise<void> {
        const { store, config, attachments, terminals, pullRequests, driver } = this.services;
        const cutoffOf = (): number | undefined => {
            const delay = this.#readDelay();
            if (delay === 'off') return undefined;
            const now = (this.options.now ?? Date.now)();
            if (!clockIsBelieved(store.db, now, readSweptAt(store.db))) return undefined;
            return now - DELAY_MS[delay];
        };
        const deleteOriginOf = (): boolean => {
            try {
                return readGitAutoSync(store.db);
            } catch {
                return false;
            }
        };

        if (cutoffOf() === undefined) return;

        for (const project of listProjects(store.db)) {
            for (const record of listWorkspacesOfProject(store.db, project.id)) {
                if (this.#stopper.signal.aborted) return;
                const cutoff = cutoffOf();
                if (cutoff === undefined) return;
                if (!idleArchivedWorktree(store, record, cutoff)) continue;
                const closing = chatsOfWorkspace(store.db, record.id)
                    .filter(chatId => getChat(store.db, chatId)?.sideChat === true)
                    .flatMap(chatId => runsOfChat(store.db, chatId))
                    .map(run => driver.closeIdleSession(run.id))
                    .filter(each => each !== undefined);
                if (closing.length > 0) await Promise.all(closing);
                if (this.#stopper.signal.aborted) return;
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
                    const removed = await removeWorktree(
                        store,
                        config,
                        project,
                        { folderId: record.folderId, path: record.path, deleteBranch: true, tidy: true },
                        attachments,
                        {
                            idleCleanup: {
                                workspaceId: record.id,
                                cutoffOf,
                                inUse,
                                signal: this.#stopper.signal,
                                services: { pullRequests },
                                deleteOriginOf,
                            },
                        }
                    );
                    if (removed.origin && !this.#stopper.signal.aborted && deleteOriginOf()) {
                        const warning = await deleteOriginBranch(
                            this.services,
                            project.id,
                            removed.origin,
                            'worktree-cleanup'
                        );
                        if (warning) console.warn('[clowdy] Worktree cleanup origin branch:', warning);
                    }
                } catch (error) {
                    // Dirty, unmerged, busy, missing or otherwise ineligible trees remain untouched and can be retried later.
                    if (!this.#stopper.signal.aborted && !(error instanceof CommandError))
                        console.warn('[clowdy] Worktree cleanup failed:', error);
                }
            }
        }
    }
}
