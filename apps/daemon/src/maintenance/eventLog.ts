import { errorMessage } from '../errors';

import type { Checkpointer } from '../db/checkpointer';
import type { Store } from '../store';

/** How long the event log keeps an event. A client that was away for longer resyncs from a snapshot (`GET /v1/events` answers 410). */
export const EVENT_RETENTION_MS = 3 * 24 * 60 * 60_000;
/** The first sweep waits this long after the daemon starts, so it is never on the start path. */
const START_DELAY_MS = 30_000;
const SWEEP_INTERVAL_MS = 60 * 60_000;
/**
 * Rows one `DELETE` removes. Measured on 1.2 M rows of about 2 KB (see "Events" in AGENTS.md): 1000 rows take about 7 ms and 99 % of the chunks under 30 ms, 2000 rows about
 * 14 ms with a tail past 50 ms on a busy machine.
 */
const CHUNK_ROWS = 1_000;
/** The wait between two chunks and each checkpoint, so requests and streams are served while a large backlog is worked off. */
const PAUSE_MS = 5;
/**
 * Pages one `incremental_vacuum` step returns to the disk (256 KB at 4 KB a page). Measured on the real database after a prune of 860 k events (1.4 GB returned): a step takes about 1 ms
 * at the median and 25 ms at the 99th percentile, 16 of 8181 over 50 ms; 128 pages passed 50 ms at the 99th, 256 at the 90th.
 */
const RECLAIM_STEP_PAGES = 64;
/** Free pages the file keeps for the log to reuse: what is deleted hourly is about what is written in an hour, so the file need not shrink and grow again each time. */
const KEEP_FREE_PAGES = 8_192;

const pragma = (db: Store['db'], name: string): number => Object.values(db.query(`PRAGMA ${name}`).get() as object)[0];

export interface EventLogPrunerOptions {
    retentionMs?: number;
    startDelayMs?: number;
    intervalMs?: number;
    chunkRows?: number;
    pauseMs?: number;
    /** The clock; tests move it. */
    now?: () => number;
    /** Pages one reclaim step returns, and the free pages it leaves in the file. */
    reclaimStepPages?: number;
    keepFreePages?: number;
    /** Runs the sweep's checkpoints off the event loop; without it, or while it is not active, they run on the store's connection. */
    checkpointer?: Checkpointer;
    /** Called after each chunk, reclaim step and checkpoint with what it did; tests and measurements read the loop block from it. */
    onChunk?: (chunk: { deleted: number; ms: number; checkpoint?: boolean; reclaimed?: number }) => void;
}

export interface PruneResult {
    /** Events removed by this sweep. */
    deleted: number;
    chunks: number;
    /** Free pages returned to the disk by `incremental_vacuum`: only in a database that was made with it, or compacted. */
    reclaimedPages: number;
    /** A chunk failed: the sweep ended there, and the next one starts over. */
    failed: boolean;
}

/**
 * Keeps the event log to its last `EVENT_RETENTION_MS`. A sweep runs once shortly after the daemon starts and then every hour: it finds the newest event older than the cutoff by a binary
 * search over the cursor (the cursor follows time, and `at` has no index), then deletes up to there in chunks of `CHUNK_ROWS` by cursor range, waiting `PAUSE_MS` between them so the event
 * loop serves requests while a backlog is worked off. The WAL is checkpointed by the sweep itself, one checkpoint after each chunk and in a turn of its own (on the worker's thread when the daemon has one, `db/checkpointer.ts`), so the copy into the file never
 * adds to the block of a delete. The newest event is never deleted, so the head cursor never moves back. One failing chunk ends that sweep and is logged; the next sweep
 * runs as usual.
 */
