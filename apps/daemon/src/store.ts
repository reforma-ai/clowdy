import { AsyncLocalStorage } from 'node:async_hooks';

import type { Database } from 'bun:sqlite';
import type { ClowdyEvent, CommandResult, EngineId, EventData } from '@clowdy/protocol';
import type { LatePromptSuggestion } from './engine/types';

export type EventListener = (events: ClowdyEvent[]) => void;

/** How many keys `emit` remembers the newest event of: the streams at work are a few dozen, and a key forgotten only leaves its last event in the log. */
const NEWEST_KEYS_KEPT = 4_096;

/** An event as the log stores it: `data` is the event's data serialized once, when it was emitted. */
export interface EventRow {
    cursor: number;
    at: number;
    project_id: string;
    data: string;
}

const toEvent = (row: EventRow): ClowdyEvent => ({
    cursor: row.cursor,
    at: row.at,
    projectId: row.project_id,
    data: JSON.parse(row.data) as EventData,
});

/**
 * The write path. Every mutation runs in `tx`, and every state change inserts its event row in that same
 * transaction through `emit`, so the log and the state cannot disagree. Work that must not happen when the
 * transaction rolls back (starting a run, waking subscribers) goes through `afterCommit`.
 *
 * Everything is synchronous: never await inside a transaction.
 */
export class Store {
    /** Internal execution context, never populated from a command or HTTP request. */
    private readonly worktreeRemovalContext = new AsyncLocalStorage<{ operationId: string; active: boolean }>();

    async withWorktreeRemoval<T>(operationId: string, execute: () => Promise<T>): Promise<T> {
        const context = { operationId, active: true };
        try {
            return await this.worktreeRemovalContext.run(context, execute);
        } finally {
            // Asynchronous cleanup spawned by native hooks cannot retain bypass authority after execution ends.
            context.active = false;
        }
    }

    get worktreeRemovalOperationId(): string | undefined {
        const context = this.worktreeRemovalContext.getStore();
        return context?.active ? context.operationId : undefined;
    }

    /** Refuses destructive operations until matching retained agent processes have stopped. */
    assertIdleSessionsStopped: (target: { chatIds?: ReadonlySet<string>; projectId?: string; path?: string }) => void =
        () => undefined;
    private depth = 0;
    private pending: ClowdyEvent[] = [];
    private callbacks: (() => void)[] = [];
    private rollbackCallbacks: (() => void)[] = [];
    private listeners = new Set<EventListener>();
    /** The cursor of the newest event each key was emitted with (`emit`), in the order the keys were last used: committed ones, and the ones of the open transaction. */
    private newest = new Map<string, number>();
    private pendingNewest = new Map<string, number>();
    /** Called inside a write transaction after its changes and before commit. */
    beforeCommit: (events: readonly ClowdyEvent[]) => void = () => undefined;
    /** Request a readiness check after a transaction changes internal delivery state. */
    activitySettled: () => void = () => undefined;
    /** Predictions are not persisted or replayed with the transcript or the event log. */
    readonly promptSuggestions = new Map<string, { finishedAt: number; prediction: string | LatePromptSuggestion }>();

    forgetPromptSuggestion(runId: string): void {
        const previous = this.promptSuggestions.get(runId);
        this.promptSuggestions.delete(runId);
        if (previous && typeof previous.prediction !== 'string') previous.prediction.cancel();
    }

    rememberPromptSuggestion(runId: string, finishedAt: number, prediction: string | LatePromptSuggestion): void {
        this.forgetPromptSuggestion(runId);
        this.promptSuggestions.set(runId, { finishedAt, prediction });
        if (this.promptSuggestions.size > 128) {
            const oldest = this.promptSuggestions.keys().next().value;
            if (oldest !== undefined) this.forgetPromptSuggestion(oldest);
        }
    }

