import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { SQL } from 'bun';

import { SCHEMA_VERSION } from '../sqlite';
import { INSERTION_ORDER_TABLES, initializePostgres, SQLITE_SCHEMA, TABLES } from './schema';

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const fingerprint = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
// Preserve literals exactly: changing a CHECK literal or a default is schema drift.
const normalize = (sql: string) => {
    const tokens = (sql.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|`[^`]*`|\[[^\]]*\]|\w+|[^\s]/g) ?? []).map(token =>
        token.startsWith("'") ? token : token.replace(/^["`[]|["`\]]$/g, '').toLowerCase()
    );
    return JSON.stringify(
        tokens.filter(
            (token, index) =>
                token !== ';' &&
                !(token === 'if' && tokens[index + 1] === 'not' && tokens[index + 2] === 'exists') &&
                !(token === 'not' && tokens[index - 1] === 'if' && tokens[index + 1] === 'exists') &&
                !(token === 'exists' && tokens[index - 2] === 'if' && tokens[index - 1] === 'not')
        )
    );
};

export class SnapshotImportError extends Error {
    constructor(
        readonly code: string,
        message: string
    ) {
        super(message);
        this.name = 'SnapshotImportError';
    }
}

function refuse(code: string, message: string): never {
    throw new SnapshotImportError(code, message);
}

function digestRow(values: unknown[]): string {
    const hash = createHash('sha256');
    for (const value of values) {
        let bytes: Buffer;
        let kind: string;
        if (value === null) {
            kind = 'null';
            bytes = Buffer.alloc(0);
        } else if (typeof value === 'bigint') {
            kind = 'integer';
            bytes = Buffer.from(value.toString());
        } else if (typeof value === 'string') {
            kind = 'text';
            bytes = Buffer.from(value);
        } else if (value instanceof Uint8Array) {
            kind = 'blob';
            bytes = Buffer.from(value);
        } else {
            return refuse('unsupported_value', 'Unsupported storage value; inspect the snapshot types before retrying');
        }
        hash.update(`${kind}:${bytes.length}:`).update(bytes);
    }
    return hash.digest('hex');
}