export class EventLogPruner {
    readonly #store: Store;
    readonly #retentionMs: number;
    readonly #startDelayMs: number;
    readonly #intervalMs: number;
    readonly #chunkRows: number;
    readonly #pauseMs: number;
    readonly #reclaimStepPages: number;
    readonly #keepFreePages: number;
    readonly #checkpointer: Checkpointer | undefined;
    readonly #now: () => number;
    readonly #onChunk: EventLogPrunerOptions['onChunk'];
    #timer: ReturnType<typeof setTimeout> | undefined;
    #pause: { timer: ReturnType<typeof setTimeout>; resolve: () => void } | undefined;
    #sweeping: Promise<PruneResult> | undefined;
    #stopped = false;

    constructor(store: Store, options: EventLogPrunerOptions = {}) {
        this.#store = store;
        this.#retentionMs = options.retentionMs ?? EVENT_RETENTION_MS;
        this.#startDelayMs = options.startDelayMs ?? START_DELAY_MS;
        this.#intervalMs = options.intervalMs ?? SWEEP_INTERVAL_MS;
        this.#chunkRows = Math.max(1, options.chunkRows ?? CHUNK_ROWS);
        this.#pauseMs = options.pauseMs ?? PAUSE_MS;
        this.#reclaimStepPages = Math.max(1, options.reclaimStepPages ?? RECLAIM_STEP_PAGES);
        this.#keepFreePages = Math.max(0, options.keepFreePages ?? KEEP_FREE_PAGES);
        this.#checkpointer = options.checkpointer;
        this.#now = options.now ?? Date.now;
        this.#onChunk = options.onChunk;
    }

    /** Schedules the first sweep; later ones follow each finished sweep by the interval. */
    start(): void {
        this.#stopped = false;
        this.#schedule(this.#startDelayMs);
    }

    /** Stops the timers and ends a sweep in progress between two chunks. Resolves once nothing runs, so the store can be closed. */
    async stop(): Promise<void> {
        this.#stopped = true;
        clearTimeout(this.#timer);
        this.#timer = undefined;

        if (this.#pause) {
            clearTimeout(this.#pause.timer);
            this.#pause.resolve();
            this.#pause = undefined;
        }

        await this.#sweeping;
    }

    /** One sweep now. A call while one runs gets that sweep's result. Never throws. */
    sweep(): Promise<PruneResult> {
        return (this.#sweeping ??= this.#run().finally(() => {
            this.#sweeping = undefined;
        }));
    }

