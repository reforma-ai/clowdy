import { cancelWorkflowsOfTrees } from './commands/chat';
import { readArchiveRetention, writeArchiveRetention } from './db/appSettings';
import { countExpiredChats, cutoffOf, expiredArchivedTrees } from './domain/archiveRetention';
import { deleteChat } from './domain/chats';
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
    /** Lets the event loop run between two deletes. */
    yieldToLoop?: () => Promise<void>;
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
    readonly #yield: () => Promise<void>;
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
        this.#yield = options.yieldToLoop ?? (() => new Promise<void>(resolve => setImmediate(resolve)));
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

            const fresh = this.#days();

            if (fresh === 'never') {
                break;
            }

            try {
                result.chats += this.#deleteTree(tree.rootId, cutoffOf(this.#clock.now(), fresh));
            } catch (error) {
                this.#failed.add(tree.rootId);
                result.failed += 1;
                this.#log(`[clowdy] archived chat ${tree.rootId} was not deleted: ${reasonOf(error)}`);
            }

            if (index < plan.length - 1) {
                await this.#yield();
            }
        }

        // A plan as long as the room it was asked for may have left trees behind.
        result.more ||= plan.length >= room;

        if (!result.more) {
            this.#failed.clear();
        }

        if (result.chats > 0) {
            this.#log(`[clowdy] deleted ${result.chats} archived chats${result.more ? ', more to go' : ''}`);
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

    /** Deletes the tree if it is still eligible at this moment: nothing runs between the check and the delete. Returns how many chats went. */
    #deleteTree(rootId: string, cutoff: number): number {
        const services = this.#services();

        return this.#store.tx(() => {
            const [fresh] = expiredArchivedTrees(this.#store.db, cutoff, { only: rootId });

            if (!fresh) {
                return 0;
            }

            cancelWorkflowsOfTrees(services, [rootId], 'The chat that started the workflow was deleted');
            deleteChat(this.#store, rootId, services.attachments);

            return fresh.chatIds.length;
        });
    }
}

/** What a log line says of a failure: the kind, never the text, which may carry the title of a chat. */
function reasonOf(error: unknown): string {
    return error instanceof CommandError ? error.code : error instanceof Error ? error.name : 'unknown error';
}
