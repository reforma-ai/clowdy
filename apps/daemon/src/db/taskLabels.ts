import type { Database } from 'bun:sqlite';
import type { TaskLabel } from '@clowdy/protocol';

interface LabelRow {
    id: string;
    project_id: string;
    name: string;
    color: string;
}

const toLabel = (row: LabelRow): TaskLabel => ({
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    color: row.color,
});

/** The project's labels in the order they were made: `Blocked` first, since the project has it from the start. */
export function listLabels(db: Database, projectId: string): TaskLabel[] {
    return (
        db
            .query('SELECT id, project_id, name, color FROM task_labels WHERE project_id = ? ORDER BY rowid')
            .all(projectId) as LabelRow[]
    ).map(toLabel);
}

export function getLabel(db: Database, labelId: string): TaskLabel | undefined {
    const row = db
        .query('SELECT id, project_id, name, color FROM task_labels WHERE id = ?')
        .get(labelId) as LabelRow | null;

    return row ? toLabel(row) : undefined;
}

export function insertLabel(db: Database, label: TaskLabel): void {
    db.query('INSERT INTO task_labels (id, project_id, name, color) VALUES (?, ?, ?, ?)').run(
        label.id,
        label.projectId,
        label.name,
        label.color
    );
}

export function updateLabel(db: Database, label: TaskLabel): void {
    db.query('UPDATE task_labels SET name = ?, color = ? WHERE id = ?').run(label.name, label.color, label.id);
}

/** Removes the label row; its links to tasks go with it (foreign key cascade). */
export function deleteLabel(db: Database, labelId: string): void {
    db.query('DELETE FROM task_labels WHERE id = ?').run(labelId);
}

/** The ids of the labels a task carries, in the order they were put on. */
export function labelIdsOf(db: Database, taskId: string): string[] {
    return (
        db.query('SELECT label_id FROM task_label_links WHERE task_id = ? ORDER BY rowid').all(taskId) as {
            label_id: string;
        }[]
    ).map(row => row.label_id);
}

/** The ids of the tasks that carry the label, archived ones included, in number order. */
export function taskIdsWithLabel(db: Database, labelId: string): string[] {
    return (
        db
            .query(
                'SELECT l.task_id FROM task_label_links l JOIN tasks t ON t.id = l.task_id WHERE l.label_id = ? ORDER BY t.number'
            )
            .all(labelId) as { task_id: string }[]
    ).map(row => row.task_id);
}
