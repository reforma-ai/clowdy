import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, sep } from 'node:path';
import { MAX_ATTACHMENT_BYTES, MAX_TASK_ATTACHMENTS } from '@clowdy/protocol';

import { formatSize } from '../attachments/message';
import { countTaskAttachments, getAttachment } from '../db/attachments';
import { invalid } from '../errors';
import { addTaskAttachment, uploadTaskAttachment } from './taskAttachments';

import type { Actor, Task, TaskAttachment } from '@clowdy/protocol';
import type { AttachmentsService } from '../attachments/service';
import type { Store } from '../store';

/** A file the CLI or an agent named, checked and ready to go on a task. */
interface CheckedPath {
    /** The real path: symlinks followed. */
    path: string;
    size: number;
    /** The chat file whose bytes these are, when the path is one: it is linked, not copied. */
    attachmentId?: string;
}

function realRoot(root: string): string {
    try {
        return realpathSync(root);
    } catch {
        return root;
    }
}

/**
 * Checks each path before anything is written, so a bad one refuses the whole call: absolute, a regular file once symlinks are followed, readable,
 * not empty and at most `MAX_ATTACHMENT_BYTES`. A path inside the daemon's attachments folder that is the file of a row of the task's project is that
 * file (a screenshot the person sent in a chat), named by its id.
 */
export function checkTaskFilePaths(
    attachments: Pick<AttachmentsService, 'root' | 'pathOf'>,
    store: Store,
    /** The task's project, and the task when it exists already (a new one holds no files yet). */
    target: { projectId: string; taskId?: string },
    paths: readonly string[]
): CheckedPath[] {
    if (paths.length === 0) {
        throw invalid('Name at least one file to attach');
    }

    const held = target.taskId === undefined ? 0 : countTaskAttachments(store.db, target.taskId);

    if (held + paths.length > MAX_TASK_ATTACHMENTS) {
        throw invalid(`A task may hold at most ${MAX_TASK_ATTACHMENTS} files`);
    }

    const root = realRoot(attachments.root);

    return paths.map(given => {
        if (!isAbsolute(given)) {
            throw invalid(`${given} is not an absolute path`);
        }

        let path: string;
        let stat: ReturnType<typeof statSync>;

        try {
            path = realpathSync(given);
            stat = statSync(path);
        } catch {
            throw invalid(`${given} cannot be read`);
        }

        if (!stat.isFile()) {
            throw invalid(`${given} is not a file`);
        }

        if (stat.size === 0) {
            throw invalid(`${given} is empty`);
        }

        if (stat.size > MAX_ATTACHMENT_BYTES) {
            throw invalid(`${given} is larger than ${formatSize(MAX_ATTACHMENT_BYTES)}, the most a file may be`);
        }

        const folder = dirname(path);

        if (dirname(folder) === root && path.startsWith(root + sep)) {
            const record = getAttachment(store.db, basename(folder));

            if (
                record &&
                record.projectId === target.projectId &&
                !record.annotationDraftId &&
                realRoot(attachments.pathOf(record)) === path
            ) {
                return { path, size: stat.size, attachmentId: record.id };
            }
        }

        return { path, size: stat.size };
    });
}

/**
 * Puts the files at `paths` on the task, in order: a chat's file is linked (`addTaskAttachment`), any other is read with a stream and stored as a new file
 * of the task (`uploadTaskAttachment`). Each one is announced as it lands; a failure stops there and leaves the files before it on the task.
 */
export async function attachFromPath(
    store: Store,
    attachments: AttachmentsService,
    task: Task,
    paths: readonly string[],
    actor: Actor
): Promise<TaskAttachment[]> {
    const checked = checkTaskFilePaths(attachments, store, { projectId: task.projectId, taskId: task.id }, paths);
    const attached: TaskAttachment[] = [];

    for (const file of checked) {
        attached.push(
            file.attachmentId
                ? addTaskAttachment(store, attachments, task.id, file.attachmentId, actor)
                : await uploadTaskAttachment(
                      store,
                      attachments,
                      task.id,
                      {
                          name: basename(file.path),
                          contentType: null,
                          body: Bun.file(file.path).stream(),
                          declaredLength: file.size,
                      },
                      actor
                  )
        );
    }

    return attached;
}
