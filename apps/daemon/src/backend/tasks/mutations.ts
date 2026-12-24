import { isClosedCategory, MAX_TASK_DEPTH, taskEstimate, taskPriority } from '@clowdy/protocol';

import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { clearTaskRetentionRestores } from '../taskRetention';
import { currentTaskAssignee, resolveTaskAssignee } from './aiMembers';
import { hydrateTask, hydrateTasks } from './board';
import {
    actorOf,
    eachAsync,
    findTaskRow,
    hasLiveClaim,
    invalid,
    list,
    MAX_TEXT,
    MAX_TITLE,
    mapAsync,
    newId,
    queryByTaskIds,
    requireMember,
    resolveStatus,
    taskArchivedAt,
    text,
    withSpaceWrite,
} from './context';
import { recordTaskChanges, recordTaskEdits, recordTaskEvents } from './events';
import { resolveLabelIds } from './labels';

import type {
    BackendActor,
    BackendPrincipal,
    BackendSpace,
    BackendTask,
    BackendTaskInput,
    BackendTaskReference,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendTaskFileEffects } from './attachments';
import type { BackendExecution, TaskContext, TaskRow } from './context';

function relativePath(value: unknown): string {
    const path = text(value, 'A reference path', 4096).replaceAll('\\', '/');
    if (path.startsWith('/') || /^[a-z]:/i.test(path) || path.split('/').includes('..'))
        throw invalid('A reference path is relative to its folder and stays inside it');
    return path.replace(/^\.\/+/, '') || '.';
}

async function resolveDependencies(
    tx: BackendTransaction,
    spaceId: string,
    taskId: string,
    references: unknown
): Promise<string[]> {
    const ids = [
        ...new Set(
            await mapAsync(
                list(references, 'dependsOn'),
                async reference => (await findTaskRow(tx, spaceId, reference)).id
            )
        ),
    ];
    for (const dependencyId of ids) {
        const seen = new Set<string>();
        const stack = [dependencyId];
        while (stack.length > 0) {
            const current = stack.pop() as string;
            if (current === taskId) throw invalid('Circular dependency');
            if (seen.has(current)) continue;
            seen.add(current);
            stack.push(
                ...(
                    await queryAll<{ dependsOnId: string }>(
                        tx,
                        'SELECT "dependsOnId" FROM task_deps WHERE "taskId"=$1',
                        [current]
                    )
                ).map(item => item.dependsOnId)
            );
        }
    }
    return ids;
}

async function resolveParent(
    tx: BackendTransaction,
    spaceId: string,
    taskId: string,
    reference: unknown
): Promise<string | null> {
    if (reference === null) return null;
    const parent = await findTaskRow(tx, spaceId, reference);
    const parentOf = async (id: string) =>
        (await queryOne<{ parentId: string | null }>(tx, 'SELECT "parentId" FROM tasks WHERE id=$1', [id]))?.parentId ??
        null;
    let depth = 1;
    for (let current: string | null = parent.id; current; current = await parentOf(current), depth++)
        if (current === taskId) throw invalid('A task cannot be inside itself');
    const height = async (id: string): Promise<number> =>
        Math.max(
            0,
            ...(await mapAsync(
                await queryAll<{ id: string }>(tx, 'SELECT id FROM tasks WHERE "parentId"=$1', [id]),
                async child => 1 + (await height(child.id))
            ))
        );
    if (depth + (await height(taskId)) > MAX_TASK_DEPTH) throw invalid(`A tree has at most ${MAX_TASK_DEPTH} levels`);
    if ((await taskArchivedAt(tx, parent.id)) !== null && (await taskArchivedAt(tx, taskId)) === null)
        throw invalid('The parent is archived: restore it before putting tasks inside it');
    return parent.id;
}

function parseReferences(value: unknown): BackendTaskReference[] {
    return list(value, 'references').map(reference => {
        if (!reference || typeof reference !== 'object') throw invalid('A reference is { folderId, path }');
        const { folderId, path } = reference as Record<string, unknown>;
        if (!text(folderId, 'A reference folder', 200).trim()) throw invalid('A reference needs its folder');
        return { folderId: (folderId as string).trim(), path: relativePath(path) };
    });
}