/** Offline only: supply a standalone snapshot and a dedicated empty PostgreSQL database, with bigint:true. */
export async function importSqliteSnapshot(sql: SQL, snapshotPath: string): Promise<void> {
    let db: Database | undefined;
    let stage = 'opening snapshot';
    try {
        if (!statSync(snapshotPath).isFile()) refuse('snapshot_file', 'Supply a regular SQLite snapshot file');
        for (const suffix of ['-wal', '-shm', '-journal']) {
            if (existsSync(snapshotPath + suffix))
                refuse('snapshot_sidecar', 'Supply a standalone offline snapshot without journal or WAL sidecars');
        }
        const before = fingerprint(snapshotPath);
        db = new Database(snapshotPath, { readonly: true, safeIntegers: true });
        db.exec('BEGIN');
        const version = db.query('PRAGMA user_version').get() as { user_version: bigint };
        if (version.user_version !== BigInt(SCHEMA_VERSION))
            refuse('snapshot_version', `Expected SQLite schema ${SCHEMA_VERSION}; use a matching importer`);
        if ((db.query('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check !== 'ok')
            refuse('snapshot_integrity', 'SQLite integrity check failed; recover a healthy snapshot');
        if (db.query('PRAGMA foreign_key_check').all().length)
            refuse('snapshot_integrity', 'Snapshot has broken foreign keys; repair the source before exporting');
        const actual = db
            .query("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
            .all() as { type: string; name: string; tbl_name: string; sql: string }[];
        const expected = new Map(SQLITE_SCHEMA.map(object => [object.name, object]));
        for (const object of actual) {
            const canonical = expected.get(object.name);
            if (!canonical || canonical.type !== object.type || normalize(canonical.sql) !== normalize(object.sql))
                refuse(
                    'schema_drift',
                    `Snapshot schema differs from the schema ${SCHEMA_VERSION} baseline; compare its DDL before retrying`
                );
            expected.delete(object.name);
        }
        if (expected.size)
            refuse(
                'schema_drift',
                `Snapshot is missing schema ${SCHEMA_VERSION} objects; use a complete backend snapshot`
            );
        const source = db;
        stage = 'checking destination';
        await sql.begin(async tx => {
            await tx.unsafe(
                "SET LOCAL search_path TO public, pg_catalog; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='120s'"
            );
            await tx`SELECT pg_advisory_xact_lock(805807)`;
            const sessions =
                await tx`SELECT 1 FROM pg_stat_activity WHERE datid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND pid<>pg_backend_pid()`;
            if (sessions.length)
                refuse('destination_live', 'Destination has other sessions; stop all clients and retry');
            const objects =
                await tx`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%' LIMIT 1`;
            const functions =
                await tx`SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') LIMIT 1`;
            if (objects.length || functions.length)
                refuse(
                    'destination_populated',
                    'Destination must be a fresh empty database; never import over an existing backend'
                );
            const probe = await tx`SELECT 1::bigint AS value`;
            if (typeof probe[0].value !== 'bigint')
                refuse('bigint_required', 'Create the Bun SQL client with bigint:true');
            stage = 'initializing baseline';
            await initializePostgres(tx);
            await tx.unsafe('SET CONSTRAINTS ALL DEFERRED');
            for (const table of TABLES) {
                stage = `copying table ${table.name}`;
                const preservesOrder = INSERTION_ORDER_TABLES.has(table.name);
                const importedColumns = preservesOrder
                    ? [...table.columns, { name: 'insertionOrder', type: 'INTEGER', pk: 0 }]
                    : table.columns;
                const columns = importedColumns.map(column => quote(column.name)).join(',');
                const hashes: string[] = [];
                const textColumns = table.columns.filter(column => column.type === 'TEXT');
                const rawText = textColumns.map(column => `CAST(${quote(column.name)} AS BLOB)`).join(',');
                for (const raw of source
                    .query(
                        `SELECT ${table.columns.map(column => quote(column.name)).join(',')}${preservesOrder ? ',rowid' : ''}${rawText ? `,${rawText}` : ''} FROM ${quote(table.name)}`
                    )
                    .values()) {
                    const row = raw.slice(0, importedColumns.length);
                    textColumns.forEach((column, index) => {
                        const value = row[table.columns.indexOf(column)];
                        const bytes = raw[importedColumns.length + index];
                        if (
                            typeof value === 'string' &&
                            (!(bytes instanceof Uint8Array) || !Buffer.from(value).equals(bytes))
                        )
                            refuse(
                                'unsupported_value',
                                `Invalid UTF-8 in ${table.name}.${column.name}; repair the source before retrying`
                            );
                    });
                    row.forEach((value, index) => {
                        const column = importedColumns[index]!;
                        const valid =
                            (value === null && !column.pk) ||
                            (column.type === 'INTEGER'
                                ? typeof value === 'bigint'
                                : column.type === 'TEXT'
                                  ? typeof value === 'string' && !value.includes('\0')
                                  : column.type === 'BLOB' && value instanceof Uint8Array);
                        if (!valid)
                            refuse(
                                'unsupported_value',
                                `Unsupported value type in ${table.name}.${column.name}; repair the source before retrying`
                            );
                    });
                    hashes.push(digestRow(row));
                    await tx.unsafe(
                        `INSERT INTO ${quote(table.name)} (${columns}) VALUES (${row.map((_, index) => `$${index + 1}`).join(',')})`,
                        row
                    );
                }
                const copied = await tx.unsafe(`SELECT ${columns} FROM ${quote(table.name)}`);
                const targetHashes = copied
                    .map((row: Record<string, unknown>) => digestRow(importedColumns.map(column => row[column.name])))
                    .sort();
                if (JSON.stringify(hashes.sort()) !== JSON.stringify(targetHashes))
                    refuse(
                        'content_mismatch',
                        `Content verification failed for ${table.name}; destination rolled back`
                    );
                const sequenceColumn = preservesOrder ? 'insertionOrder' : table.sequenceColumn;
                if (sequenceColumn) {
                    const sequence = preservesOrder
                        ? null
                        : (source.query('SELECT seq FROM sqlite_sequence WHERE name=?').get(table.name) as {
                              seq: bigint;
                          } | null);
                    const max = source
                        .query(
                            `SELECT max(${quote(preservesOrder ? 'rowid' : sequenceColumn)}) AS value FROM ${quote(table.name)}`
                        )
                        .get() as { value: bigint | null };
                    const high = [0n, sequence?.seq ?? 0n, max.value ?? 0n].reduce((a, b) => (a > b ? a : b));
                    if (high >= 9223372036854775807n)
                        refuse(
                            'sequence_exhausted',
                            `Identity sequence exhausted for ${table.name}; resolve before migration`
                        );
                    const identity =
                        await tx`SELECT pg_get_serial_sequence(${quote(table.name)}, ${sequenceColumn}) AS name`;
                    // The sequence name is returned by PostgreSQL; quote each qualified component.
                    const name = identity[0].name as string;
                    await tx.unsafe(
                        `ALTER SEQUENCE ${name
                            .split('.')
                            .map(part => quote(part.replaceAll('"', '')))
                            .join('.')} RESTART WITH ${high + 1n}`
                    );
                }
            }
            stage = 'validating copied relationships';
            await tx.unsafe('SET CONSTRAINTS ALL IMMEDIATE');
            if (fingerprint(snapshotPath) !== before)
                refuse('snapshot_changed', 'Snapshot changed during import; export an offline copy and retry');
        });
    } catch (error) {
        if (error instanceof SnapshotImportError) throw error;
        // Driver errors may contain credentials, SQL parameters, or row contents. Never forward them.
        throw new SnapshotImportError(
            'import_failed',
            `Import failed while ${stage}; destination transaction rolled back; inspect source types and database permissions`
        );
    } finally {
        db?.close();
    }
}

if (import.meta.main) {
    const url = process.env.CLOWDY_BACKEND_POSTGRES_URL;
    const path = process.argv[2];
    if (!url || !path) {
        console.error('Set CLOWDY_BACKEND_POSTGRES_URL and supply a standalone SQLite snapshot path');
        process.exitCode = 1;
    } else {
        let sql: SQL | undefined;
        try {
            sql = new SQL({ url, bigint: true, max: 1 });
            await importSqliteSnapshot(sql, path);
            console.log('Snapshot imported and verified');
        } catch (error) {
            console.error(error instanceof SnapshotImportError ? error.message : 'Import failed');
            process.exitCode = 1;
        } finally {
            await sql?.close();
        }
    }
}
