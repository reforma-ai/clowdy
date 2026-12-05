import { Database } from 'bun:sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { openDatabase } from '../src/db/connection';
import { compactDatabase, compactNeedsBytes, databaseInfo, databaseSize } from '../src/maintenance/database';
import { EventLogPruner } from '../src/maintenance/eventLog';
import { Store } from '../src/store';
import { cleanTempDirs, GateEngine, gateEngines, type Harness, startHarness, tempDir, waitFor } from './helpers';

import type { DatabaseCompactResult, DatabaseInfo } from '@clowdy/protocol';

afterAll(cleanTempDirs);

beforeAll(() => {
    spyOn(console, 'info').mockImplementation(() => undefined);
});

const BLOB = 'x'.repeat(2000);

/** A database file the way every daemon before the incremental mode made it: nothing in it when the daemon first opened it. */
function oldDatabase(dir: string): Store {
    const path = join(dir, 'old.db');
    const raw = new Database(path, { create: true });

    raw.run('PRAGMA journal_mode = WAL');
    raw.run('CREATE TABLE placeholder (a)');
    raw.run('DROP TABLE placeholder');
    raw.close();

    return new Store(openDatabase(path));
}

function fill(store: Store, rows: number, from = Date.now() - 10 * 24 * 3600_000): void {
    const insert = store.db.query('INSERT INTO events (at, project_id, type, data) VALUES (?, ?, ?, ?)');

    store.db.transaction(() => {
        for (let index = 0; index < rows; index++) {
            insert.run(from + index, 'prj_a', 'notice', JSON.stringify({ type: 'notice', text: BLOB + index }));
        }
    })();
}

const pragma = (store: Store, name: string): number =>
    Object.values(store.db.query(`PRAGMA ${name}`).get() as object)[0];

describe('the mode of a database', () => {
    test('a new file is made with incremental vacuum, and an older one keeps what it was made with', () => {
        const dir = tempDir('compact-mode');
        const fresh = openDatabase(join(dir, 'fresh.db'));

        expect(pragma(new Store(fresh), 'auto_vacuum')).toBe(2);
        expect(pragma(new Store(fresh), 'journal_mode')).toBe(Object.values({ journal_mode: 'wal' })[0] as never);
        fresh.close();

        // Opened again: the mode is the file's, not a setting of this run.
        const again = new Store(openDatabase(join(dir, 'fresh.db')));

        expect(pragma(again, 'auto_vacuum')).toBe(2);
        again.db.close();

        const old = oldDatabase(dir);

        expect(pragma(old, 'auto_vacuum')).toBe(0);
        old.db.close();
    });
});

describe('the size of the database', () => {
    test('is read from file sizes and page counts', () => {
        const store = oldDatabase(tempDir('compact-size'));

        fill(store, 3000);

        const size = databaseSize(store.db);
        const pages = pragma(store, 'page_count') * pragma(store, 'page_size');

        expect(size.usedBytes + size.freeBytes).toBe(pages);
        expect(size.freeBytes).toBe(0);
        expect(size.fileBytes).toBeGreaterThan(0);
        expect(size.walBytes).toBeGreaterThan(0);

        store.db.run('DELETE FROM events');

        expect(databaseSize(store.db).freeBytes).toBeGreaterThan(5_000_000);

        const info = databaseInfo(store, 3);

        expect(info).toMatchObject({ reclaims: false, activeRuns: 3 });
        expect(info.compactNeedsBytes).toBe(compactNeedsBytes(databaseSize(store.db)));
        expect(info.diskFreeBytes).toBeGreaterThan(0);
        store.db.close();
    });
});

