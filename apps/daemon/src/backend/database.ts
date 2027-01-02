import { Database } from 'bun:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import { SQL } from 'bun';

export type DatabaseBinding = string | number | bigint | boolean | null | Uint8Array;
export interface BackendTransaction {
    readonly dialect: 'sqlite' | 'postgres';
    one<Row = Record<string, unknown>>(query: string, bindings?: readonly DatabaseBinding[]): Promise<Row | null>;
    all<Row = Record<string, unknown>>(query: string, bindings?: readonly DatabaseBinding[]): Promise<Row[]>;
    execute(query: string, bindings?: readonly DatabaseBinding[]): Promise<number>;
    /** Work that may fail on its own: then only what it wrote is undone, the error is thrown, and the transaction can go on. */
    savepoint<T>(work: () => Promise<T>): Promise<T>;
}
export interface BackendDatabase {
    read<T>(work: (transaction: BackendTransaction) => Promise<T>): Promise<T>;
    write<T>(work: (transaction: BackendTransaction) => Promise<T>): Promise<T>;
    close(): Promise<void>;
}

/** App/protocol integers must be explicitly range checked before conversion; storage keeps int64 exact. */
export function databaseNumber(value: number | bigint): number {
    const number = Number(value);
    if (!Number.isSafeInteger(number)) throw new RangeError('Database integer exceeds the safe number range');
    return number;
}

/** Storage retains int64 exactly; application rows convert bigint columns to checked safe numbers. */
function databaseRow<Row>(row: Row): Row {
    if (row === null) return row;
    return Object.fromEntries(
        Object.entries(row as Record<string, unknown>).map(([key, value]) => [
            key,
            typeof value === 'bigint' ? databaseNumber(value) : value,
        ])
    ) as Row;
}

export async function queryOne<Row = Record<string, unknown>>(
    tx: BackendTransaction,
    query: string,
    bindings?: readonly DatabaseBinding[]
): Promise<Row | null> {
    return databaseRow(await tx.one<Row>(query, bindings));
}

export async function queryAll<Row = Record<string, unknown>>(
    tx: BackendTransaction,
    query: string,
    bindings?: readonly DatabaseBinding[]
): Promise<Row[]> {
    return (await tx.all<Row>(query, bindings)).map(databaseRow);
}

const scope = new AsyncLocalStorage<object>();

/** SQL is trusted application text using $1, $2, ...; values are always separate bindings.
 * No callback retries or network side effects belong inside these transactions.
 * Native driver errors are preserved for the service to classify, without leaking SQL to clients.
 */
class Transaction implements BackendTransaction {
    private active = true;
    private tail: Promise<unknown> = Promise.resolve();
    private failure: unknown;
    private failed = false;
    private savepoints = 0;
    constructor(
        readonly dialect: 'sqlite' | 'postgres',
        private readonly token: object,
        private readonly run: (
            query: string,
            bindings: readonly DatabaseBinding[],
            execute: boolean
        ) => Promise<{ rows: unknown[]; count: number }>
    ) {}
    private query(query: string, bindings: readonly DatabaseBinding[] = [], execute = false) {
        if (!this.active || scope.getStore() !== this.token)
            return Promise.reject(new Error('Transaction scope ended'));
        const result = this.tail.then(() => this.run(query, bindings, execute));
        this.tail = result.catch(error => {
            this.failed = true;
            this.failure = error;
        });
        return result;
    }
    async one<Row = Record<string, unknown>>(
        query: string,
        bindings?: readonly DatabaseBinding[]
    ): Promise<Row | null> {
        return (await this.all<Row>(query, bindings))[0] ?? null;
    }
    async all<Row = Record<string, unknown>>(query: string, bindings?: readonly DatabaseBinding[]): Promise<Row[]> {
        return (await this.query(query, bindings)).rows as Row[];
    }
    async execute(query: string, bindings?: readonly DatabaseBinding[]): Promise<number> {
        return (await this.query(query, bindings, true)).count;
    }
    async savepoint<T>(work: () => Promise<T>): Promise<T> {
        const name = `savepoint_${++this.savepoints}`;
        const hadFailed = this.failed;
        await this.execute(`SAVEPOINT ${name}`);
        try {
            const value = await work();
            await this.execute(`RELEASE SAVEPOINT ${name}`);
            return value;
        } catch (error) {
            await this.tail;
            this.failed = hadFailed;
            await this.execute(`ROLLBACK TO SAVEPOINT ${name}`);
            await this.execute(`RELEASE SAVEPOINT ${name}`);
            throw error;
        }
    }
    async finish() {
        this.active = false;
        await this.tail;
        if (this.failed) throw this.failure;
    }
}

