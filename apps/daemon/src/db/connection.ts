import { Database } from 'bun:sqlite';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { MIGRATIONS } from './migrations';

import type { Migration } from './migrations';

const MEMORY = ':memory:';

/** Opens the database (WAL, foreign keys) and brings its schema up to date. */
export function openDatabase(path: string, migrations: Migration[] = MIGRATIONS): Database {
    if (path !== MEMORY) {
        mkdirSync(dirname(path), { recursive: true });
    }

    const db = new Database(path, { create: true });

    // Only a database with nothing in it takes the mode (it is part of the file's header, written with the first table): one made earlier is converted by the compaction
    // (`maintenance/database.ts`). Before the journal mode, which writes the header too.
    if ((db.query('PRAGMA page_count').get() as { page_count: number }).page_count === 0) {
        db.run('PRAGMA auto_vacuum = INCREMENTAL');
    }

    if (path !== MEMORY) {
        db.run('PRAGMA journal_mode = WAL');
        db.run('PRAGMA synchronous = NORMAL');
    }

    db.run('PRAGMA foreign_keys = ON');
    db.run('PRAGMA busy_timeout = 5000');
    migrate(db, migrations, path);

    return db;
}

/**
 * Applies pending migrations, each in its own transaction. A database that already holds data (version > 0) is
 * copied to `<path>.bak-v<version>` first, so a bad migration never costs the user's history. Once they all commit,
 * that copy is the only one kept. A migration that throws leaves every copy where it was. An open with nothing
 * pending also leaves only the newest copy, so backups from earlier upgrades do not pile up.
 */
function migrate(db: Database, migrations: Migration[], path: string): void {
    const current = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version;
    const latest = migrations.at(-1)?.version ?? 0;

    if (current > latest) {
        throw new Error(
            `The database is at version ${current}, newer than this daemon understands (${latest}). Update the daemon.`
        );
    }

    const pending = migrations.filter(migration => migration.version > current);

    if (pending.length === 0) {
        if (path !== MEMORY) pruneMigrationBackups(path);
        return;
    }

    let backup: string | undefined;

    if (current > 0 && path !== MEMORY) {
        backup = `${path}.bak-v${current}`;

        rmSync(backup, { force: true });
        db.run(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
    }

    for (const migration of pending) {
        // The pragma does nothing inside a transaction.
        if (migration.rebuildsTables) {
            db.run('PRAGMA foreign_keys = OFF');
        }

        try {
            db.transaction(() => {
                migration.up(db);

                if (migration.rebuildsTables && db.query('PRAGMA foreign_key_check').all().length > 0) {
                    throw new Error(`Migration ${migration.version} left rows that point at nothing`);
                }

                db.run(`PRAGMA user_version = ${migration.version}`);
            })();
        } finally {
            if (migration.rebuildsTables) {
                db.run('PRAGMA foreign_keys = ON');
            }
        }
    }

    if (path !== MEMORY) pruneMigrationBackups(path, backup);
}

/** Deletes every `<path>.bak-v<version>` except `keep`, or except the newest version when `keep` was not written this open. */
function pruneMigrationBackups(path: string, keep?: string): void {
    const prefix = `${basename(path)}.bak-v`;
    const dir = dirname(path);
    const found: { name: string; version: number }[] = [];

    for (const name of readdirSync(dir)) {
        const version = /^(\d+)$/.exec(name.slice(prefix.length));

        if (!name.startsWith(prefix) || !version) continue;

        found.push({ name, version: Number(version[1]) });
    }

    if (found.length <= 1) return;

    const newest = found.reduce((best, file) => (file.version > best.version ? file : best));
    const kept = keep !== undefined ? basename(keep) : newest.name;

    for (const file of found) {
        if (file.name !== kept) rmSync(join(dir, file.name), { force: true });
    }
}