    /**
     * Whether the engine `id` can fork its sessions at rewind points (`AgentEngine.canFork`). The daemon sets it once its engines exist; until then, and in a
     * store nobody wired, no engine can. A stream item says `canFork` and `canEdit` by it, read each time an item is listed or published and never stored,
     * so an agent whose flag is switched off stops offering both for the chats it already has.
     */
    forkable: (engine: EngineId) => boolean = () => false;

    constructor(readonly db: Database) {}

    /** Runs `fn` in a transaction. Nested calls join the outer transaction; an exception rolls everything back. */
    tx<T>(fn: () => T): T {
        if (this.depth > 0) {
            return fn();
        }

        this.depth = 1;

        let result: T;

        try {
            result = this.db
                .transaction(() => {
                    const value = fn();
                    this.beforeCommit(this.pending.slice());
                    return value;
                })
                .immediate();
        } catch (error) {
            this.pending = [];
            this.callbacks = [];
            const rollbackCallbacks = this.rollbackCallbacks;
            this.rollbackCallbacks = [];
            for (const callback of rollbackCallbacks) guarded(callback);
            // A rolled back event leaves no cursor behind, and the number may be given to another one.
            this.pendingNewest.clear();
            throw error;
        } finally {
            this.depth = 0;
        }

        const { pending, callbacks } = this;

        this.pending = [];
        this.callbacks = [];
        this.rollbackCallbacks = [];
        this.keepNewest();

        for (const callback of callbacks) {
            guarded(callback);
        }

        if (pending.length > 0) {
            for (const listener of this.listeners) {
                guarded(() => listener(pending));
            }
        }

        return result;
    }

    /** Runs `fn` against one consistent view of the database. */
    read<T>(fn: () => T): T {
        return this.depth > 0 ? fn() : this.db.transaction(fn).deferred();
    }

    /**
     * Appends an event to the log. Must be called inside `tx`.
     *
     * `key` names a thing whose every event says all of it (a `stream.item` carries its whole item): the log keeps the newest event of a key, and the one before it is
     * deleted in the same transaction, so a thing that changes a hundred times leaves one event behind, not a hundred. A client that reads the log from a cursor gets
     * the newest event and ends where one that read them all ends, because the newest says everything the others said. Listeners and `beforeCommit` still get every event.
     * A key the store does not remember (after a restart, or a long while) only leaves the event before it in the log.
     */
    emit(projectId: string, data: EventData, key?: string): ClowdyEvent {
        if (this.depth === 0) {
            throw new Error('emit() called outside a transaction');
        }

        if (data.type === 'stream.item' || data.type === 'stream.truncated') {
            const runId = data.type === 'stream.item' ? data.item.runId : data.runId;
            this.db
                .query('INSERT OR IGNORE INTO history_state (run_id, epoch) VALUES (?, ?)')
                .run(runId, crypto.randomUUID());
            const { revision } = this.db
                .query('UPDATE history_state SET revision = revision + 1 WHERE run_id = ? RETURNING revision')
                .get(runId) as { revision: number };
            const change = data.type === 'stream.item' ? { itemId: data.item.id } : { fromSeq: data.fromSeq };
            this.db.query('INSERT INTO history_changes VALUES (?, ?, ?)').run(runId, revision, JSON.stringify(change));
            this.db
                .query('DELETE FROM history_changes WHERE run_id = ? AND revision <= ?')
                .run(runId, revision - 10000);
        }

        const at = Date.now();
        const row = this.db
            .query('INSERT INTO events (at, project_id, type, data) VALUES (?, ?, ?, ?) RETURNING cursor')
            .get(at, projectId, data.type, JSON.stringify(data)) as { cursor: number };
        const event: ClowdyEvent = { cursor: row.cursor, at, projectId, data };

        if (key !== undefined) {
            const before = this.pendingNewest.get(key) ?? this.newest.get(key);

            // The type is a belt: a cursor is never given twice, so the row at `before` is the event of this key or none.
            if (before !== undefined)
                this.db.query('DELETE FROM events WHERE cursor = ? AND type = ?').run(before, data.type);

            this.pendingNewest.set(key, row.cursor);
        }

        this.pending.push(event);

        return event;
    }

