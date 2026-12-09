import { MAX_TASK_ATTACHMENTS } from '@clowdy/protocol';

import { toTaskAttachment } from '../attachments/service';
import { backendLinkOf } from '../backend/client';
import { countTaskAttachments, getAttachment } from '../db/attachments';
import { invalid } from '../errors';
import { requireProject } from './projects';
import { requireTask } from './tasks';

import type { Actor, TaskAttachment } from '@clowdy/protocol';
import type { AttachmentsService, Upload } from '../attachments/service';
import type { Store } from '../store';

/** Why a task of a space linked to a collaboration backend takes no files: the backend has no attachments of its own yet. */
export const SPACE_ATTACHMENTS_REFUSAL = "Attachments of a space's tasks are not kept on the collaboration backend yet";

/** Refuses the files of a task whose project is linked to a collaboration backend (`SPACE_ATTACHMENTS_REFUSAL`). */
export function refuseSpaceAttachments(dataDir: string, projectId: string): void {
    if (backendLinkOf(dataDir, projectId)) {
        throw invalid(SPACE_ATTACHMENTS_REFUSAL);
    }
}

/** What a task's files need of the attachment service. */
export type TaskFiles = Pick<AttachmentsService, 'linkToTask' | 'unlinkFromTask' | 'listOfTask' | 'upload'>;

/**
 * Puts a file of the task's project on the task (an unsent upload, a chat's file, the undo of a removal) and announces it. A file the task holds already
 * comes back unchanged and announces nothing.
 */
export function addTaskAttachment(
    store: Store,
    attachments: TaskFiles,
    taskId: string,
    attachmentId: string,
    createdBy: Actor
): TaskAttachment {
    return store.tx(() => {
        const task = requireTask(store, taskId);
        const before = getAttachment(store.db, attachmentId);
        const record = attachments.linkToTask(task.projectId, task.id, attachmentId, createdBy);
        const attachment = toTaskAttachment(record);

        if (before?.taskId !== task.id) {
            store.emit(task.projectId, { type: 'task.attachment.upserted', attachment });
        }

        return attachment;
    });
}

/** Takes a file off the task and announces it (`AttachmentsService.unlinkFromTask` says what becomes of the bytes). */
export function removeTaskAttachment(store: Store, attachments: TaskFiles, taskId: string, attachmentId: string): void {
    store.tx(() => {
        const task = requireTask(store, taskId);

        attachments.unlinkFromTask(task.id, attachmentId);
        store.emit(task.projectId, { type: 'task.attachment.deleted', taskId: task.id, attachmentId });
    });
}

/** The files the task holds, oldest first. */
export function listTaskAttachments(store: Store, attachments: TaskFiles, taskId: string): TaskAttachment[] {
    return store.read(() => attachments.listOfTask(requireTask(store, taskId).id).map(toTaskAttachment));
}

/**
 * Stores an upload as a file of the task (the app's `POST /v1/tasks/:id/attachments`). A full task is refused before the body is read; the count is
 * checked again in the transaction that stores the row, which also announces it.
 */
export async function uploadTaskAttachment(
    store: Store,
    attachments: TaskFiles,
    taskId: string,
    upload: Upload,
    createdBy: Actor
): Promise<TaskAttachment> {
    const task = requireTask(store, taskId);

    if (countTaskAttachments(store.db, task.id) >= MAX_TASK_ATTACHMENTS) {
        throw invalid(`A task may hold at most ${MAX_TASK_ATTACHMENTS} files`);
    }

    const stored = await attachments.upload(requireProject(store, task.projectId), upload, undefined, undefined, {
        taskId: task.id,
        createdBy,
    });
    const record = getAttachment(store.db, stored.id);

    if (!record) {
        throw invalid('The file was not kept');
    }

    return toTaskAttachment(record);
}
