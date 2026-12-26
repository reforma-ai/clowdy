import { errorMessage } from '../errors';

import type { Database } from 'bun:sqlite';

/** A checkpoint follows the first commit after the last one by this long, so a streaming turn gets one in two seconds and a quiet daemon none. */
const DELAY_MS = 2_000;
/**
 * Pages the WAL may hold before a commit on the daemon's own connection checkpoints it (64 MB at 4 KB a page; SQLite's default is 1000). It is only the bound for a worker that cannot keep up
 * or has gone: a checkpoint inside a commit is what the worker is for avoiding.
 */
const FALLBACK_PAGES = 16_000;
const DEFAULT_PAGES = 1_000;
/** A checkpoint that takes longer than this at the end is left: closing the last connection does one itself. */
const STOP_TIMEOUT_MS = 5_000;

/** Its own source, not a file: the daemon ships as single bundled files, and a worker needs an entry of its own. It has nothing but this. */
const WORKER_SOURCE = `
import { Database } from 'bun:sqlite';
let db;
onmessage = ({ data }) => {
    try {
        if (data.path !== undefined) {
            db = new Database(data.path, { create: false, readwrite: true });
            db.run('PRAGMA synchronous = NORMAL');
        } else if (data.close) {
            db?.close();
            postMessage({ closed: true });
        } else {
            db.query('PRAGMA wal_checkpoint(PASSIVE)').get();
            postMessage({ done: true });
        }
    } catch (error) {
        postMessage({ error: String(error?.message ?? error) });
    }
};
`;

/**
 * Copies the WAL into the database file on a thread and a connection of its own. SQLite does it inside the commit that fills the WAL, which on the daemon's one thread holds up every request
 * and stream while the pages are written and the disk is flushed (with macOS's full flush): on a 2.4 GB database a streamed write takes 0.1 ms and such a commit up to 445 ms.
 *
 * What a commit promises stays as it was: under WAL with `synchronous = NORMAL` a commit survives the process, and a power cut once the WAL was flushed, which every checkpoint does first. A
 * passive checkpoint never waits for a reader or a writer and they never wait for it. If the worker fails, the daemon's connection goes back to SQLite's own checkpoints.
 */
export class Checkpointer {
    readonly #db: Database;
    readonly #delayMs: number;
    #worker: Worker | undefined;
    #timer: ReturnType<typeof setTimeout> | undefined;
    #running: { promise: Promise<void>; resolve: () => void } | undefined;
    #closed: (() => void) | undefined;
    #failed = false;
    #stopped = false;

    constructor(db: Database, options: { delayMs?: number } = {}) {
        this.#db = db;
        this.#delayMs = options.delayMs ?? DELAY_MS;
    }

    start(): void {
        // A database in memory has no WAL.
        if (this.#db.filename === ':memory:' || this.#db.filename === '' || this.#worker || this.#stopped) return;

        try {
            const url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'application/javascript' }));
            const worker = new Worker(url);

            worker.onmessage = ({ data }: MessageEvent<{ error?: string; closed?: true }>) => {
                if (data.error !== undefined) this.#fail(data.error);
                if (data.closed) this.#closed?.();

                this.#settle();
            };
            worker.onerror = event => this.#fail(event.message);
            worker.postMessage({ path: this.#db.filename });
            // The daemon's own work decides when the process ends.
            (worker as Worker & { unref(): void }).unref();
            this.#worker = worker;
            this.#db.run(`PRAGMA wal_autocheckpoint = ${FALLBACK_PAGES}`);
        } catch (error) {
            this.#fail(errorMessage(error));
        }
    }

    /** Whether checkpoints are this worker's work; without it they run on the daemon's connection. */
    get active(): boolean {
        return this.#worker !== undefined && !this.#failed && !this.#stopped;
    }

    /** After a commit: a checkpoint soon, one for all the commits until then. */
    schedule(): void {
        if (!this.active || this.#timer) return;

        this.#timer = setTimeout(() => {
            this.#timer = undefined;
            void this.run();
        }, this.#delayMs);
        this.#timer.unref?.();
    }

    /** One checkpoint now; a call while one runs waits for that one. Resolves when it is done, whatever came of it. */
    run(): Promise<void> {
        if (!this.active) return Promise.resolve();
        if (this.#running) return this.#running.promise;

        const { promise, resolve } = Promise.withResolvers<void>();

        this.#running = { promise, resolve };
        this.#worker?.postMessage({});

        return promise;
    }

    /** Closes the worker's connection, so the daemon's is the last one and closing it folds the WAL into the file. */
    async stop(): Promise<void> {
        const worker = this.#worker;
        const { active } = this;

        this.#stopped = true;
        clearTimeout(this.#timer);

        if (!worker) return;

        if (active) {
            const { promise, resolve } = Promise.withResolvers<void>();
            const timer = setTimeout(resolve, STOP_TIMEOUT_MS);

            this.#closed = resolve;
            worker.postMessage({ close: true });
            await promise;
            clearTimeout(timer);
        }

        this.#settle();
        worker.terminate();
    }

    #settle(): void {
        const running = this.#running;

        this.#running = undefined;
        running?.resolve();
    }

    #fail(message: string): void {
        if (this.#failed || this.#stopped) return;

        this.#failed = true;
        console.error(`[clowdy] checkpoints go back to the daemon's own connection: ${message}`);

        try {
            this.#db.run(`PRAGMA wal_autocheckpoint = ${DEFAULT_PAGES}`);
        } catch {
            // The database was closed first: there is nothing left to checkpoint.
        }

        this.#settle();
    }
}
