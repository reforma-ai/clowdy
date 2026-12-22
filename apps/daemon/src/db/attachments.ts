import { draftReferencedAttachmentKeys } from './clientState';
import { clean } from './json';

import type { Database } from 'bun:sqlite';
import type { Actor, Attachment } from '@clowdy/protocol';

/** What the daemon knows about an uploaded file: the part clients see, and where it belongs. */
export interface AttachmentRecord extends Attachment {
    projectId: string;
    /** The chat and its orchestrator run the file was sent with; absent until then. */
    chatId?: string;
    runId?: string;
    createdAt: number;
    annotationDraftId?: string;
    /** The task that holds the file; a row may have a chat and a task at once (a chat's file linked to a task). */
    taskId?: string;
    /** Who put the file on the task; set with `taskId`. */
    taskCreatedBy?: Actor;
    ownerBackendId?: string;
    ownerUserId?: string;
}

interface AttachmentRow {
    id: string;
    project_id: string;
    name: string;
    media_type: string;
    size: number;
    chat_id: string | null;
    run_id: string | null;
    created_at: number;
    annotation_draft_id: string | null;
    task_id: string | null;
    task_created_by: string | null;
    owner_backend_id: string | null;
    owner_user_id: string | null;
}

const toRecord = (row: AttachmentRow): AttachmentRecord =>
    clean({
        id: row.id,
        name: row.name,
        mediaType: row.media_type,
        size: row.size,
        projectId: row.project_id,
        chatId: row.chat_id,
        runId: row.run_id,
        createdAt: row.created_at,
        annotationDraftId: row.annotation_draft_id,
        taskId: row.task_id,
        taskCreatedBy: row.task_created_by ? (JSON.parse(row.task_created_by) as Actor) : null,
        ownerBackendId: row.owner_backend_id,
        ownerUserId: row.owner_user_id,
    }) as AttachmentRecord;

export function getAttachment(db: Database, id: string): AttachmentRecord | undefined {
    const row = db.query('SELECT * FROM attachments WHERE id = ?').get(id) as AttachmentRow | null;

    return row ? toRecord(row) : undefined;
}

export function insertAttachment(db: Database, record: AttachmentRecord): void {
    db.query(
        'INSERT INTO attachments (id, project_id, name, media_type, size, chat_id, run_id, created_at, annotation_draft_id, task_id, task_created_by, owner_backend_id, owner_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
        record.id,
        record.projectId,
        record.name,
        record.mediaType,
        record.size,
        record.chatId ?? null,
        record.runId ?? null,
        record.createdAt,
        record.annotationDraftId ?? null,
        record.taskId ?? null,
        record.taskCreatedBy ? JSON.stringify(record.taskCreatedBy) : null,
        record.ownerBackendId ?? null,
        record.ownerUserId ?? null
    );
}

/** Marks unsent files as sent with this chat and run. Returns how many it changed. */
export function markAttachmentsSent(db: Database, ids: string[], chatId: string, runId: string): number {
    const update = db.query('UPDATE attachments SET chat_id = ?, run_id = ? WHERE id = ? AND chat_id IS NULL');

    return ids.reduce((changed, id) => changed + update.run(chatId, runId, id).changes, 0);
}

/** Makes sent files unsent again, as if they had just been uploaded: a message box may send them with another message. Returns how many it changed. */
export function markAttachmentsUnsent(db: Database, ids: string[], now: number): number {
    const update = db.query('UPDATE attachments SET chat_id = NULL, run_id = NULL, created_at = ? WHERE id = ?');

    return ids.reduce((changed, id) => changed + update.run(now, id).changes, 0);
}

export function deleteAttachment(db: Database, id: string): void {
    db.query('DELETE FROM attachments WHERE id = ?').run(id);
}

/**
 * Removes the rows of the files sent in a chat and returns their ids. A file a task holds stays, with the task alone: its row loses the chat and the
 * run, and its folder is not among the ids.
 */
export function deleteAttachmentsOfChat(db: Database, chatId: string): string[] {
    db.query('UPDATE attachments SET chat_id = NULL, run_id = NULL WHERE chat_id = ? AND task_id IS NOT NULL').run(
        chatId
    );

    const ids = (
        db
            .query('SELECT id FROM attachments WHERE (chat_id = ? OR annotation_draft_id = ?) AND task_id IS NULL')
            .all(chatId, chatId) as {
            id: string;
        }[]
    ).map(row => row.id);

    db.query('DELETE FROM attachments WHERE (chat_id = ? OR annotation_draft_id = ?) AND task_id IS NULL').run(
        chatId,
        chatId
    );

    return ids;
}

/** Removes the rows of every file of a project and returns their ids. */
export function deleteAttachmentsOfProject(db: Database, projectId: string): string[] {
    const ids = (db.query('SELECT id FROM attachments WHERE project_id = ?').all(projectId) as { id: string }[]).map(
        row => row.id
    );

    db.query('DELETE FROM attachments WHERE project_id = ?').run(projectId);

    return ids;
}

/** Files uploaded before `before` (epoch ms) that no message or synced draft claimed. */
export function unsentAttachmentIdsBefore(db: Database, before: number): string[] {
    const candidates = db
        .query(
            'SELECT id, project_id, owner_backend_id, owner_user_id FROM attachments WHERE chat_id IS NULL AND annotation_draft_id IS NULL AND task_id IS NULL AND created_at < ?'
        )
        .all(before) as Array<{
        id: string;
        project_id: string;
        owner_backend_id: string | null;
        owner_user_id: string | null;
    }>;

    if (candidates.length === 0) return [];

    const referenced = draftReferencedAttachmentKeys(db);
    if (referenced.size === 0) return candidates.map(row => row.id);

    return candidates
        .filter(row => {
            const ownerKey =
                row.owner_backend_id !== null && row.owner_user_id !== null
                    ? `${row.owner_backend_id}\0${row.owner_user_id}`
                    : 'owner';
            return !referenced.has(`${row.project_id}\0${ownerKey}\0${row.id}`);
        })
        .map(row => row.id);
}

/** The files a task holds, oldest first. */
export function listTaskAttachments(db: Database, taskId: string): AttachmentRecord[] {
    return (
        db.query('SELECT * FROM attachments WHERE task_id = ? ORDER BY created_at, id').all(taskId) as AttachmentRow[]
    ).map(toRecord);
}

export function countTaskAttachments(db: Database, taskId: string): number {
    return (db.query('SELECT COUNT(*) AS n FROM attachments WHERE task_id = ?').get(taskId) as { n: number }).n;
}

/**
 * Links the file to a task, or (`taskId` null) takes it off its task. `now` also stamps `created_at`: when a task takes the file, and when a file no chat
 * holds goes back to being an unsent upload, so the sweep of unsent files gives it a full day.
 */
export function setAttachmentTask(
    db: Database,
    id: string,
    taskId: string | null,
    now?: number,
    createdBy?: Actor
): void {
    db.query(
        'UPDATE attachments SET task_id = ?, task_created_by = ?, created_at = COALESCE(?, created_at) WHERE id = ?'
    ).run(taskId, taskId && createdBy ? JSON.stringify(createdBy) : null, now ?? null, id);
}

export function allAttachmentIds(db: Database): Set<string> {
    return new Set((db.query('SELECT id FROM attachments').all() as { id: string }[]).map(row => row.id));
}
