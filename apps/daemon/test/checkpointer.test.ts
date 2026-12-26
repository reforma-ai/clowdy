import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { Checkpointer } from '../src/db/checkpointer';
import { openDatabase } from '../src/db/connection';
import { Store } from '../src/store';
import { cleanTempDirs, tempDir, waitFor } from './helpers';

afterAll(cleanTempDirs);

const autoCheckpoint = (db: Database) =>
    (db.query('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint: number }).wal_autocheckpoint;

/** What the file holds without its WAL, read from a copy of it alone. */
async function inFile(path: string): Promise<string[]> {
    const copy = join(tempDir(), 'copy.db');

    await Bun.write(copy, Bun.file(path));

    const db = new Database(copy);
    const rows = db.query('SELECT id FROM projects ORDER BY id').all() as { id: string }[];

    db.close();

    return rows.map(row => row.id);
}

const addProject = (store: Store, id: string) =>
    store.tx(() =>
        store.db.query('INSERT INTO projects (id, name, task_prefix, created_at) VALUES (?, ?, ?, 1)').run(id, id, id)
    );

describe('the checkpoint worker', () => {
    test('puts committed work into the file after a commit, and leaves the commit itself without a checkpoint', async () => {
        const path = join(tempDir(), 'clowdy.db');
        const store = new Store(openDatabase(path));
        const checkpointer = new Checkpointer(store.db, { delayMs: 10 });

        checkpointer.start();
        store.committed = () => checkpointer.schedule();
        expect(checkpointer.active).toBe(true);
        expect(autoCheckpoint(store.db)).toBeGreaterThan(1000);

        addProject(store, 'prj_1');
        await Bun.sleep(30);
        await checkpointer.run();
        expect(await inFile(path)).toEqual(['prj_1']);

        await checkpointer.stop();
        store.db.close();
    });

    test('lets the daemon close as the last connection, with nothing left beside the file, and does nothing after', async () => {
        const path = join(tempDir(), 'clowdy.db');
        const store = new Store(openDatabase(path));
        const checkpointer = new Checkpointer(store.db);

        checkpointer.start();
        store.committed = () => checkpointer.schedule();
        addProject(store, 'prj_1');
        await checkpointer.stop();
        addProject(store, 'prj_2');
        await checkpointer.run();
        await checkpointer.stop();
        store.db.close();

        expect(!existsSync(`${path}-wal`) || statSync(`${path}-wal`).size === 0).toBe(true);
        expect(await inFile(path)).toEqual(['prj_1', 'prj_2']);
    });

    test('goes back to the checkpoints of the daemon connection when the worker fails', async () => {
        const errors = spyOn(console, 'error').mockImplementation(() => undefined);
        const missing = { filename: join(tempDir(), 'none', 'clowdy.db'), run: () => undefined };
        const pragmas: string[] = [];
        const checkpointer = new Checkpointer({
            ...missing,
            run: (sql: string) => void pragmas.push(sql),
        } as unknown as Database);

        checkpointer.start();
        await waitFor(() => !checkpointer.active, 'the worker to give up');
        await checkpointer.run();
        expect(pragmas.at(-1)).toBe('PRAGMA wal_autocheckpoint = 1000');
        await checkpointer.stop();
        errors.mockRestore();
    });

    test('has nothing to do for a database in memory', () => {
        const db = openDatabase(':memory:');
        const checkpointer = new Checkpointer(db);

        checkpointer.start();
        expect(checkpointer.active).toBe(false);
        db.close();
    });
});