describe('a compaction', () => {
    test('rewrites the file, converts it, and keeps every event and the head', () => {
        const dir = tempDir('compact-run');
        const store = oldDatabase(dir);

        fill(store, 6000);
        store.db.run('DELETE FROM events WHERE cursor <= 5500');

        const head = store.headCursor();
        const before = databaseSize(store.db);

        expect(before.freeBytes).toBeGreaterThan(8_000_000);
        expect(pragma(store, 'auto_vacuum')).toBe(0);

        const result = compactDatabase(store, 0);

        expect(result.before).toEqual(before);
        expect(result.after.freeBytes).toBe(0);
        expect(result.after.fileBytes).toBeLessThan(before.fileBytes / 4);
        expect(result.after.walBytes).toBe(0);
        expect(result.durationMs).toBeGreaterThanOrEqual(0);
        expect(pragma(store, 'auto_vacuum')).toBe(2);
        expect(
            (store.db.query('PRAGMA integrity_check').all() as { integrity_check: string }[]).map(
                r => r.integrity_check
            )
        ).toEqual(['ok']);
        expect((store.db.query('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n).toBe(500);
        expect(store.headCursor()).toBe(head);
        // The folder VACUUM used for its copy is gone, and the temp directory of SQLite is back to its own.
        expect(existsSync(join(dir, 'compact-tmp'))).toBe(false);
        expect(readdirSync(dir).filter(name => name.includes('tmp'))).toEqual([]);
        expect(store.db.query('PRAGMA temp_store_directory').get()).toBeNull();
        // The next event goes on from the head.
        expect(store.tx(() => store.emit('prj_a', { type: 'notice', level: 'info', text: 'after' })).cursor).toBe(
            head + 1
        );
        store.db.close();
    });

    test('is refused while agents are at work, and does not touch the file', () => {
        const store = oldDatabase(tempDir('compact-busy'));

        fill(store, 1000);
        store.db.run('DELETE FROM events WHERE cursor < 900');

        const before = databaseSize(store.db);

        expect(() => compactDatabase(store, 2)).toThrow(/still at work/);

        try {
            compactDatabase(store, 2);
        } catch (error) {
            expect(error).toMatchObject({ code: 'conflict', details: { reason: 'busy', activeRuns: 2 } });
        }

        expect(databaseSize(store.db)).toEqual(before);
        expect(pragma(store, 'auto_vacuum')).toBe(0);
        store.db.close();
    });

    test('is refused when the free disk is below what it needs, naming both', () => {
        const store = oldDatabase(tempDir('compact-disk'));

        fill(store, 1000);

        const needs = compactNeedsBytes(databaseSize(store.db));

        expect(needs).toBeGreaterThan(store.db.query('PRAGMA page_count').get() ? 0 : 1);

        try {
            compactDatabase(store, 0, () => needs - 1);
            throw new Error('was not refused');
        } catch (error) {
            expect(error).toMatchObject({
                code: 'conflict',
                details: { reason: 'disk', needsBytes: needs, freeBytes: needs - 1 },
            });
            expect((error as Error).message).toMatch(
                /^Not enough free disk to compact the database: it needs about .* GB and .* GB is free$/
            );
        }

        expect(pragma(store, 'auto_vacuum')).toBe(0);
        // Exactly what it needs is enough.
        expect(compactDatabase(store, 0, () => needs).after.freeBytes).toBe(0);
        store.db.close();
    });

    test('needs twice the pages in use, with a margin, as measured on a real database', () => {
        // 1.35 GB in use took 2.7 GB (peak extra disk), 3.5 GB in use took 7.1 GB: both 2.0 times.
        expect(compactNeedsBytes({ fileBytes: 0, walBytes: 0, freeBytes: 0, usedBytes: 1.35e9 })).toBeGreaterThan(
            2.7e9
        );
        expect(compactNeedsBytes({ fileBytes: 0, walBytes: 0, freeBytes: 0, usedBytes: 3.5e9 })).toBeGreaterThan(7.1e9);
    });

    test('a database that already reclaims is rewritten as well, with the same mode', () => {
        const store = new Store(openDatabase(join(tempDir('compact-again'), 'new.db')));

        fill(store, 1000);
        store.db.run('DELETE FROM events WHERE cursor < 900');

        expect(compactDatabase(store, 0).after.freeBytes).toBe(0);
        expect(pragma(store, 'auto_vacuum')).toBe(2);
        store.db.close();
    });

    test('a failing rewrite is reported without content, and leaves the folder and the temp directory of SQLite as they were', () => {
        const dir = tempDir('compact-fail');
        const store = oldDatabase(dir);
        const mine = join(dir, 'mine');

        mkdirSync(mine);
        store.db.run(`PRAGMA temp_store_directory = '${mine}'`);
        fill(store, 1000);
        store.db.run('DELETE FROM events WHERE cursor < 900');

        const real = store.db;
        const head = store.headCursor();
        // `VACUUM` fails the way a full disk makes it fail; everything else goes through.
        const failing = {
            db: new Proxy(real, {
                get(target, property) {
                    if (property === 'run') {
                        return (sql: string) => {
                            if (sql === 'VACUUM') throw new Error('database or disk is full');

                            return target.run(sql);
                        };
                    }

                    const value = Reflect.get(target, property, target);

                    return typeof value === 'function' ? value.bind(target) : value;
                },
            }),
        } as unknown as Store;

        try {
            compactDatabase(failing, 0);
            throw new Error('did not fail');
        } catch (error) {
            expect(error).toMatchObject({ code: 'unavailable' });
            expect((error as Error).message).toBe("Couldn't compact the database: database or disk is full");
        }

        // What the person had set for SQLite's temp files is what it is again, not nothing, and the folder of the copy is gone.
        expect(real.query('PRAGMA temp_store_directory').get()).toEqual({ temp_store_directory: mine });
        expect(existsSync(join(dir, 'compact-tmp'))).toBe(false);
        expect(store.headCursor()).toBe(head);
        expect(
            (real.query('PRAGMA integrity_check').all() as { integrity_check: string }[]).map(r => r.integrity_check)
        ).toEqual(['ok']);
        // The next compaction works as if nothing had happened.
        expect(compactDatabase(store, 0).after.freeBytes).toBe(0);
        expect(real.query('PRAGMA temp_store_directory').get()).toEqual({ temp_store_directory: mine });
        real.close();
    });

    test('in the middle of a sweep it converts the database, the sweep goes on and puts the checkpointing back as it was', async () => {
        const store = oldDatabase(tempDir('compact-sweep'));

        fill(store, 3000);

        const autoCheckpoint = pragma(store, 'wal_autocheckpoint');
        const head = store.headCursor();
        let compacted: DatabaseCompactResult | undefined;
        const result = await new EventLogPruner(store, {
            retentionMs: 0,
            now: () => Date.now() + 60_000,
            pauseMs: 0,
            chunkRows: 500,
            keepFreePages: 0,
            onChunk: chunk => {
                if (!compacted && chunk.deleted > 0) compacted = compactDatabase(store, 0);
            },
        }).sweep();

        expect(compacted).toBeDefined();
        expect(result.failed).toBe(false);
        // The rest of the sweep saw a database that reclaims, and returned what the later chunks freed.
        expect(pragma(store, 'auto_vacuum')).toBe(2);
        expect(result.reclaimedPages).toBeGreaterThan(0);
        expect(pragma(store, 'wal_autocheckpoint')).toBe(autoCheckpoint);
        expect(store.headCursor()).toBe(head);
        expect((store.db.query('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n).toBe(1);
        expect(
            (store.db.query('PRAGMA integrity_check').all() as { integrity_check: string }[]).map(
                r => r.integrity_check
            )
        ).toEqual(['ok']);
        store.db.close();
    });
});

describe('the pruner returns free pages in small steps', () => {
    const prune = (store: Store, options = {}) =>
        new EventLogPruner(store, { retentionMs: 0, now: () => Date.now() + 60_000, pauseMs: 0, ...options }).sweep();

    test('after its chunks, down to the pages it keeps, in a database that reclaims', async () => {
        const store = new Store(openDatabase(join(tempDir('reclaim'), 'new.db')));

        fill(store, 8000);

        const grown = databaseSize(store.db);
        const steps: number[] = [];
        const result = await prune(store, {
            reclaimStepPages: 100,
            keepFreePages: 50,
            onChunk: (chunk: { reclaimed?: number }) => {
                if (chunk.reclaimed) steps.push(chunk.reclaimed);
            },
        });

        expect(result.deleted).toBe(7999);
        expect(result.failed).toBe(false);
        expect(pragma(store, 'freelist_count')).toBe(50);
        expect(result.reclaimedPages).toBeGreaterThan(3000);
        expect(Math.max(...steps)).toBe(100);
        expect(steps.length).toBeGreaterThan(30);
        expect(databaseSize(store.db).fileBytes).toBeLessThan(grown.fileBytes / 4);
        expect((store.db.query('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe(
            'ok'
        );
        store.db.close();
    });

    test('and keeps them in a database that was made without the mode, until it is compacted', async () => {
        const store = oldDatabase(tempDir('reclaim-old'));

        fill(store, 4000);

        const result = await prune(store, { keepFreePages: 0 });

        expect(result.deleted).toBe(3999);
        expect(result.reclaimedPages).toBe(0);
        expect(pragma(store, 'freelist_count')).toBeGreaterThan(1500);
        store.db.close();
    });

    test('puts the checkpoint setting back and checkpoints in turns of its own', async () => {
        const store = new Store(openDatabase(join(tempDir('reclaim-wal'), 'new.db')));

        fill(store, 3000);

        const before = pragma(store, 'wal_autocheckpoint');
        const kinds: string[] = [];

        await prune(store, {
            reclaimStepPages: 50,
            keepFreePages: 0,
            chunkRows: 1000,
            onChunk: (chunk: { deleted: number; checkpoint?: boolean; reclaimed?: number }) =>
                kinds.push(chunk.checkpoint ? 'checkpoint' : chunk.reclaimed ? 'reclaim' : 'delete'),
        });

        expect(pragma(store, 'wal_autocheckpoint')).toBe(before);
        // No step follows another without a checkpoint between them.
        expect(kinds.some((kind, index) => kind !== 'checkpoint' && kinds[index + 1] === kind)).toBe(false);
        expect(kinds.filter(kind => kind === 'reclaim').length).toBeGreaterThan(10);
        store.db.close();
    });
});

describe('over HTTP', () => {
    let h: Harness | undefined;

    afterEach(async () => {
        await h?.stop();
        h = undefined;
    });

    const info = async () => (await (await h!.fetch('/v1/database')).json()) as DatabaseInfo;
    const compact = () => h!.fetch('/v1/database/compact', { method: 'POST' });

    test('GET /v1/database reads the size and says whether free pages return by themselves', async () => {
        h = await startHarness();

        expect(await info()).toMatchObject({ reclaims: true, activeRuns: 0 });
        // A new database lives mostly in its WAL until the first checkpoint.
        const size = await info();

        expect(size.fileBytes + size.walBytes).toBeGreaterThan(100_000);
        expect(size.compactNeedsBytes).toBeGreaterThan(0);
    });

    test('POST /v1/database/compact answers the sizes and the time, and the daemon works after it', async () => {
        h = await startHarness();

        const { id } = h.openRepo();

        h.ok('chat.create', { projectId: id, title: 'one' });

        const head = h.store.headCursor();
        const response = await compact();

        expect(response.status).toBe(200);

        const result = (await response.json()) as DatabaseCompactResult;

        expect(result.before.usedBytes).toBeGreaterThan(0);
        expect(result.after.usedBytes).toBeGreaterThan(0);
        expect(result.durationMs).toBeGreaterThanOrEqual(0);
        expect(h.store.headCursor()).toBe(head);

        // An event stream opened from the head, and a command after the compaction: both work.
        const stream = await h.fetch(`/v1/events?cursor=${head}`);

        expect(stream.status).toBe(200);
        h.ok('chat.create', { projectId: id, title: 'two' });
        expect(h.store.headCursor()).toBeGreaterThan(head);
        await stream.body?.cancel();
    });

    test('is refused with 409 while an agent works, and goes through once it has finished', async () => {
        const engine = new GateEngine();

        h = await startHarness({}, { engines: gateEngines(engine) });

        const { id } = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: id });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'keep working' });

        await waitFor(() => engine.isStarted('keep working'), 'the agent to start');

        const refused = await compact();

        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({
            ok: false,
            error: { code: 'conflict', details: { reason: 'busy', activeRuns: 1 } },
        });
        expect(await info()).toMatchObject({ activeRuns: 1 });

        engine.release('keep working');
        await waitFor(() => h!.run(runId).status === 'succeeded', 'the run to finish');

        expect((await compact()).status).toBe(200);
    });
});