abstract class Adapter implements BackendDatabase {
    protected closed = false;
    protected pending = new Set<Promise<unknown>>();
    protected abstract transaction<T>(write: boolean, work: (tx: BackendTransaction) => Promise<T>): Promise<T>;
    private start<T>(write: boolean, work: (tx: BackendTransaction) => Promise<T>): Promise<T> {
        if (this.closed) return Promise.reject(new Error('Database is closed'));
        if (scope.getStore()) return Promise.reject(new Error('Nested database transaction'));
        const result = this.transaction(write, work);
        this.pending.add(result);
        void result.finally(() => this.pending.delete(result)).catch(() => {});
        return result;
    }
    read<T>(work: (tx: BackendTransaction) => Promise<T>) {
        return this.start(false, work);
    }
    write<T>(work: (tx: BackendTransaction) => Promise<T>) {
        return this.start(true, work);
    }
    abstract close(): Promise<void>;
    protected async work<T>(
        dialect: BackendTransaction['dialect'],
        run: ConstructorParameters<typeof Transaction>[2],
        work: (tx: BackendTransaction) => Promise<T>
    ) {
        const token = {};
        const tx = new Transaction(dialect, token, run);
        try {
            return await scope.run(token, () => work(tx));
        } finally {
            await tx.finish();
        }
    }
}

/** Owns a dedicated connection; never wrap BackendStore.db while synchronous callers still use it. */
export class SqliteBackendDatabase extends Adapter {
    private readonly db: Database;
    private queue: Promise<unknown> = Promise.resolve();
    constructor(filename: string) {
        super();
        this.db = new Database(filename, { create: true, safeIntegers: true });
        this.db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000');
    }
    protected transaction<T>(write: boolean, work: (tx: BackendTransaction) => Promise<T>): Promise<T> {
        const result = this.queue.then(async () => {
            if (!write) this.db.exec('PRAGMA query_only=ON');
            try {
                this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
                try {
                    const value = await this.work(
                        'sqlite',
                        async (query, bindings, execute) => {
                            const named = Object.fromEntries(bindings.map((value, index) => [`$${index + 1}`, value]));
                            const statement = this.db.prepare(query);
                            try {
                                const args = bindings.length ? [named] : [];
                                if (!execute && statement.columnNames.length)
                                    return { rows: statement.all(...args), count: 0 };
                                return { rows: [], count: databaseNumber(statement.run(...args).changes) };
                            } finally {
                                statement.finalize();
                            }
                        },
                        work
                    );
                    this.db.exec('COMMIT');
                    return value;
                } catch (error) {
                    this.db.exec('ROLLBACK');
                    throw error;
                }
            } finally {
                if (!write) this.db.exec('PRAGMA query_only=OFF');
            }
        });
        this.queue = result.catch(() => {});
        return result;
    }
    async close() {
        if (scope.getStore()) throw new Error('Cannot close inside a transaction');
        this.closed = true;
        await this.queue;
        this.db.close();
    }
}

export class PostgresBackendDatabase extends Adapter {
    private readonly sql: SQL;
    constructor(url: string) {
        super();
        this.sql = new SQL(url, { bigint: true });
    }
    protected async transaction<T>(write: boolean, work: (tx: BackendTransaction) => Promise<T>): Promise<T> {
        const connection = await this.sql.reserve();
        try {
            await connection.unsafe(
                write ? 'BEGIN ISOLATION LEVEL READ COMMITTED' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
            );
            try {
                // One stable backend-wide lock, acquired before callback authorization/state reads.
                if (write) await connection.unsafe('SELECT pg_advisory_xact_lock(806, 1)');
                const result = await this.work(
                    'postgres',
                    async (query, bindings) => {
                        const rows = await connection.unsafe(query, [...bindings]);
                        return { rows: Array.from(rows), count: rows.count };
                    },
                    work
                );
                await connection.unsafe('COMMIT');
                return result;
            } catch (error) {
                await connection.unsafe('ROLLBACK');
                throw error;
            }
        } finally {
            connection.release();
        }
    }
    async close() {
        if (scope.getStore()) throw new Error('Cannot close inside a transaction');
        this.closed = true;
        await Promise.allSettled([...this.pending]);
        await this.sql.close();
    }
}
