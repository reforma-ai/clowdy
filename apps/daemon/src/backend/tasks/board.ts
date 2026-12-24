import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { listTaskAttachments } from './attachments';
import {
    actorOf,
    findTaskRow,
    formatClaim,
    listSpaceLabels,
    listSpaceStatuses,
    queryByTaskIds,
    spacePrefix,
    statusCategory,
    taskArchivedAt,
} from './context';
import { listTaskEvents } from './events';
import { referenceFromRow } from './references';

import type {
    BackendPrincipal,
    BackendSpace,
    BackendTask,
    BackendTaskBoard,
    BackendTaskComment,
    BackendTaskDetail,
    BackendTaskLocation,
    BackendTaskReference,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { ClaimRow, HydrateTasksOptions, TaskContext, TaskReadOptions, TaskRow } from './context';
import type { ReferenceRow } from './references';

export async function hydrateTasks(
    ctx: TaskContext,
    tx: BackendTransaction,
    spaceId: string,
    rows: readonly TaskRow[],
    options: HydrateTasksOptions = {}
): Promise<BackendTask[]> {
    if (rows.length === 0) return [];
    const prefix = options.prefix ?? (await spacePrefix(tx, spaceId));
    const taskIds = rows.map(row => row.id);
    const orderCol = tx.dialect === 'postgres' ? '"insertionOrder"' : 'rowid';
    const archiveFilter = options.nonArchived
        ? ' AND NOT EXISTS (SELECT 1 FROM task_archive a WHERE a."taskId" = t.id)'
        : '';

    let claimRows: ClaimRow[];
    let depRows: { taskId: string; dependsOnId: string }[];
    let labelRows: { taskId: string; labelId: string }[];
    let refRows: ReferenceRow[];
    let aiAssigneeRows: { taskId: string; memberId: string }[];
    let locationRows: (Omit<BackendTaskLocation, 'backendId' | 'spaceId'> & {
        runId: string | null;
        prUrl: string | null;
    })[];
    let archiveRows: { taskId: string; archivedAt: number }[];

    if (options.scopeWide) {
        claimRows = await queryAll<ClaimRow>(
            tx,
            `SELECT c.id, c."taskId", c."machineId", c."chatId", c."runId", c.actor, c.state, c.reason, c."createdAt", c."updatedAt"
                FROM task_claims c JOIN tasks t ON t.id = c."taskId"
                WHERE t."spaceId"=$1 AND c.state IN ('pending','accepted')${archiveFilter}`,
            [spaceId]
        );
        depRows = await queryAll<{ taskId: string; dependsOnId: string }>(
            tx,
            `SELECT d."taskId", d."dependsOnId"
                FROM task_deps d JOIN tasks t ON t.id = d."taskId"
                WHERE t."spaceId"=$1${archiveFilter}
                ORDER BY d.${orderCol}`,
            [spaceId]
        );
        labelRows = await queryAll<{ taskId: string; labelId: string }>(
            tx,
            `SELECT l."taskId", l."labelId"
                FROM task_label_links l JOIN tasks t ON t.id = l."taskId"
                WHERE t."spaceId"=$1${archiveFilter}
                ORDER BY l.position`,
            [spaceId]
        );
        refRows = await queryAll<ReferenceRow>(
            tx,
            `SELECT r."taskId", r."folderId", r.path, r.kind, r.url, r.title
                FROM task_references r JOIN tasks t ON t.id = r."taskId"
                WHERE t."spaceId"=$1${archiveFilter}
                ORDER BY r.position`,
            [spaceId]
        );
        aiAssigneeRows = await queryAll<{ taskId: string; memberId: string }>(
            tx,
            `SELECT a."taskId", a."memberId"
                FROM task_ai_assignees a JOIN tasks t ON t.id = a."taskId"
                WHERE t."spaceId"=$1${archiveFilter}`,
            [spaceId]
        );
        locationRows = await queryAll<
            Omit<BackendTaskLocation, 'backendId' | 'spaceId'> & { runId: string | null; prUrl: string | null }
        >(
            tx,
            `SELECT loc.id, loc."taskId", loc."machineId", loc."chatId", loc."runId", loc.path, loc."prUrl"
                FROM task_locations loc JOIN tasks t ON t.id = loc."taskId"
                WHERE t."spaceId"=$1${archiveFilter}
                ORDER BY loc.${orderCol}`,
            [spaceId]
        );
        archiveRows = options.nonArchived
            ? []
            : await queryAll<{ taskId: string; archivedAt: number }>(
                  tx,
                  'SELECT a."taskId", a."archivedAt" FROM task_archive a JOIN tasks t ON t.id = a."taskId" WHERE t."spaceId"=$1',
                  [spaceId]
              );
    } else {
        claimRows = await queryByTaskIds<ClaimRow>(
            tx,
            taskIds,
            placeholders =>
                `SELECT id, "taskId", "machineId", "chatId", "runId", actor, state, reason, "createdAt", "updatedAt" FROM task_claims WHERE "taskId" IN (${placeholders}) AND state IN ('pending','accepted')`
        );
        depRows = await queryByTaskIds<{ taskId: string; dependsOnId: string }>(
            tx,
            taskIds,
            placeholders =>
                `SELECT "taskId", "dependsOnId" FROM task_deps WHERE "taskId" IN (${placeholders}) ORDER BY ${orderCol}`
        );
        labelRows = await queryByTaskIds<{ taskId: string; labelId: string }>(
            tx,
            taskIds,
            placeholders =>
                `SELECT "taskId", "labelId" FROM task_label_links WHERE "taskId" IN (${placeholders}) ORDER BY position`
        );
        refRows = await queryByTaskIds<ReferenceRow>(
            tx,
            taskIds,
            placeholders =>
                `SELECT "taskId", "folderId", path, kind, url, title FROM task_references WHERE "taskId" IN (${placeholders}) ORDER BY position`
        );
        aiAssigneeRows = await queryByTaskIds<{ taskId: string; memberId: string }>(
            tx,
            taskIds,
            placeholders => `SELECT "taskId", "memberId" FROM task_ai_assignees WHERE "taskId" IN (${placeholders})`
        );
        locationRows = await queryByTaskIds<
            Omit<BackendTaskLocation, 'backendId' | 'spaceId'> & { runId: string | null; prUrl: string | null }
        >(
            tx,
            taskIds,
            placeholders =>
                `SELECT id, "taskId", "machineId", "chatId", "runId", path, "prUrl" FROM task_locations WHERE "taskId" IN (${placeholders}) ORDER BY ${orderCol}`
        );
        archiveRows = options.nonArchived
            ? []
            : await queryByTaskIds<{ taskId: string; archivedAt: number }>(
                  tx,
                  taskIds,
                  placeholders => `SELECT "taskId", "archivedAt" FROM task_archive WHERE "taskId" IN (${placeholders})`
              );
    }

    const claimByTask = new Map<string, ClaimRow>();
    for (const claim of claimRows) claimByTask.set(claim.taskId, claim);

    const depsByTask = new Map<string, string[]>();
    for (const dep of depRows) {
        let items = depsByTask.get(dep.taskId);
        if (!items) {
            items = [];
            depsByTask.set(dep.taskId, items);
        }
        items.push(dep.dependsOnId);
    }

    const labelsByTask = new Map<string, string[]>();
    for (const link of labelRows) {
        let items = labelsByTask.get(link.taskId);
        if (!items) {
            items = [];
            labelsByTask.set(link.taskId, items);
        }
        items.push(link.labelId);
    }

    const refsByTask = new Map<string, BackendTaskReference[]>();
    for (const ref of refRows) {
        let items = refsByTask.get(ref.taskId);
        if (!items) {
            items = [];
            refsByTask.set(ref.taskId, items);
        }
        items.push(referenceFromRow(ref));
    }

    const aiAssigneeByTask = new Map<string, string>();
    for (const assignee of aiAssigneeRows) aiAssigneeByTask.set(assignee.taskId, assignee.memberId);

    const locationsByTask = new Map<string, BackendTaskLocation[]>();
    for (const location of locationRows) {
        let items = locationsByTask.get(location.taskId);
        if (!items) {
            items = [];
            locationsByTask.set(location.taskId, items);
        }
        items.push({
            id: location.id,
            taskId: location.taskId,
            backendId: ctx.store.backendId,
            spaceId,
            machineId: location.machineId,
            chatId: location.chatId,
            ...(location.runId && { runId: location.runId }),
            path: location.path,
            ...(location.prUrl && { prUrl: location.prUrl }),
        });
    }

    const archivedAtByTask = new Map<string, number>();
    for (const entry of archiveRows) archivedAtByTask.set(entry.taskId, entry.archivedAt);

    return rows.map(row => {
        const claim = claimByTask.get(row.id);
        return {
            id: row.id,
            backendId: ctx.store.backendId,
            spaceId: row.spaceId,
            number: row.number,
            key: `${prefix}-${row.number}`,
            title: row.title,
            description: row.description,
            statusId: row.statusId,
            parentId: row.parentId,
            dependsOn: depsByTask.get(row.id) ?? [],
            labelIds: labelsByTask.get(row.id) ?? [],
            references: refsByTask.get(row.id) ?? [],
            priority: row.priority ?? undefined,
            estimate: row.estimate ?? undefined,
            assigneeUserId: aiAssigneeByTask.get(row.id) ?? row.assigneeUserId,
            createdBy: JSON.parse(row.createdBy),
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            closedAt: row.closedAt,
            archivedAt: options.nonArchived ? null : (archivedAtByTask.get(row.id) ?? null),
            revision: row.revision,
            claim: claim ? formatClaim(ctx.store.backendId, claim, row.spaceId) : null,
            locations: locationsByTask.get(row.id) ?? [],
        };
    });
}

export async function hydrateTask(ctx: TaskContext, tx: BackendTransaction, row: TaskRow): Promise<BackendTask> {
    return (await hydrateTasks(ctx, tx, row.spaceId, [row]))[0]!;
}

export async function listTaskSpaces(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal
): Promise<BackendSpace[]> {
    return await ctx.store.spaces(tx, principal);
}

export async function readSpaceRevision(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    options: TaskReadOptions = {}
): Promise<{
    revision: number;
}> {
    await actorOf(ctx, tx, principal, spaceId, {}, options);
    return (await queryOne<{ revision: number }>(tx, 'SELECT revision FROM task_spaces WHERE "spaceId"=$1', [
        spaceId,
    ]))!;
}

export async function readTaskBoard(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    options: TaskReadOptions = {}
): Promise<BackendTaskBoard> {
    const { space } = await actorOf(ctx, tx, principal, spaceId, {}, options);
    const spaceMeta = (await queryOne<{ prefix: string; revision: number }>(
        tx,
        'SELECT prefix, revision FROM task_spaces WHERE "spaceId"=$1',
        [spaceId]
    ))!;
    const statuses = await listSpaceStatuses(tx, spaceId);
    const labels = await listSpaceLabels(tx, spaceId);
    const rows = await queryAll<TaskRow>(
        tx,
        'SELECT * FROM tasks WHERE "spaceId"=$1 AND NOT EXISTS (SELECT 1 FROM task_archive a WHERE a."taskId" = tasks.id) ORDER BY number',
        [spaceId]
    );
    return {
        space,
        prefix: spaceMeta.prefix,
        revision: spaceMeta.revision,
        statuses,
        labels,
        tasks: await hydrateTasks(ctx, tx, spaceId, rows, {
            nonArchived: true,
            scopeWide: true,
            prefix: spaceMeta.prefix,
        }),
    };
}

export async function readTaskDetail(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    reference: string,
    options: TaskReadOptions = {}
): Promise<BackendTaskDetail> {
    await actorOf(ctx, tx, principal, spaceId, {}, options);
    const row = await findTaskRow(tx, spaceId, reference);
    const ids = async (sql: string) => (await queryAll<{ id: string }>(tx, sql, [row.id])).map(item => item.id);
    return {
        task: await hydrateTask(ctx, tx, row),
        statusCategory: await statusCategory(tx, row.statusId),
        comments: (
            await queryAll<
                Omit<BackendTaskComment, 'author' | 'editedAt'> & { author: string; editedAt: number | null }
            >(
                tx,
                tx.dialect === 'postgres'
                    ? 'SELECT task_comments.id, task_comments."taskId", task_comments.author, task_comments.body, task_comments."createdAt", task_comment_edits."editedAt" FROM task_comments LEFT JOIN task_comment_edits ON task_comment_edits."commentId"=task_comments.id WHERE "taskId"=$1 ORDER BY "createdAt", task_comments."insertionOrder"'
                    : 'SELECT task_comments.id, task_comments."taskId", task_comments.author, task_comments.body, task_comments."createdAt", task_comment_edits."editedAt" FROM task_comments LEFT JOIN task_comment_edits ON task_comment_edits."commentId"=task_comments.id WHERE "taskId"=$1 ORDER BY "createdAt", task_comments.rowid',
                [row.id]
            )
        ).map(({ editedAt, ...comment }) => ({
            ...comment,
            author: JSON.parse(comment.author),
            ...(editedAt !== null && { editedAt }),
        })),
        attachments: await listTaskAttachments(tx, row.id),
        events: await listTaskEvents(tx, row.id),
        children: await ids('SELECT id FROM tasks WHERE "parentId"=$1 ORDER BY number'),
        dependents: await ids(
            tx.dialect === 'postgres'
                ? 'SELECT "taskId" AS id FROM task_deps WHERE "dependsOnId"=$1 ORDER BY "insertionOrder"'
                : 'SELECT "taskId" AS id FROM task_deps WHERE "dependsOnId"=$1 ORDER BY rowid'
        ),
    };
}

/** A task that work may start on: an open one. A done or canceled task is a `conflict`. */
export async function findStartableTask(
    tx: BackendTransaction,
    spaceId: string,
    reference: string
): Promise<
    TaskRow & {
        key: string;
    }
> {
    const row = await findTaskRow(tx, spaceId, reference);
    const category = (await queryOne<{ category: string }>(tx, 'SELECT category FROM task_statuses WHERE id=$1', [
        row.statusId,
    ]))!.category;
    if (category === 'done' || category === 'canceled')
        throw new BackendError('conflict', 'The task is closed; reopen it before starting work');
    if ((await taskArchivedAt(tx, row.id)) !== null)
        throw new BackendError('conflict', 'The task is archived; restore it before starting work');
    return { ...row, key: `${await spacePrefix(tx, spaceId)}-${row.number}` };
}

/** Initializes `task_spaces` and default `task_statuses` for a Space inside a write transaction after authorizing the principal. */
export async function initializeSpaceFor(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string
): Promise<void> {
    await actorOf(ctx, tx, principal, spaceId);
}

/** Initializes statuses/numbering in a write scope before read-only task access or a task start. */
export async function prepareSpace(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string
): Promise<void> {
    await initializeSpaceFor(ctx, tx, principal, spaceId);
}
