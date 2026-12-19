import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { databaseNumber, PostgresBackendDatabase, SqliteBackendDatabase } from '../src/backend/database';

import type { BackendDatabase, BackendTransaction } from '../src/backend/database';

const directory = mkdtempSync(join(tmpdir(), 'backend-adapter-'));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

for (const dialect of ['sqlite', 'postgres'] as const) {
    describe.skipIf(dialect === 'postgres' && !process.env.CLOWDY_ADAPTER_TEST_POSTGRES)(dialect, () => {
        let db: BackendDatabase;
        beforeAll(async () => {
            const url = process.env.CLOWDY_ADAPTER_TEST_POSTGRES;
            if (dialect === 'postgres' && !url) throw new Error('CLOWDY_ADAPTER_TEST_POSTGRES is required');
            db =
                dialect === 'sqlite'
                    ? new SqliteBackendDatabase(join(directory, 'test.sqlite'))
                    : new PostgresBackendDatabase(url!);
            await db.write(async tx => {
                await tx.execute('DROP TABLE IF EXISTS adapter_fixture');
                await tx.execute('CREATE TABLE adapter_fixture (id TEXT PRIMARY KEY, value BIGINT NOT NULL)');
                await tx.execute('INSERT INTO adapter_fixture VALUES ($1, $2)', ['counter', 0]);
            });
        });
        afterAll(async () => {
            await db?.close();
        });
        test('commits, reports affected rows and returns null for a missing row', async () => {
            expect(
                await db.write(tx => tx.execute('INSERT INTO adapter_fixture VALUES ($1, $2)', ['committed', 9]))
            ).toBe(1);
            expect(
                await db.read(tx =>
                    tx.one<Record<string, unknown>>('SELECT value FROM adapter_fixture WHERE id=$1', ['committed'])
                )
            ).toEqual({ value: 9n });
            expect(
                await db.read(tx =>
                    tx.one<Record<string, unknown>>('SELECT value FROM adapter_fixture WHERE id=$1', ['missing'])
                )
            ).toBeNull();
        });
        test('reports affected rows with RETURNING', async () => {
            expect(
                await db.write(tx =>
                    tx.execute('UPDATE adapter_fixture SET value=$2 WHERE id=$1 RETURNING value', ['committed', 9])
                )
            ).toBe(1);
        });
        test('rolls back a failed callback without retrying it', async () => {
            let attempts = 0;
            await expect(
                db.write(async tx => {
                    attempts++;
                    await tx.execute('INSERT INTO adapter_fixture VALUES ($1, $2)', ['rollback', 1]);
                    throw new Error('abort');
                })
            ).rejects.toThrow('abort');
            expect(attempts).toBe(1);
            expect(
                await db.read(tx =>
                    tx.one<Record<string, unknown>>('SELECT id FROM adapter_fixture WHERE id=$1', ['rollback'])
                )
            ).toBeNull();
        });
        test('binds numbered parameters by index when reordered and repeated', async () => {
            expect(
                await db.read(tx =>
                    tx.one<Record<string, unknown>>('SELECT $2 AS second, $1 AS first, $2 AS repeated', ['one', 'two'])
                )
            ).toEqual({ second: 'two', first: 'one', repeated: 'two' });
        });
        test('preserves exact int64 values', async () => {
            await db.write(tx =>
                tx.execute('INSERT INTO adapter_fixture VALUES ($1, $2)', ['large', 9007199254740993n])
            );
            expect(
                await db.read(tx =>
                    tx.one<Record<string, unknown>>('SELECT value FROM adapter_fixture WHERE id=$1', ['large'])
                )
            ).toEqual({
                value: 9007199254740993n,
            });
            expect(() => databaseNumber(9007199254740993n)).toThrow(RangeError);
            expect(databaseNumber(9007199254740991n)).toBe(9007199254740991);
        });
        test('serializes concurrent read-modify-write transactions', async () => {
            const increment = () =>
                db.write(async tx => {
                    const row = await tx.one<{ value: bigint }>('SELECT value FROM adapter_fixture WHERE id=$1', [
                        'counter',
                    ]);
                    await Promise.resolve();
                    await tx.execute('UPDATE adapter_fixture SET value=$2 WHERE id=$1', ['counter', row!.value + 1n]);
                });
            await Promise.all([increment(), increment(), increment()]);
            expect(
                await db.read(tx =>
                    tx.one<Record<string, unknown>>('SELECT value FROM adapter_fixture WHERE id=$1', ['counter'])
                )
            ).toEqual({
                value: 3n,
            });
        });
        test('rejects escaped transaction handles and nested transactions', async () => {
            let escaped!: BackendTransaction;
            await db.read(async tx => {
                escaped = tx;
                await expect(db.read(inner => inner.all('SELECT 1'))).rejects.toThrow();
            });
            await expect(escaped.all('SELECT 1')).rejects.toThrow();
        });
        test('read transactions reject writes', async () => {
            await expect(db.read(tx => tx.execute('DELETE FROM adapter_fixture'))).rejects.toThrow();
            expect(
                await db.read(tx =>
                    tx.one<Record<string, unknown>>('SELECT value FROM adapter_fixture WHERE id=$1', ['committed'])
                )
            ).toEqual({ value: 9n });
        });
        test('keeps reads coherent across a concurrent writer', async () => {
            let release!: () => void;
            let started!: () => void;
            const ready = new Promise<void>(resolve => {
                started = resolve;
            });
            const gate = new Promise<void>(resolve => {
                release = resolve;
            });
            const reading = db.read(async tx => {
                const first = await tx.one<Record<string, unknown>>('SELECT value FROM adapter_fixture WHERE id=$1', [
                    'committed',
                ]);
                started();
                await gate;
                const second = await tx.one<Record<string, unknown>>('SELECT value FROM adapter_fixture WHERE id=$1', [
                    'committed',
                ]);
                return [first, second];
            });
            await ready;
            const writing = db.write(tx =>
                tx.execute('UPDATE adapter_fixture SET value=$2 WHERE id=$1', ['committed', 10])
            );
            if (dialect === 'postgres') await writing;
            release();
            expect(await reading).toEqual([{ value: 9n }, { value: 9n }]);
            await writing;
            expect(
                await db.read(tx =>
                    tx.one<Record<string, unknown>>('SELECT value FROM adapter_fixture WHERE id=$1', ['committed'])
                )
            ).toEqual({ value: 10n });
        });
    });
}
