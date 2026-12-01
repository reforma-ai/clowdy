import type { Database } from 'bun:sqlite';
import type { TaskLocation } from '@clowdy/protocol';

export type TaskLocationRecord = TaskLocation;

interface LocationRow {
    id: string;
    task_id: string;
    chat_id: string;
    path: string;
    pr_url: string | null;
}

const fromRow = (row: LocationRow): TaskLocationRecord => ({
    id: row.id,
    taskId: row.task_id,
    chatId: row.chat_id,
    path: row.path,
    ...(row.pr_url !== null && { prUrl: row.pr_url }),
});

export function locationsOfTask(db: Database, taskId: string): TaskLocationRecord[] {
    return (db.query('SELECT * FROM task_locations WHERE task_id = ? ORDER BY rowid').all(taskId) as LocationRow[]).map(
        fromRow
    );
}

export function insertTaskLocation(db: Database, location: TaskLocationRecord): void {
    db.query('INSERT INTO task_locations (id, task_id, chat_id, path, pr_url) VALUES (?, ?, ?, ?, ?)').run(
        location.id,
        location.taskId,
        location.chatId,
        location.path,
        location.prUrl ?? null
    );
}

/** Updates only a record belonging to this task, returning false for a stale or foreign ID. */
export function updateTaskLocation(db: Database, location: TaskLocationRecord): boolean {
    return (
        db
            .query('UPDATE task_locations SET chat_id = ?, path = ?, pr_url = ? WHERE task_id = ? AND id = ?')
            .run(location.chatId, location.path, location.prUrl ?? null, location.taskId, location.id).changes > 0
    );
}

export function deleteTaskLocation(db: Database, taskId: string, locationId: string): boolean {
    return db.query('DELETE FROM task_locations WHERE task_id = ? AND id = ?').run(taskId, locationId).changes > 0;
}

/** Batched locations for a project's snapshot. */
export function locationsOfProject(db: Database, projectId: string): Map<string, TaskLocationRecord[]> {
    const rows = db
        .query(
            'SELECT l.* FROM task_locations l JOIN tasks t ON t.id = l.task_id WHERE t.project_id = ? ORDER BY l.rowid'
        )
        .all(projectId) as LocationRow[];
    const result = new Map<string, TaskLocationRecord[]>();
    for (const row of rows) result.set(row.task_id, [...(result.get(row.task_id) ?? []), fromRow(row)]);
    return result;
}