    /** The keys of a committed transaction: what each one was last emitted with, the least recently used forgotten past `NEWEST_KEYS_KEPT`. */
    private keepNewest(): void {
        for (const [key, cursor] of this.pendingNewest) {
            this.newest.delete(key);
            this.newest.set(key, cursor);
        }

        this.pendingNewest.clear();

        for (const key of this.newest.keys()) {
            if (this.newest.size <= NEWEST_KEYS_KEPT) break;

            this.newest.delete(key);
        }
    }

    /** Runs `fn` once the outermost transaction commits; right away outside a transaction. Dropped on rollback. */
    afterCommit(fn: () => void): void {
        if (this.depth === 0) {
            guarded(fn);
        } else {
            this.callbacks.push(fn);
        }
    }

    /** Undo external resources if the outermost transaction fails. */
    afterRollback(fn: () => void): void {
        if (this.depth === 0) throw new Error('afterRollback requires a transaction');
        this.rollbackCallbacks.push(fn);
    }

    /** Calls `listener` with the events of every committed transaction. Returns the unsubscribe function. */
    subscribe(listener: EventListener): () => void {
        this.listeners.add(listener);

        return () => this.listeners.delete(listener);
    }

    /**
     * The cursor of the newest event; 0 for a log that never held one. It never goes back: the pruner keeps the newest row, and a log with no row left
     * still answers from the sequence of the table, so a snapshot's cursor stays a place the log can be resumed from.
     */
    headCursor(): number {
        return (
            this.db
                .query(
                    `SELECT COALESCE((SELECT MAX(cursor) FROM events), (SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0) AS cursor`
                )
                .get() as { cursor: number }
        ).cursor;
    }

    /**
     * The lowest cursor a client can resume from without missing an event: the one just before the oldest event the log still holds (0 while nothing
     * was pruned). A stream that resumes from a lower cursor would skip the events the pruner removed, so it is refused (`GET /v1/events` answers 410).
     */
    floorCursor(): number {
        const row = this.db.query('SELECT MIN(cursor) AS oldest FROM events').get() as { oldest: number | null };

        return row.oldest === null ? this.headCursor() : row.oldest - 1;
    }

    eventsAfter(cursor: number, projectId: string | undefined, limit: number): ClowdyEvent[] {
        return this.eventRowsAfter(cursor, projectId, limit).map(toEvent);
    }

    /** `eventsAfter` as stored, with `data` not parsed: what a stream sends on as it is. */
    eventRowsAfter(cursor: number, projectId: string | undefined, limit: number): EventRow[] {
        const columns = 'SELECT cursor, at, project_id, data FROM events WHERE cursor > ?';

        return (
            projectId === undefined
                ? this.db.query(`${columns} ORDER BY cursor LIMIT ?`).all(cursor, limit)
                : this.db.query(`${columns} AND project_id = ? ORDER BY cursor LIMIT ?`).all(cursor, projectId, limit)
        ) as EventRow[];
    }

    commandResult(requestId: string): CommandResult | undefined {
        const row = this.db.query('SELECT result FROM commands WHERE request_id = ?').get(requestId) as {
            result: string;
        } | null;

        return row ? (JSON.parse(row.result) as CommandResult) : undefined;
    }

    saveCommandResult(result: CommandResult): void {
        this.db
            .query('INSERT INTO commands (request_id, result, at) VALUES (?, ?, ?)')
            .run(result.requestId, JSON.stringify(result), Date.now());
    }
}

function guarded(fn: () => void): void {
    try {
        fn();
    } catch (error) {
        console.error('[clowdy] a post-commit callback failed:', error);
    }
}
