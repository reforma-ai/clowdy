import { join } from 'node:path';

import { cancelWorkflowsOfTrees } from './commands/chat';
import {
    clearEmptying,
    emptyingTrees,
    eventsNeedPurge,
    markEmptying,
    readArchiveRetention,
    readSweptAt,
    setEventsNeedPurge,
    writeArchiveRetention,
    writeSweptAt,
} from './db/appSettings';
import { getChat } from './db/chats';
import {
    chatIdsOfTree,
    clockIsBelieved,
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

import type { ArchiveRetention, ArchiveRetentionSettings } from '@clowdy/protocol';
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
/**
 * The retention of projects whose policy is not the person's local choice: a project linked to a collaboration backend Space follows
 * the Space's resolved policy. `of` answers `undefined` for a project it does not govern; `all` lists the policies in force, so a sweep
 * plans with the shortest one.
 */
export interface RetentionPolicies {
    of(projectId: string): ArchiveRetention | undefined;
    /** The least a project the person's own choice governs again is kept for: the promise of its Space, which was deleted. */
    atLeast(projectId: string): ArchiveRetention | undefined;
    all(): ArchiveRetention[];
}

export class ArchiveRetentionService {
    #policies: RetentionPolicies | undefined;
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

    /** The choice a sweep works by, and whether the stored text is no choice (a sweep then does nothing, as for `never`): what a person is shown, so they can replace it. */
    settings(): ArchiveRetentionSettings {
        try {
            return { value: readArchiveRetention(this.#store.db) };
        } catch {
            return { value: 'never', unreadable: true };
        }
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

        // What a sweep began is ended first, whatever the choice is now.
        await this.#finishBegun(result);

        const days = this.#widest();

        // A clock far ahead of everything the daemon did is a jump, and every archived chat would be old by it: nothing is swept until the log shows the clock is in use.
        if (!clockIsBelieved(this.#store.db, this.#clock.now(), readSweptAt(this.#store.db))) {
            if (days !== 'never') {
                this.#log(
                    '[clowdy] archived chats were not swept: the clock is more than 3 days ahead of the last activity'
                );
            }

            this.#record(result);

            return result;
        }

        if (days === 'never') {
            this.#failed.clear();
            this.#record(result);
            writeSweptAt(this.#store.db, this.#clock.now());

            return result;
        }

        const room = this.#batchChats + this.#failed.size;
        // With per-project policies the plan is made with the shortest one, then kept to the trees their own project lets go.
        const plan = this.#policies
            ? expiredArchivedTrees(this.#store.db, cutoffOf(this.#clock.now(), days), { skip: this.#failed })
                  .filter(tree => this.#eligible(tree.rootId))
                  .slice(0, room)
            : expiredArchivedTrees(this.#store.db, cutoffOf(this.#clock.now(), days), {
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

            if (this.#widest() === 'never') {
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

        this.#record(result);

        writeSweptAt(this.#store.db, this.#clock.now());

        // Once the backlog is gone, one pass over the event log takes what the deleted chats left in it.
        if (!result.more && !this.#stopped && this.#widest() !== 'never') {
            await this.#purgeEvents();
        }

        return result;
    }

    /** Lets linked projects follow their Space's policy instead of the local choice. */
    usePolicies(policies: RetentionPolicies): void {
        this.#policies = policies;
    }

    /** The shortest retention any project is under: what a sweep plans with. `never` only when every choice is never. */
    #widest(): ArchiveRetention {
        const days = [this.#days(), ...(this.#policies?.all() ?? [])].filter(value => value !== 'never');
        return days.length ? (Math.min(...days) as ArchiveRetention) : 'never';
    }

    /** The retention of the project a tree belongs to. */
    #daysOf(rootId: string): ArchiveRetention {
        const projectId = getChat(this.#store.db, rootId)?.projectId;
        const policy = projectId !== undefined && this.#policies?.of(projectId);
        if (policy) return policy;

        const days = this.#days();
        const least = projectId !== undefined && this.#policies?.atLeast(projectId);
        if (!least || days === 'never') return days;

        return least === 'never' || least > days ? least : days;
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
     * of milliseconds. Before the first piece the tree is marked in `app_settings` (`markEmptying`): from then on a person who brings the chat back or writes to it is told
     * it is being deleted, and a restart between two pieces does not leave a chat archived, half empty and open to a restore, since the next sweep ends what this one began.
     * Returns how many chats went.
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
            return this.#deleteTree(tree.rootId, false);
        }

        const projectId = getChat(store.db, tree.rootId)?.projectId;

        if (projectId === undefined) {
            return 0;
        }

        // The reservation refuses a chat that is being forked, edited or removed at this moment; the mark that follows takes its place.
        const release = reserveRemoval(
            store,
            projectId,
            join(this.#services().config.dataDir, 'archive-retention', tree.rootId),
            new Set(current.chatIds)
        );

        try {
            const begun = store.tx(() => {
                const fresh = this.#eligible(tree.rootId);

                if (!fresh) {
                    return false;
                }

                markEmptying(store.db, tree.rootId, fresh.chatIds);

                return true;
            });

            if (!begun) {
                return 0;
            }
        } finally {
            release();
        }

        return this.#finish(tree.rootId);
    }

    /** Ends the deletion of a tree that is marked: empties what is left of its streams in pieces, then deletes it. A sweep that is stopped leaves the mark, and the next one goes on. */
    async #finish(rootId: string): Promise<number> {
        const store = this.#store;

        for (;;) {
            if (this.#stopped) {
                return 0;
            }

            const began = performance.now();
            // The runs are those of the tree at this very moment, read in the transaction that deletes their rows.
            const gone = store.tx(() => {
                const chatIds = chatIdsOfTree(store.db, rootId);

                return chatIds.length === 0
                    ? -1
                    : deleteStreamRows(store.db, runIdsOfChats(store.db, chatIds), this.#chunkRows);
            });

            if (gone < 0) {
                clearEmptying(store.db, rootId);

                return 0;
            }

            if (gone === 0) {
                break;
            }

            await this.#yield(performance.now() - began);
        }

        return this.#deleteTree(rootId, true);
    }

    /** Ends what an earlier sweep began, and a daemon that stopped in the middle of: the choice in force is not asked. A tree that fails stays marked and waits for the next series. */
    async #finishBegun(result: SweepResult): Promise<void> {
        for (const { rootId } of emptyingTrees(this.#store.db)) {
            if (this.#stopped) {
                return;
            }

            if (this.#failed.has(rootId)) {
                continue;
            }

            try {
                result.chats += await this.#finish(rootId);
            } catch (error) {
                this.#failed.add(rootId);
                result.failed += 1;
                this.#log(`[clowdy] archived chat ${rootId} was not deleted: ${reasonOf(error)}`);
            }
        }
    }

    /** Whether the tree is eligible at this moment, by the choice in force now. */
    #eligible(rootId: string): ExpiredTree | undefined {
        const days = this.#daysOf(rootId);

        return days === 'never'
            ? undefined
            : expiredArchivedTrees(this.#store.db, cutoffOf(this.#clock.now(), days), { only: rootId })[0];
    }

    /**
     * Deletes the tree in one transaction. A tree not begun is deleted only if it still is eligible at this moment: nothing runs between the check and the delete. A tree
     * whose deletion has begun is deleted whatever the choice is, and its mark goes first, in the same transaction, since `deleteChat` refuses a marked chat and a delete that
     * fails keeps the mark. Returns how many chats went.
     */
    #deleteTree(rootId: string, begun: boolean): number {
        const services = this.#services();

        return this.#store.tx(() => {
            if (begun) {
                clearEmptying(this.#store.db, rootId);
            }

            const chatIds = begun ? chatIdsOfTree(this.#store.db, rootId) : this.#eligible(rootId)?.chatIds;

            if (!chatIds || chatIds.length === 0) {
                return 0;
            }

            cancelWorkflowsOfTrees(services, [rootId], 'The chat that started the workflow was deleted');
            deleteChat(this.#store, rootId, services.attachments);

            return chatIds.length;
        });
    }

    /** What a sweep did, for the next one and for the log: the event log is purged once chats were deleted. */
    #record(result: SweepResult): void {
        if (result.chats > 0) {
            setEventsNeedPurge(this.#store.db, true);
            this.#log(`[clowdy] deleted ${result.chats} archived chats${result.more ? ', more to go' : ''}`);
        }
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