    #schedule(ms: number): void {
        this.#timer = setTimeout(() => {
            void this.sweep().finally(() => {
                if (!this.#stopped) this.#schedule(this.#intervalMs);
            });
        }, ms);
        this.#timer.unref?.();
    }

    async #run(): Promise<PruneResult> {
        const result: PruneResult = { deleted: 0, chunks: 0, reclaimedPages: 0, failed: false };
        const { db } = this.#store;
        let autoCheckpoint: number | undefined;

        try {
            autoCheckpoint = (db.query('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint: number })
                .wal_autocheckpoint;

            // SQLite checkpoints inside the commit that fills the log of the WAL, so a delete and the copy of the WAL into the file would block the loop together. The sweep
            // takes the checkpoints over: one after each chunk and each reclaim step, in a turn of its own.
            db.run('PRAGMA wal_autocheckpoint = 0');

            await this.#prune(result);
            await this.#reclaim(result);
        } catch (error) {
            // The message is SQLite's own; it never holds the text of an event.
            console.error(`[clowdy] pruning the event log failed: ${errorMessage(error)}`);
            result.failed = true;
        }

        try {
            if (autoCheckpoint !== undefined) db.run(`PRAGMA wal_autocheckpoint = ${autoCheckpoint}`);
        } catch {
            // The database was closed under the sweep: nothing is left to restore.
        }

        if (result.deleted > 0 || result.reclaimedPages > 0) {
            console.info(
                `[clowdy] pruned ${result.deleted} events from the log in ${result.chunks} chunks, returned ${result.reclaimedPages} free pages to the disk`
            );
        }

        return result;
    }

    async #prune(result: PruneResult): Promise<void> {
        const upTo = this.#lastPrunable();

        while (!this.#stopped && upTo !== undefined) {
            const started = performance.now();
            const deleted = this.#deleteChunk(upTo);

            if (deleted === 0) break;

            result.deleted += deleted;
            result.chunks++;
            this.#onChunk?.({ deleted, ms: performance.now() - started });

            await this.#wait();
            await this.#checkpoint();
        }
    }

    /**
     * Gives free pages back to the disk, `RECLAIM_STEP_PAGES` at a time, down to `KEEP_FREE_PAGES`. A database made without incremental vacuum has no use for it and keeps its
     * free pages for the log to reuse until the person compacts it (`maintenance/database.ts`), which converts it.
     */
    async #reclaim(result: PruneResult): Promise<void> {
        const { db } = this.#store;

        if (pragma(db, 'auto_vacuum') === 0) return;

        while (!this.#stopped) {
            const excess = pragma(db, 'freelist_count') - this.#keepFreePages;

            if (excess <= 0) return;

            const pages = Math.min(this.#reclaimStepPages, excess);
            const started = performance.now();

            db.run(`PRAGMA incremental_vacuum(${pages})`);

            result.reclaimedPages += pages;
            this.#onChunk?.({ deleted: 0, ms: performance.now() - started, reclaimed: pages });

            await this.#wait();
            await this.#checkpoint();
        }
    }

    /** The WAL into the file, in a turn of its own: the pages a step moved are in the file, and the file is cut short, only after it. */
    async #checkpoint(): Promise<void> {
        if (this.#stopped) return;

        const started = performance.now();

        if (this.#checkpointer?.active) await this.#checkpointer.run();
        else this.#store.db.run('PRAGMA wal_checkpoint(PASSIVE)');

        this.#onChunk?.({ deleted: 0, ms: performance.now() - started, checkpoint: true });

        await this.#wait();
    }

    /**
     * The cursor up to which events may go: the newest one older than the cutoff, but never the newest of the log. `at` follows the cursor, so a binary search over the
     * primary key finds it in about twenty reads, however long the log is. A clock that stepped back makes the boundary fuzzy by the events of that step, no more.
     */
    #lastPrunable(): number | undefined {
        const { db } = this.#store;
        const head = this.#store.headCursor();
        const oldest = (db.query('SELECT MIN(cursor) AS cursor FROM events').get() as { cursor: number | null }).cursor;

        if (oldest === null || head <= oldest) return undefined;

        const cutoff = this.#now() - this.#retentionMs;
        const probe = db.query('SELECT cursor, at FROM events WHERE cursor >= ? ORDER BY cursor LIMIT 1');
        let low = oldest;
        let high = head - 1;
        let found: number | undefined;

        while (low <= high) {
            const middle = Math.floor((low + high) / 2);
            const row = probe.get(middle) as { cursor: number; at: number } | null;

            if (!row || row.cursor > high || row.at >= cutoff) {
                high = middle - 1;
            } else {
                found = row.cursor;
                low = row.cursor + 1;
            }
        }

        return found;
    }

    /** Deletes the oldest `chunkRows` cursors, up to `upTo`; the count removed, 0 when nothing is left to do. */
    #deleteChunk(upTo: number): number {
        const { db } = this.#store;
        const oldest = (db.query('SELECT MIN(cursor) AS cursor FROM events').get() as { cursor: number | null }).cursor;

        if (oldest === null || oldest > upTo) return 0;

        const last = Math.min(oldest + this.#chunkRows - 1, upTo);

        return db.query('DELETE FROM events WHERE cursor >= ? AND cursor <= ?').run(oldest, last).changes;
    }

    #wait(): Promise<void> {
        if (this.#stopped) return Promise.resolve();

        return new Promise(resolve => {
            const timer = setTimeout(() => {
                this.#pause = undefined;
                resolve();
            }, this.#pauseMs);

            this.#pause = { timer, resolve };
        });
    }
}