/** Applies the given fields inside a write: graph, labels, references and assignee are validated against the Space. */
async function applyTaskInput(
    ctx: TaskContext,
    tx: BackendTransaction,
    space: BackendSpace,
    row: TaskRow,
    input: BackendTaskInput,
    now: number
): Promise<void> {
    if (input.title !== undefined) {
        row.title = text(input.title, 'The title', MAX_TITLE).trim();
        if (!row.title) throw invalid('The task title cannot be empty');
    }
    if (input.description !== undefined) row.description = text(input.description, 'The description', MAX_TEXT);
    if (input.status !== undefined) {
        const status = await resolveStatus(tx, space.id, input.status);
        if (status.id !== row.statusId) {
            row.statusId = status.id;
            row.closedAt = isClosedCategory(status.category) ? now : null;
        }
    }
    if (input.parent !== undefined) row.parentId = await resolveParent(tx, space.id, row.id, input.parent);
    if (input.priority !== undefined) {
        const parsed = taskPriority.nullable().safeParse(input.priority);
        if (!parsed.success) throw invalid('Invalid task priority');
        row.priority = parsed.data;
    }
    if (input.estimate !== undefined) {
        const parsed = taskEstimate.nullable().safeParse(input.estimate);
        if (!parsed.success) throw invalid('Invalid task estimate');
        row.estimate = parsed.data;
    }
    let aiAssignee: string | null = null;
    // Re-sending the current assignee keeps it as it is, even when that person has since lost access: attribution stays historical.
    const assigneeChanged =
        input.assigneeUserId !== undefined && input.assigneeUserId !== (await currentTaskAssignee(tx, row));
    if (assigneeChanged) {
        const id = await resolveTaskAssignee(ctx, tx, space, input.assigneeUserId);
        aiAssignee =
            id && (await queryOne(tx, 'SELECT 1 FROM space_ai_members WHERE "spaceId"=$1 AND id=$2', [space.id, id]))
                ? id
                : null;
        row.assigneeUserId = aiAssignee ? null : id;
    }
    await tx.execute(
        `INSERT INTO tasks (id, "spaceId", number, title, description, "statusId", "parentId", "assigneeUserId", "createdBy", "createdAt", "updatedAt", "closedAt", revision, priority, estimate) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT(id) DO UPDATE SET title=excluded.title,
        description=excluded.description, "statusId"=excluded."statusId", "parentId"=excluded."parentId",
        priority=excluded.priority, estimate=excluded.estimate, "assigneeUserId"=excluded."assigneeUserId", "updatedAt"=excluded."updatedAt", "closedAt"=excluded."closedAt", revision=excluded.revision`,
        [
            row.id,
            row.spaceId,
            row.number,
            row.title,
            row.description,
            row.statusId,
            row.parentId,
            row.assigneeUserId,
            row.createdBy,
            row.createdAt,
            now,
            row.closedAt,
            row.revision,
            row.priority ?? null,
            row.estimate ?? null,
        ]
    );
    if (assigneeChanged) {
        await tx.execute('DELETE FROM task_ai_assignees WHERE "taskId"=$1', [row.id]);
        if (aiAssignee)
            await tx.execute('INSERT INTO task_ai_assignees ("taskId","spaceId","memberId") VALUES ($1,$2,$3)', [
                row.id,
                space.id,
                aiAssignee,
            ]);
    }
    if (input.dependsOn !== undefined) {
        const ids = await resolveDependencies(tx, space.id, row.id, input.dependsOn);
        await tx.execute('DELETE FROM task_deps WHERE "taskId"=$1', [row.id]);
        for (const id of ids)
            await tx.execute('INSERT INTO task_deps ("taskId","dependsOnId") VALUES ($1,$2)', [row.id, id]);
    }
    if (input.labels !== undefined) {
        const ids = await resolveLabelIds(tx, space.id, input.labels);
        await tx.execute('DELETE FROM task_label_links WHERE "taskId"=$1', [row.id]);
        await eachAsync(
            ids,
            async (id, position) =>
                await tx.execute('INSERT INTO task_label_links ("taskId","labelId",position) VALUES ($1,$2,$3)', [
                    row.id,
                    id,
                    position,
                ])
        );
    }
    if (input.references !== undefined) {
        const references = parseReferences(input.references);
        await tx.execute('DELETE FROM task_references WHERE "taskId"=$1', [row.id]);
        await eachAsync(
            references,
            async (reference, position) =>
                await tx.execute(
                    'INSERT INTO task_references ("taskId",position,"folderId",path) VALUES ($1,$2,$3,$4)',
                    [row.id, position, reference.folderId, reference.path]
                )
        );
    }
}

export async function createTask(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    input: BackendTaskInput & {
        title: string;
    },
    execution?: BackendExecution
): Promise<BackendTask> {
    const { space, actor } = await actorOf(ctx, tx, principal, spaceId, execution);
    if (input?.title === undefined) throw invalid('A task needs a title');
    return await withSpaceWrite(ctx, tx, spaceId, async () => {
        const { nextNumber } = (await queryOne<{ nextNumber: number }>(
            tx,
            'UPDATE task_spaces SET "nextNumber"="nextNumber"+1 WHERE "spaceId"=$1 RETURNING "nextNumber"-1 AS "nextNumber"',
            [spaceId]
        ))!;
        const now = Date.now();
        const row: TaskRow = {
            id: newId('tsk'),
            spaceId,
            number: nextNumber,
            title: '',
            description: '',
            statusId: (await resolveStatus(tx, spaceId, 'todo')).id,
            parentId: null,
            assigneeUserId: null,
            priority: null,
            estimate: null,
            createdBy: JSON.stringify(actor),
            createdAt: now,
            updatedAt: now,
            closedAt: null,
            revision: 1,
        };
        await applyTaskInput(ctx, tx, space, row, input, now);
        await recordTaskEvents(tx, [{ taskId: row.id, actor, kind: 'created', createdAt: now }]);
        return await hydrateTask(ctx, tx, await findTaskRow(tx, spaceId, row.id));
    });
}

