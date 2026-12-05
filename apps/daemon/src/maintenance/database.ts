import { mkdirSync, rmSync, statfsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { conflict, errorMessage, unavailable } from '../errors';

import type { Database } from 'bun:sqlite';
import type { DatabaseCompactRefusal, DatabaseCompactResult, DatabaseInfo, DatabaseSize } from '@clowdy/protocol';
import type { Store } from '../store';

/**
 * What a compaction takes from the disk on top of the file, in pages in use: `VACUUM` builds the new file in a temporary copy (1 x) and then writes it back through the WAL (1 x).
 * Measured on the real database, pruned (1.35 GB in use) and not (3.5 GB): 2.0 x both times. The factor leaves a margin over that.
 */
export const COMPACT_DISK_FACTOR = 2.25;
const COMPACT_DISK_MARGIN_BYTES = 64 * 1024 * 1024;
/** Where `VACUUM` puts its temporary copy, below the database's folder, so one disk is counted and a small system temp folder (or a RAM disk) is not what decides. */
const COMPACT_TEMP_DIR = 'compact-tmp';

const MEMORY = ':memory:';

const pragma = (db: Database, name: string): number => Object.values(db.query(`PRAGMA ${name}`).get() as object)[0];

const fileBytes = (path: string): number => {
    try {
        return statSync(path).size;
    } catch {
        return 0;
    }
};

/** The size of the database from file sizes and the page counts SQLite keeps: no scan, so it is cheap to ask whenever a page is open. */
export function databaseSize(db: Database): DatabaseSize {
    const pageSize = pragma(db, 'page_size');
    const free = pragma(db, 'freelist_count');
    const pages = pragma(db, 'page_count');
    const memory = db.filename === MEMORY || db.filename === '';

    return {
        fileBytes: memory ? pages * pageSize : fileBytes(db.filename),
        walBytes: memory ? 0 : fileBytes(`${db.filename}-wal`),
        freeBytes: free * pageSize,
        usedBytes: (pages - free) * pageSize,
    };
}

/** The free disk a compaction needs for a database of this size. */
export const compactNeedsBytes = (size: DatabaseSize): number =>
    Math.ceil(size.usedBytes * COMPACT_DISK_FACTOR) + COMPACT_DISK_MARGIN_BYTES;

/** Bytes free on the disk the database is on; `undefined` where the system cannot say (a database in memory). */
function diskFreeBytes(db: Database): number | undefined {
    if (db.filename === MEMORY || db.filename === '') return undefined;

    try {
        const stats = statfsSync(dirname(db.filename));

        return stats.bavail * stats.bsize;
    } catch {
        return undefined;
    }
}

/** What `GET /v1/database` answers. `activeRuns` is what the daemon counts as work in progress (`RunService.activeCount`). */
export function databaseInfo(store: Store, activeRuns: number): DatabaseInfo {
    const { db } = store;
    const size = databaseSize(db);

    return {
        ...size,
        reclaims: pragma(db, 'auto_vacuum') !== 0,
        activeRuns,
        // A database whose disk cannot be read is not refused for it: the number says "enough".
        diskFreeBytes: diskFreeBytes(db) ?? Number.MAX_SAFE_INTEGER,
        compactNeedsBytes: compactNeedsBytes(size),
    };
}

const gigabytes = (bytes: number) => `${(bytes / 1e9).toFixed(bytes < 1e10 ? 1 : 0)} GB`;

/**
 * Rewrites the database file once (`VACUUM`), which gives every free page back to the disk and converts a database made without incremental vacuum to it, so the pruner can keep the
 * file small from then on (`maintenance/eventLog.ts`). It runs on the daemon's own connection, so the daemon answers nothing for as long as it takes: about 5 s for a GB in use. A second
 * connection would not help: it reads while the first rewrites, but a write on the other connection waits out its whole busy timeout and then fails with `SQLITE_BUSY`.
 *
 * Refused with a `conflict` (`DatabaseCompactRefusal`) while a run is at work (`activeRuns`), and when the disk has less free than `compactNeedsBytes`. A kill in the middle leaves the
 * database as it was: the rewrite is one transaction of SQLite's, and the WAL it fills is discarded at the next open.
 */
export function compactDatabase(
    store: Store,
    activeRuns: number,
    /** Tests give the free disk a number of their own. */
    freeDisk: (db: Database) => number | undefined = diskFreeBytes
): DatabaseCompactResult {
    const { db } = store;

    if (activeRuns > 0) {
        throw conflict("Agents are still at work, so the database can't be compacted yet", {
            reason: 'busy',
            activeRuns,
        } satisfies DatabaseCompactRefusal);
    }

    if (db.inTransaction) {
        throw conflict("The database is busy, so it can't be compacted right now");
    }

    const before = databaseSize(db);
    const needsBytes = compactNeedsBytes(before);
    const freeBytes = freeDisk(db);

    if (freeBytes !== undefined && freeBytes < needsBytes) {
        throw conflict(
            `Not enough free disk to compact the database: it needs about ${gigabytes(needsBytes)} and ${gigabytes(freeBytes)} is free`,
            { reason: 'disk', needsBytes, freeBytes } satisfies DatabaseCompactRefusal
        );
    }

    const tempDir = db.filename === MEMORY ? undefined : join(dirname(db.filename), COMPACT_TEMP_DIR);
    const sqlString = (text: string) => `'${text.replaceAll("'", "''")}'`;
    let previousTempDir = '';
    let moved = false;
    const started = performance.now();

    try {
        if (tempDir) {
            rmSync(tempDir, { recursive: true, force: true });
            mkdirSync(tempDir, { recursive: true });

            try {
                previousTempDir =
                    (db.query('PRAGMA temp_store_directory').get() as { temp_store_directory: string | null } | null)
                        ?.temp_store_directory ?? '';
                db.run(`PRAGMA temp_store_directory = ${sqlString(tempDir)}`);
                moved = true;
            } catch {
                // A SQLite built without the pragma puts the copy in the system's temp folder, as it always does: the disk check above is then for the database's disk only.
            }
        }

        // Converts a database made without incremental vacuum: the mode takes effect with the rewrite that follows.
        db.run('PRAGMA auto_vacuum = INCREMENTAL');
        db.run('VACUUM');
        // Hands the file back at once: the pages the rewrite put through the WAL are in the file, and the WAL goes to nothing.
        db.run('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (error) {
        // SQLite's own message (a full disk, a locked file); never content.
        throw unavailable(`Couldn't compact the database: ${errorMessage(error)}`);
    } finally {
        try {
            // The pragma is the process's, not the connection's: it goes back to what it was, not to nothing.
            if (moved) db.run(`PRAGMA temp_store_directory = ${sqlString(previousTempDir)}`);
        } catch {
            // Closed under us: nothing to put back.
        }

        if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    }

    return { before, after: databaseSize(db), durationMs: Math.round(performance.now() - started) };
}
