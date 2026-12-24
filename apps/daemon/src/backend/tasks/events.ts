import { queryAll, queryOne } from '../database';
import { newId, queryByTaskIds, spacePrefix } from './context';

import type { BackendActor, BackendTask, BackendTaskEvent, TaskEventField } from '@clowdy/protocol';
import type { BackendTransaction, DatabaseBinding } from '../database';

const INSERT_CHUNK_SIZE = 200;

export type NewTaskEvent = Omit<BackendTaskEvent, 'id'>;

interface TaskEventRow extends Omit<BackendTaskEvent, 'actor' | 'field' | 'from' | 'to'> {
    actor: string;
    field: TaskEventField | null;
    fromValue: string | null;
    toValue: string | null;
}

/** Appends events in the given order; run it inside the write that makes the change, so both land or neither does. */
export async function recordTaskEvents(tx: BackendTransaction, events: readonly NewTaskEvent[]): Promise<void> {
    for (let offset = 0; offset < events.length; offset += INSERT_CHUNK_SIZE) {
        const bindings: DatabaseBinding[] = [];
        const values = events.slice(offset, offset + INSERT_CHUNK_SIZE).map(event => {
            const first = bindings.length + 1;
            bindings.push(
                newId('tev'),
                event.taskId,
                JSON.stringify(event.actor),
                event.kind,
                event.field ?? null,
                event.from ?? null,
                event.to ?? null,
                event.createdAt
            );
            return `(${Array.from({ length: 8 }, (_, index) => `$${first + index}`).join(',')})`;
        });
        await tx.execute(
            `INSERT INTO task_events (id,"taskId",actor,kind,field,"fromValue","toValue","createdAt") VALUES ${values.join(',')}`,
            bindings
        );
    }
}

/** The task's events, oldest first; events of one millisecond keep the order they were written in. */
export async function listTaskEvents(tx: BackendTransaction, taskId: string): Promise<BackendTaskEvent[]> {
    const order = tx.dialect === 'postgres' ? '"insertionOrder"' : 'rowid';
    const rows = await queryAll<TaskEventRow>(
        tx,
        `SELECT id, "taskId", actor, kind, field, "fromValue", "toValue", "createdAt" FROM task_events WHERE "taskId"=$1 ORDER BY "createdAt", ${order}`,
        [taskId]
    );
    return rows.map(row => ({
        id: row.id,
        taskId: row.taskId,
        actor: JSON.parse(row.actor),
        kind: row.kind,
        ...(row.field !== null && { field: row.field }),
        ...(row.fromValue !== null && { from: row.fromValue }),
        ...(row.toValue !== null && { to: row.toValue }),
        createdAt: row.createdAt,
    }));
}

async function statusName(tx: BackendTransaction, id: string): Promise<string | undefined> {
    return (await queryOne<{ name: string }>(tx, 'SELECT name FROM task_statuses WHERE id=$1', [id]))?.name;
}

async function assigneeName(tx: BackendTransaction, spaceId: string, id: string | null): Promise<string | undefined> {
    if (id === null) return undefined;
    const found =
        (await queryOne<{ name: string }>(tx, 'SELECT name FROM space_ai_members WHERE "spaceId"=$1 AND id=$2', [
            spaceId,
            id,
        ])) ?? (await queryOne<{ name: string }>(tx, 'SELECT name FROM users WHERE id=$1', [id]));
    return found?.name;
}

async function taskKeys(tx: BackendTransaction, spaceId: string, ids: readonly string[]): Promise<string | undefined> {
    if (ids.length === 0) return undefined;
    const prefix = await spacePrefix(tx, spaceId);
    const rows = await queryByTaskIds<{ number: number }>(
        tx,
        ids,
        placeholders => `SELECT number FROM tasks WHERE id IN (${placeholders}) ORDER BY number`
    );
    return rows.map(row => `${prefix}-${row.number}`).join(', ');
}

async function labelNames(tx: BackendTransaction, ids: readonly string[]): Promise<string | undefined> {
    if (ids.length === 0) return undefined;
    const rows = await queryByTaskIds<{ id: string; name: string }>(
        tx,
        ids,
        placeholders => `SELECT id, name FROM task_labels WHERE id IN (${placeholders})`
    );
    const names = new Map(rows.map(row => [row.id, row.name]));
    return ids.flatMap(id => names.get(id) ?? []).join(', ');
}

const sameMembers = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every(item => b.includes(item));

/**
 * One `edited` event per field that differs between two reads of a task; none when the write changed nothing. Values are stored as
 * people read them, since a status or label can be renamed or deleted later. Description and reference
 * changes carry no values: they can be long.
 */
export async function recordTaskEdits(
    tx: BackendTransaction,
    actor: BackendActor,
    before: BackendTask,
    after: BackendTask,
    createdAt: number
): Promise<void> {
    const events: NewTaskEvent[] = [];
    const edited = (field: TaskEventField, from?: string, to?: string) =>
        events.push({ taskId: after.id, actor, kind: 'edited', field, from, to, createdAt });
    const { spaceId } = after;

    if (before.title !== after.title) edited('title', before.title, after.title);
    if (before.description !== after.description) edited('description');
    if (before.statusId !== after.statusId)
        edited('status', await statusName(tx, before.statusId), await statusName(tx, after.statusId));
    if (before.priority !== after.priority) edited('priority', before.priority, after.priority);
    if (before.estimate !== after.estimate) edited('estimate', before.estimate, after.estimate);
    if (before.assigneeUserId !== after.assigneeUserId)
        edited(
            'assignee',
            await assigneeName(tx, spaceId, before.assigneeUserId),
            await assigneeName(tx, spaceId, after.assigneeUserId)
        );
    if (before.parentId !== after.parentId)
        edited(
            'parent',
            await taskKeys(tx, spaceId, before.parentId ? [before.parentId] : []),
            await taskKeys(tx, spaceId, after.parentId ? [after.parentId] : [])
        );
    if (!sameMembers(before.labelIds, after.labelIds))
        edited('labels', await labelNames(tx, before.labelIds), await labelNames(tx, after.labelIds));
    if (!sameMembers(before.dependsOn, after.dependsOn))
        edited(
            'dependencies',
            await taskKeys(tx, spaceId, before.dependsOn),
            await taskKeys(tx, spaceId, after.dependsOn)
        );
    if (JSON.stringify(before.references) !== JSON.stringify(after.references)) edited('references');
    await recordTaskEvents(tx, events);
}

/** `recordTaskEdits` for every task one write touched, matched by id. */
export async function recordTaskChanges(
    tx: BackendTransaction,
    actor: BackendActor,
    before: readonly BackendTask[],
    after: readonly BackendTask[],
    createdAt: number
): Promise<void> {
    const next = new Map(after.map(task => [task.id, task]));
    for (const task of before) {
        const changed = next.get(task.id);
        if (changed) await recordTaskEdits(tx, actor, task, changed, createdAt);
    }
}