/** With `expectedRevision`, the update is a compare-and-set: a concurrent change makes it fail with `conflict`. */
export async function updateTask(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    reference: string,
    input: BackendTaskInput & {
        expectedRevision?: number;
    },
    execution?: BackendExecution
): Promise<BackendTask> {
    const { space, actor } = await actorOf(ctx, tx, principal, spaceId, execution);
    if (!input || typeof input !== 'object') throw invalid('Expected task fields');
    return await withSpaceWrite(ctx, tx, spaceId, async () => {
        const row = await findTaskRow(tx, spaceId, reference);
        if (input.expectedRevision !== undefined && input.expectedRevision !== row.revision)
            throw new BackendError('conflict', `Task changed since revision ${input.expectedRevision}`);
        const now = Date.now();
        const before = await hydrateTask(ctx, tx, row);
        row.revision += 1;
        await applyTaskInput(ctx, tx, space, row, input, now);
        const after = await hydrateTask(ctx, tx, await findTaskRow(tx, spaceId, row.id));
        await recordTaskEdits(tx, actor, before, after, now);
        return after;
    });
}

/** `actor` is who deletes the task; the retention sweep has none, so the tasks it touches record no event. */
export async function removeTaskRow(
    ctx: TaskContext,
    tx: BackendTransaction,
    files: BackendTaskFileEffects,
    spaceId: string,
    row: TaskRow,
    actor?: BackendActor
): Promise<{ taskId: string }> {
    let attachmentIds: string[] = [];
    const removed = await withSpaceWrite(ctx, tx, spaceId, async () => {
        if (await hasLiveClaim(tx, row.id))
            throw new BackendError('conflict', 'The task is claimed by a chat: release it first');
        attachmentIds = (
            await queryAll<{ id: string }>(tx, 'SELECT id FROM task_attachments WHERE "taskId"=$1', [row.id])
        ).map(item => item.id);
        await ctx.store.attachmentQuota.enqueueTaskDeletion(tx, spaceId, row.id);
        const now = Date.now();
        const affected = async (ids?: readonly string[]) =>
            hydrateTasks(
                ctx,
                tx,
                spaceId,
                ids
                    ? await queryByTaskIds<TaskRow>(tx, ids, slots => `SELECT * FROM tasks WHERE id IN (${slots})`)
                    : await queryAll<TaskRow>(
                          tx,
                          'SELECT * FROM tasks WHERE "parentId"=$1 OR id IN (SELECT "taskId" FROM task_deps WHERE "dependsOnId"=$1)',
                          [row.id]
                      )
            );
        const before = actor ? await affected() : [];
        await tx.execute(
            'UPDATE tasks SET "updatedAt"=$1, revision=revision+1 WHERE id IN (SELECT "taskId" FROM task_deps WHERE "dependsOnId"=$2)',
            [now, row.id]
        );
        await tx.execute('UPDATE tasks SET "parentId"=$1, "updatedAt"=$2, revision=revision+1 WHERE "parentId"=$3', [
            row.parentId,
            now,
            row.id,
        ]);
        await tx.execute('DELETE FROM task_deps WHERE "taskId"=$1 OR "dependsOnId"=$2', [row.id, row.id]);
        // Recorded while the deleted task still has its row: its key is the value the others lose.
        if (actor) await recordTaskChanges(tx, actor, before, await affected(before.map(task => task.id)), now);
        await tx.execute(
            'DELETE FROM task_comment_edits WHERE "commentId" IN (SELECT id FROM task_comments WHERE "taskId"=$1)',
            [row.id]
        );
        for (const table of [
            'task_attachments',
            'task_comments',
            'task_events',
            'task_label_links',
            'task_references',
            'task_locations',
            'task_claims',
            'task_archive',
            'machine_chat_tasks',
            'task_local_chats',
        ])
            await tx.execute(`DELETE FROM ${table} WHERE "taskId"=$1`, [row.id]);
        await clearTaskRetentionRestores(tx, [row.id]);
        await tx.execute('DELETE FROM tasks WHERE id=$1', [row.id]);
        return { taskId: row.id };
    });
    for (const attachmentId of attachmentIds) {
        files.removeOnCommit(attachmentId);
    }
    return removed;
}

/**
 * Deletes the task for good: tasks that depended on it lose that dependency, the tasks inside it move to its parent, and its
 * comments, events, labels, references, locations, claims and chat links go with it. A live claim refuses it (`conflict`).
 */
export async function removeTask(
    ctx: TaskContext,
    tx: BackendTransaction,
    files: BackendTaskFileEffects,
    principal: BackendPrincipal,
    spaceId: string,
    reference: string
): Promise<{
    taskId: string;
}> {
    const { actor } = await requireMember(ctx, tx, principal, spaceId);
    return removeTaskRow(ctx, tx, files, spaceId, await findTaskRow(tx, spaceId, reference), actor);
}
