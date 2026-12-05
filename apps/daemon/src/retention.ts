import { join } from 'node:path';

import { cancelWorkflowsOfTrees } from './commands/chat';
import { eventsNeedPurge, readArchiveRetention, setEventsNeedPurge, writeArchiveRetention } from './db/appSettings';
import { getChat } from './db/chats';
import {
    countExpiredChats,
    cutoffOf,
    deleteStreamRows,
    type ExpiredTree,
    expiredArchivedTrees,
    purgeOrphanEvents,
    runIdsOfChats,
    streamRowsOf,
} from './domain/archiveRetention';
import { deleteChat } from './domain/chats';
import { reserveRemoval } from './domain/workspaces';
import { CommandError } from './errors';

import type { ArchiveRetention } from '@clowdy/protocol';
import type { Services } from './commands/context';
import type { Store } from './store';

/** The time and the timers a sweep runs on: tests give it a clock they move by hand. */
export interface RetentionClock {
    now(): number;
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}

/** How long one window of the event log may take, which its size is adjusted to. */
const WINDOW_TARGET_MS = 30;

/** The pause between two steps: as long as the step took, so a sweep leaves the loop to everything else for about half of the time. */
const pauseFor = (busyMs: number): Promise<void> =>
    new Promise(resolve => (busyMs >= 2 ? setTimeout(resolve, Math.min(busyMs, 250)) : setImmediate(resolve)));

