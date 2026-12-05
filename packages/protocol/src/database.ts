/**
 * The size of the daemon's database, read without scanning it: the file's size and the page counts SQLite keeps. All in bytes.
 */
export interface DatabaseSize {
    /** The database file. */
    fileBytes: number;
    /** The write-ahead log beside it; 0 when it is empty or there is none. */
    walBytes: number;
    /** Pages in the file that hold nothing: what a compaction hands back to the disk. */
    freeBytes: number;
    /** Pages in use: what a compaction keeps. */
    usedBytes: number;
}

/** `GET /v1/database`: the size and what a compaction would ask of the machine now. */
export interface DatabaseInfo extends DatabaseSize {
    /** Whether free pages go back to the disk by themselves (the file was made with incremental vacuum, or a compaction converted it). */
    reclaims: boolean;
    /** Runs at work (queued, running, waiting or blocked): a compaction is refused until there are none. */
    activeRuns: number;
    /** Bytes free on the disk the database is on. */
    diskFreeBytes: number;
    /** The free disk a compaction needs now: twice the pages in use, as measured, with a margin. */
    compactNeedsBytes: number;
}

/** `POST /v1/database/compact`: what the daemon found before and after, and how long it did not answer. */
export interface DatabaseCompactResult {
    before: DatabaseSize;
    after: DatabaseSize;
    durationMs: number;
}

/** `error.details` of the 409 a compaction is refused with. */
export type DatabaseCompactRefusal =
    | { reason: 'busy'; activeRuns: number }
    | { reason: 'disk'; needsBytes: number; freeBytes: number };
