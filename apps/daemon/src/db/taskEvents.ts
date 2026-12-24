import { clean } from './json';

import type { Database } from 'bun:sqlite';
import type { TaskEvent } from '@clowdy/protocol';

interface EventRow {
    id: string;
    task_id: string;
    actor: string;
    kind: TaskEvent['kind'];
    field: TaskEvent['field'] | null;
    from_value: string | null;
    to_value: string | null;
    created_at: number;
}

export function insertTaskEvent(db: Database, event: TaskEvent): void {
    db.query(
        'INSERT INTO task_events (id, task_id, actor, kind, field, from_value, to_value, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
        event.id,
        event.taskId,
        JSON.stringify(event.actor),
        event.kind,
        event.field ?? null,
        event.from ?? null,
        event.to ?? null,
        event.createdAt
    );
}

/** Equal timestamps retain insertion order, including several fields changed in one write. */
export function listTaskEvents(db: Database, taskId: string): TaskEvent[] {
    const rows = db
        .query('SELECT * FROM task_events WHERE task_id = ? ORDER BY created_at, rowid')
        .all(taskId) as EventRow[];

    return rows.map(
        row =>
            clean({
                id: row.id,
                taskId: row.task_id,
                actor: JSON.parse(row.actor),
                kind: row.kind,
                field: row.field,
                from: row.from_value,
                to: row.to_value,
                createdAt: row.created_at,
            }) as TaskEvent
    );
}