/** Timers that never keep the process (or a test run) alive. */
const systemClock: RetentionClock = {
    now: () => Date.now(),
    setTimeout: (callback, ms) => {
        const handle = setTimeout(callback, ms);

        handle.unref?.();

        return handle;
    },
    clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface ArchiveRetentionOptions {
    clock?: RetentionClock;
    /** The first sweep after `start`: the daemon has other work to do while it starts. */
    firstDelayMs?: number;
    /** Between sweeps that found nothing more to do. */
    intervalMs?: number;
    /** After a sweep that stopped at its cap: the next batch of a backlog comes soon, not an interval later. */
    backlogDelayMs?: number;
    /** After the person picks a value: the sweep starts a moment later, not inside the request that stored it. */
    changedDelayMs?: number;
    /** The most chats (threads included) one sweep deletes. The root being deleted when the cap is reached is finished, so a tree may take it over. */
    batchChats?: number;
    /** Lets the event loop run between two steps, told how long the step took: the default waits as long as that (at most a quarter of a second), so a sweep never takes more than about half of the loop. */
    yieldToLoop?: (busyMs: number) => Promise<void>;
    /** A tree with more stream rows than this is emptied in `chunkRows` pieces before it is deleted: one delete of a very large chat would hold the loop for hundreds of milliseconds. */
    heavyRows?: number;
    chunkRows?: number;
    /** One line for the daemon's log, never the content of a chat. */
    log?: (line: string) => void;
}

export interface SweepResult {
    /** Chats deleted, the threads of a deleted chat included. */
    chats: number;
    /** Trees refused or failed this sweep, which the next sweep of the series leaves alone and the next one after that tries again. */
    failed: number;
    /** The sweep stopped at its cap: more may be eligible, and the next batch is not an interval away. */
    more: boolean;
}

/**
 * Deletes the archived chats that have been archived longer than the person chose (`readArchiveRetention`), for good and with everything stored for them: each tree goes
 * through `cancelWorkflowsOfTrees` and `deleteChat`, which `chat.delete` does without `removeWorkspace`, so a worktree, its branch and the files of a project folder stay.
 *
 * The first sweep comes `firstDelayMs` after the daemon starts, then one every `intervalMs`, one soon after the person picks a value that deletes, and, while a sweep
 * stops at its cap, the next batch after `backlogDelayMs` until nothing eligible is left. A sweep deletes one tree at a time and lets the event loop run in between;
 * it asks again, in the very tick of the delete, whether the tree still is eligible, since a person may have brought the chat back while the sweep waited.
 */
export class ArchiveRetentionService {
    readonly #store: Store;
    readonly #services: () => Services;
    readonly #clock: RetentionClock;
    readonly #firstDelayMs: number;
    readonly #intervalMs: number;
    readonly #backlogDelayMs: number;
    readonly #changedDelayMs: number;
    readonly #batchChats: number;
    readonly #yield: (busyMs: number) => Promise<void>;
    readonly #heavyRows: number;
    readonly #chunkRows: number;
    readonly #log: (line: string) => void;
    /** The roots that failed during the current series of batches: a sweep that fails on one tree must not take every batch of the backlog. */
    readonly #failed = new Set<string>();
    #timer: unknown;
    #running: Promise<SweepResult> | undefined;
    #rerun = false;
    #stopped = false;

    constructor(store: Store, services: () => Services, options: ArchiveRetentionOptions = {}) {
        this.#store = store;
        this.#services = services;
        this.#clock = options.clock ?? systemClock;
        this.#firstDelayMs = options.firstDelayMs ?? 60_000;
        this.#intervalMs = options.intervalMs ?? 60 * 60_000;
        this.#backlogDelayMs = options.backlogDelayMs ?? 20_000;
        this.#changedDelayMs = options.changedDelayMs ?? 1_000;
        this.#batchChats = options.batchChats ?? 100;
        this.#yield = options.yieldToLoop ?? pauseFor;
        this.#heavyRows = options.heavyRows ?? 20_000;
        this.#chunkRows = options.chunkRows ?? 3_000;
        this.#log = options.log ?? (line => console.warn(line));
    }

    start(): void {
        this.#schedule(this.#firstDelayMs);
    }

    /** Ends the timers and waits for the sweep that is running to stop: the store closes next. */
    async stop(): Promise<void> {
        this.#stopped = true;
        this.#cancelTimer();
        await this.#running?.catch(() => undefined);
    }

    /** The stored choice, or the default while there is none. */
    value(): ArchiveRetention {
        return readArchiveRetention(this.#store.db);
    }

    /** Stores the person's choice and, unless it is `never`, starts a sweep soon. */
    set(value: unknown): ArchiveRetention {
        const stored = writeArchiveRetention(this.#store.db, value);

        if (stored !== 'never') {
            if (this.#running) {
                this.#rerun = true;
            } else {
                this.#schedule(this.#changedDelayMs);
            }
        }

        return stored;
    }

    /** How many chats, threads included, a sweep with `value` would delete now. Nothing is deleted. */
    preview(value: ArchiveRetention): number {
        return value === 'never' ? 0 : countExpiredChats(this.#store.db, cutoffOf(this.#clock.now(), value));
    }

    /** Resolves once no sweep is running. */
    async idle(): Promise<void> {
        while (this.#running) {
            await this.#running.catch(() => undefined);
        }
    }

    /** One batch. A call while one runs gets that one's result. */
    sweep(): Promise<SweepResult> {
        if (this.#running) {
            return this.#running;
        }

        const running = this.#sweep().finally(() => {
            if (this.#running === running) this.#running = undefined;
        });

        this.#running = running;

        return running;
    }

    #schedule(ms: number): void {
        if (this.#stopped) {
            return;
        }

        this.#cancelTimer();
        this.#timer = this.#clock.setTimeout(() => void this.#tick(), ms);
    }

    #cancelTimer(): void {
        if (this.#timer !== undefined) {
            this.#clock.clearTimeout(this.#timer);
            this.#timer = undefined;
        }
    }

    async #tick(): Promise<void> {
        this.#timer = undefined;

        let result: SweepResult = { chats: 0, failed: 0, more: false };

        try {
            result = await this.sweep();
        } catch (error) {
            this.#log(`[clowdy] sweeping archived chats failed: ${reasonOf(error)}`);
        }

        if (this.#rerun) {
            this.#rerun = false;
            this.#schedule(this.#changedDelayMs);
        } else {
            this.#schedule(result.more ? this.#backlogDelayMs : this.#intervalMs);
        }
    }

    async #sweep(): Promise<SweepResult> {
        const result: SweepResult = { chats: 0, failed: 0, more: false };
        const days = this.#days();

        if (days === 'never') {
            this.#failed.clear();

            return result;
        }

        const room = this.#batchChats + this.#failed.size;
        const plan = expiredArchivedTrees(this.#store.db, cutoffOf(this.#clock.now(), days), {
            limit: room,
            skip: this.#failed,
        });

        for (const [index, tree] of plan.entries()) {
            if (this.#stopped) {
                return result;
            }

            if (result.chats >= this.#batchChats) {
                result.more = true;
                break;
            }

            if (this.#days() === 'never') {
                break;
            }

            const began = performance.now();

            try {
                result.chats += await this.#delete(tree);
            } catch (error) {
                this.#failed.add(tree.rootId);
                result.failed += 1;
                this.#log(`[clowdy] archived chat ${tree.rootId} was not deleted: ${reasonOf(error)}`);
            }

            if (index < plan.length - 1) {
                await this.#yield(performance.now() - began);
            }
        }

        // A plan as long as the room it was asked for may have left trees behind.
        result.more ||= plan.length >= room;

        if (!result.more) {
            this.#failed.clear();
        }

        if (result.chats > 0) {
            setEventsNeedPurge(this.#store.db, true);
            this.#log(`[clowdy] deleted ${result.chats} archived chats${result.more ? ', more to go' : ''}`);
        }

        // Once the backlog is gone, one pass over the event log takes what the deleted chats left in it.
        if (!result.more && !this.#stopped && this.#days() !== 'never') {
            await this.#purgeEvents();
        }

        return result;
    }

    /** The choice in force, read again at every delete: a person who picks Never stops the sweep at the next one. A value that cannot be read deletes nothing. */
    #days(): ArchiveRetention {
        try {
            return readArchiveRetention(this.#store.db);
        } catch (error) {
            this.#log(`[clowdy] archive retention could not be read: ${reasonOf(error)}`);

            return 'never';
        }
    }

    /**
     * Deletes a tree. One with many stream rows is emptied in pieces first, the event loop let in after each, since one delete of it would hold the loop for hundreds
     * of milliseconds. While that goes on the tree is reserved as a removal is (`reserveRemoval`), so a person who brings the chat back or writes to it is told it is being
     * removed, and never finds it with half of its stream gone. Returns how many chats went.
     */
    async #delete(tree: ExpiredTree): Promise<number> {
        const store = this.#store;
        // The tree as it is now: the plan was made before the sweep let the loop in for other trees, and a thread may have been moved out of this one or brought back since.
        const current = this.#eligible(tree.rootId);

        if (!current) {
            return 0;
        }

        const runIds = runIdsOfChats(store.db, current.chatIds);

        if (runIds.length === 0 || streamRowsOf(store.db, runIds) <= this.#heavyRows) {
            return this.#deleteTree(tree.rootId);
        }

        const projectId = getChat(store.db, tree.rootId)?.projectId;

        if (projectId === undefined) {
            return 0;
        }

        const reserved = join(this.#services().config.dataDir, 'archive-retention', tree.rootId);
        const release = reserveRemoval(store, projectId, reserved, new Set(current.chatIds));

        try {
            for (;;) {
                if (this.#stopped) {
                    return 0;
                }

                const began = performance.now();
                // The runs are those of the tree at this very moment, read in the transaction that deletes their rows: only what the tree holds now is emptied.
                const gone = store.tx(() => {
                    const fresh = this.#eligible(tree.rootId);

                    return fresh
                        ? deleteStreamRows(store.db, runIdsOfChats(store.db, fresh.chatIds), this.#chunkRows)
                        : -1;
                });

                if (gone < 0) {
                    return 0;
                }

                if (gone === 0) {
                    break;
                }

                await this.#yield(performance.now() - began);
            }
        } finally {
            // In the same tick as the delete below: nothing may ask for the chat between the two.
            release();
        }

        return this.#deleteTree(tree.rootId);
    }

    /** Whether the tree is eligible at this moment, by the choice in force now. */
    #eligible(rootId: string): ExpiredTree | undefined {
        const days = this.#days();

        return days === 'never'
            ? undefined
            : expiredArchivedTrees(this.#store.db, cutoffOf(this.#clock.now(), days), { only: rootId })[0];
    }

    /** Deletes the tree if it is still eligible at this moment: nothing runs between the check and the delete. Returns how many chats went. */
    #deleteTree(rootId: string): number {
        const services = this.#services();

        return this.#store.tx(() => {
            const fresh = this.#eligible(rootId);

            if (!fresh) {
                return 0;
            }

            cancelWorkflowsOfTrees(services, [rootId], 'The chat that started the workflow was deleted');
            deleteChat(this.#store, rootId, services.attachments);

            return fresh.chatIds.length;
        });
    }

    /** Walks the event log in windows and deletes the events of chats and runs that are gone. A restart in the middle leaves the mark, and the first sweep after it goes on. */
    async #purgeEvents(): Promise<void> {
        const { db } = this.#store;

        if (!eventsNeedPurge(db)) {
            return;
        }

        let from = 0;
        let rows = 1000;
        let removed = 0;

        for (;;) {
            if (this.#stopped) {
                return;
            }

            const began = performance.now();
            const window = purgeOrphanEvents(db, from, rows);
            const busy = performance.now() - began;

            removed += window.deleted;
            from = window.next;

            if (window.done) {
                break;
            }

            rows = Math.min(5000, Math.max(200, Math.round((rows * WINDOW_TARGET_MS) / Math.max(busy, 1))));
            await this.#yield(busy);
        }

        setEventsNeedPurge(db, false);

        if (removed > 0) {
            this.#log(`[clowdy] removed ${removed} events of deleted chats`);
        }
    }
}

/** What a log line says of a failure: the kind, never the text, which may carry the title of a chat. */
function reasonOf(error: unknown): string {
    return error instanceof CommandError ? error.code : error instanceof Error ? error.name : 'unknown error';
}
