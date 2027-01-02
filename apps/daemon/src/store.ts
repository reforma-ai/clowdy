import { AsyncLocalStorage } from 'node:async_hooks';

import {
    type ActorContext,
    type ChatOwner,
    canAccessProject,
    getChatOwner,
    getRunOwner,
    getWorkflowRunOwner,
    getWorkspaceOwner,
    isOwnerVisible,
    LOCAL_OWNER_ACTOR,
    toChatOwner,
} from './actor';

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

interface RawEventRow extends EventRow {
    type: string;
    owner_scoped: number;
    owner_backend_id: string | null;
    owner_user_id: string | null;
    owner_space_id: string | null;
}

function resolveEventOwner(
    db: Database,
    data: EventData,
    explicitOwner?: ChatOwner,
    ownerScoped = false
): { scoped: boolean; owner?: ChatOwner } {
    switch (data.type) {
        case 'chat.upserted':
            return { scoped: true, owner: explicitOwner ?? getChatOwner(db, data.chat.id) };
        case 'chat.deleted':
            return { scoped: true, owner: explicitOwner ?? getChatOwner(db, data.chatId) };
        case 'chat.pullRequests.changed':
        case 'chat.outputs.changed':
        case 'chat.ci.changed':
            return { scoped: true, owner: explicitOwner ?? getChatOwner(db, data.chatId) };
        case 'run.upserted':
            return {
                scoped: true,
                owner:
                    explicitOwner ??
                    (data.run.chatId ? getChatOwner(db, data.run.chatId) : getRunOwner(db, data.run.id)),
            };
        case 'stream.item':
            return { scoped: true, owner: explicitOwner ?? getRunOwner(db, data.item.runId) };
        case 'stream.truncated':
            return { scoped: true, owner: explicitOwner ?? getRunOwner(db, data.runId) };
        case 'backend.taskUpdate':
            return { scoped: true, owner: explicitOwner ?? getRunOwner(db, data.runId) };
        case 'workflow.run.upserted':
            return { scoped: true, owner: explicitOwner ?? getChatOwner(db, data.run.originChatId) };
        case 'workflow.call.upserted':
            return { scoped: true, owner: explicitOwner ?? getWorkflowRunOwner(db, data.runId) };
        case 'automation.run.upserted':
            return { scoped: true, owner: explicitOwner };
        case 'link.chatTask':
            return { scoped: true, owner: explicitOwner ?? getChatOwner(db, data.link.chatId) };
        case 'link.runTask':
            return { scoped: true, owner: explicitOwner ?? getRunOwner(db, data.link.runId) };
        case 'artifact.added':
            return data.artifact.runId
                ? { scoped: true, owner: explicitOwner ?? getRunOwner(db, data.artifact.runId) }
                : { scoped: false };
        case 'git.changed':
            return data.workspaceId
                ? { scoped: true, owner: explicitOwner ?? getWorkspaceOwner(db, data.workspaceId) }
                : { scoped: false };
        case 'chatRead.upserted':
        case 'composerDraft.upserted':
        case 'composerDraft.deleted':
        case 'newChatDraft.upserted':
        case 'newChatDraft.deleted':
        case 'projectOrder.upserted':
        case 'worktreeNames.upserted':
            return { scoped: true, owner: explicitOwner };
        case 'notice':
            return ownerScoped ? { scoped: true, owner: explicitOwner } : { scoped: false };
        default:
            return { scoped: false };
    }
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
    /** After every committed transaction: the daemon puts its checkpoints here (`db/checkpointer.ts`). */
    committed: () => void = () => undefined;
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
        this.committed();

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
    emit(
        projectId: string,
        data: EventData,
        key?: string,
        explicitOwner?: ChatOwner,
        ownerScoped = false
    ): ClowdyEvent {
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
        const { scoped, owner } = resolveEventOwner(this.db, data, explicitOwner, ownerScoped);
        const row = this.db
            .query(
                'INSERT INTO events (at, project_id, type, data, owner_scoped, owner_backend_id, owner_user_id, owner_space_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING cursor'
            )
            .get(
                at,
                projectId,
                data.type,
                JSON.stringify(data),
                scoped ? 1 : 0,
                scoped ? (owner?.backendId ?? null) : null,
                scoped ? (owner?.userId ?? null) : null,
                scoped ? (owner?.spaceId ?? null) : null
            ) as { cursor: number };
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

    eventsAfter(
        cursor: number,
        projectId: string | undefined,
        limit: number,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): ClowdyEvent[] {
        return this.eventRowsAfter(cursor, projectId, limit, actor).map(toEvent);
    }

    /** `eventsAfter` as stored, with `data` not parsed: what a stream sends on as it is. */
    eventRowsAfter(
        cursor: number,
        projectId: string | undefined,
        limit: number,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): EventRow[] {
        return this.eventBatchAfter(cursor, projectId, limit, actor).rows;
    }

    /**
     * Reads up to `limit` visible events strictly after `cursor` together with `nextCursor` (the highest raw event
     * cursor scanned) so stream cursors advance past filtered teammate/inaccessible events without spin-looping or
     * falling behind `floorCursor()`. The `stream.item` events up to `skipItemsUpTo` are left out.
     */
    eventBatchAfter(
        cursor: number,
        projectId: string | undefined,
        limit: number,
        actor: ActorContext = LOCAL_OWNER_ACTOR,
        skipItemsUpTo = 0
    ): { rows: EventRow[]; nextCursor: number } {
        const rows: EventRow[] = [];
        let nextCursor = cursor;
        const pageSize = Math.max(limit, 1);

        while (rows.length < pageSize) {
            const remaining = pageSize - rows.length;
            const skipPhase = nextCursor < skipItemsUpTo;
            const batch = (
                skipPhase
                    ? projectId === undefined
                        ? this.db
                              .query(
                                  "SELECT cursor, at, project_id, type, data, owner_scoped, owner_backend_id, owner_user_id, owner_space_id FROM events WHERE cursor > ? AND cursor <= ? AND type <> 'stream.item' ORDER BY cursor LIMIT ?"
                              )
                              .all(nextCursor, skipItemsUpTo, remaining)
                        : this.db
                              .query(
                                  "SELECT cursor, at, project_id, type, data, owner_scoped, owner_backend_id, owner_user_id, owner_space_id FROM events WHERE project_id = ? AND cursor > ? AND cursor <= ? AND type <> 'stream.item' ORDER BY cursor LIMIT ?"
                              )
                              .all(projectId, nextCursor, skipItemsUpTo, remaining)
                    : projectId === undefined
                      ? this.db
                            .query(
                                'SELECT cursor, at, project_id, type, data, owner_scoped, owner_backend_id, owner_user_id, owner_space_id FROM events WHERE cursor > ? ORDER BY cursor LIMIT ?'
                            )
                            .all(nextCursor, remaining)
                      : this.db
                            .query(
                                'SELECT cursor, at, project_id, type, data, owner_scoped, owner_backend_id, owner_user_id, owner_space_id FROM events WHERE project_id = ? AND cursor > ? ORDER BY cursor LIMIT ?'
                            )
                            .all(projectId, nextCursor, remaining)
            ) as RawEventRow[];

            if (batch.length === 0) {
                if (skipPhase) {
                    nextCursor = Math.max(nextCursor, skipItemsUpTo);
                    continue;
                }
                break;
            }

            for (const row of batch) {
                nextCursor = row.cursor;
                if (!canAccessProject(actor, row.project_id)) continue;
                if (actor.chatsOnly && (row.owner_scoped !== 1 || row.type.startsWith('automation.'))) continue;
                if (row.owner_scoped === 1) {
                    if (!isOwnerVisible(toChatOwner(row), actor)) continue;
                }
                rows.push({ cursor: row.cursor, at: row.at, project_id: row.project_id, data: row.data });
                if (rows.length >= pageSize) break;
            }

            if (batch.length < remaining) {
                if (skipPhase) {
                    nextCursor = Math.max(nextCursor, skipItemsUpTo);
                    continue;
                }
                break;
            }
        }

        // Nothing is left before `skipItemsUpTo` when the log ended: a tail of skipped items must not hold the cursor back.
        if (rows.length < pageSize) nextCursor = Math.max(nextCursor, skipItemsUpTo);

        return { rows, nextCursor };
    }

    /** Whether more than `count` `stream.item` events follow `cursor`. */
    hasMoreItemsAfter(cursor: number, count: number): boolean {
        const { found } = this.db
            .query(
                "SELECT COUNT(*) AS found FROM (SELECT 1 FROM events WHERE cursor > ? AND type = 'stream.item' LIMIT ?)"
            )
            .get(cursor, count + 1) as { found: number };
        return found > count;
    }

    /** Whether more than `count` non-`stream.item` events follow `cursor`. */
    hasMoreNonItemEventsAfter(cursor: number, count: number, projectId?: string): boolean {
        const { found } = (
            projectId === undefined
                ? this.db
                      .query(
                          "SELECT COUNT(*) AS found FROM (SELECT 1 FROM events WHERE cursor > ? AND type <> 'stream.item' LIMIT ?)"
                      )
                      .get(cursor, count + 1)
                : this.db
                      .query(
                          "SELECT COUNT(*) AS found FROM (SELECT 1 FROM events WHERE project_id = ? AND cursor > ? AND type <> 'stream.item' LIMIT ?)"
                      )
                      .get(projectId, cursor, count + 1)
        ) as { found: number };
        return found > count;
    }

    commandResult(requestId: string, actorKey = 'owner'): CommandResult | undefined {
        const row = this.db
            .query('SELECT result FROM commands WHERE actor_key = ? AND request_id = ?')
            .get(actorKey, requestId) as {
            result: string;
        } | null;

        return row ? (JSON.parse(row.result) as CommandResult) : undefined;
    }

    /** The other callers that have a result for this request ID, by their key. */
    otherCommandKeys(requestId: string, actorKey: string): string[] {
        const rows = this.db
            .query('SELECT actor_key FROM commands WHERE request_id = ? AND actor_key <> ?')
            .all(requestId, actorKey) as { actor_key: string }[];

        return rows.map(row => row.actor_key);
    }

    saveCommandResult(result: CommandResult, actorKey = 'owner'): void {
        this.db
            .query('INSERT INTO commands (actor_key, request_id, result, at) VALUES (?, ?, ?, ?)')
            .run(actorKey, result.requestId, JSON.stringify(result), Date.now());
    }
}

function guarded(fn: () => void): void {
    try {
        fn();
    } catch (error) {
        console.error('[clowdy] a post-commit callback failed:', error);
    }
}
