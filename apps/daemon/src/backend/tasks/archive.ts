import { isClosedCategory } from '@clowdy/protocol';

import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { clearTaskRetentionRestores, rememberTaskRetentionRestores } from '../taskRetention';
import { hydrateTask, hydrateTasks } from './board';
import {
    actorOf,
    filterAsync,
    findTaskRow,
    HYDRATE_CHUNK_SIZE,
    invalid,
    listSpaceStatuses,
    MAX_LIST,
    queryByTaskIds,
    resolveStatus,
    resolveTaskRows,
    spacePrefix,
    taskArchivedAt,
    taskChildren,
    withSpaceWrite,
} from './context';
import { recordTaskEvents } from './events';
import { removeTaskRow } from './mutations';

import type { BackendActor, BackendPrincipal, BackendTask } from '@clowdy/protocol';
import type { BackendTransaction, DatabaseBinding } from '../database';
import type { BackendTaskFileEffects } from './attachments';
import type { BackendExecution, TaskContext, TaskReadOptions, TaskRow } from './context';
import type { NewTaskEvent } from './events';

const MAX_ARCHIVE_BATCH = 1000;
const ARCHIVE_INSERT_CHUNK_SIZE = 200;

/**
 * Shared atomic archive engine used by both `archive()` and `archiveBatch()`. Expands unarchived descendants in bulk, validates live
 * claims and open statuses, assigns one shared `archivedAt`, cancels open tasks when requested, and releases own claims. Without an
 * `actor` (the retention sweep) nobody made the change, so no event is recorded.
 */
async function archiveTargets(
    ctx: TaskContext,
    tx: BackendTransaction,
    spaceId: string,
    actor: BackendActor | undefined,
    machine: { id: string } | undefined,
    execution: BackendExecution,
    roots: readonly TaskRow[],
    cancel: boolean,
    now = Date.now()
): Promise<{
    archived: string[];
    canceled: string[];
    archivedAt: number;
}> {
    if (roots.length === 0) return { archived: [], canceled: [], archivedAt: 0 };
    const archivedRootRows = await queryByTaskIds<{ taskId: string }>(
        tx,
        roots.map(root => root.id),
        placeholders => `SELECT "taskId" FROM task_archive WHERE "taskId" IN (${placeholders})`
    );
    const archivedRootIds = new Set(archivedRootRows.map(entry => entry.taskId));
    const batch: TaskRow[] = [];
    const seen = new Set<string>();
    for (const root of roots) {
        if (archivedRootIds.has(root.id) || seen.has(root.id)) continue;
        seen.add(root.id);
        batch.push(root);
    }
    if (batch.length === 0) return { archived: [], canceled: [], archivedAt: 0 };
    let frontier: TaskRow[] = [...batch];
    while (frontier.length > 0) {
        const childRows = await queryByTaskIds<TaskRow>(
            tx,
            frontier.map(member => member.id),
            placeholders =>
                `SELECT t.* FROM tasks t WHERE t."parentId" IN (${placeholders}) AND NOT EXISTS (SELECT 1 FROM task_archive a WHERE a."taskId" = t.id) ORDER BY t.number`
        );
        const childrenByParent = new Map<string, TaskRow[]>();
        for (const child of childRows) {
            if (child.parentId === null) continue;
            let children = childrenByParent.get(child.parentId);
            if (!children) {
                children = [];
                childrenByParent.set(child.parentId, children);
            }
            children.push(child);
        }
        const nextFrontier: TaskRow[] = [];
        for (const member of frontier) {
            for (const child of childrenByParent.get(member.id) ?? []) {
                if (seen.has(child.id)) continue;
                seen.add(child.id);
                batch.push(child);
                nextFrontier.push(child);
            }
        }
        frontier = nextFrontier;
    }
    const batchIds = batch.map(member => member.id);
    const liveClaims = await queryByTaskIds<{ taskId: string; machineId: string; chatId: string }>(
        tx,
        batchIds,
        placeholders =>
            `SELECT "taskId", "machineId", "chatId" FROM task_claims WHERE "taskId" IN (${placeholders}) AND state IN ('pending','accepted')`
    );
    const claimsByTask = new Map<string, { machineId: string; chatId: string }>();
    for (const claim of liveClaims) claimsByTask.set(claim.taskId, claim);
    const prefix = await spacePrefix(tx, spaceId);
    const key = (row: TaskRow) => `${prefix}-${row.number}`;
    // The worker's own chat may archive the task it works on: its claim is released with the archive.
    const claimed = batch.find(member => {
        const claim = claimsByTask.get(member.id);
        if (!claim) return false;
        return !(machine && execution.chatId && claim.machineId === machine.id && claim.chatId === execution.chatId);
    });
    if (claimed) throw new BackendError('conflict', `Task ${key(claimed)} is claimed by a chat: release it first`);
    const spaceStatuses = await listSpaceStatuses(tx, spaceId);
    const categories = new Map(spaceStatuses.map(status => [status.id, status.category]));
    const open = batch
        .map(member => ({ member, category: categories.get(member.statusId) }))
        .filter(entry => entry.category === undefined || !isClosedCategory(entry.category));
    if (open.length > 0 && !cancel) {
        const keys = open.slice(0, 5).map(({ member }) => key(member));
        throw invalid(`${keys.join(', ')} not closed: close them first, or archive with cancel`);
    }
    const latest = (await queryOne<{ latest: number }>(
        tx,
        'SELECT COALESCE(MAX("archivedAt"), 0) AS latest FROM task_archive JOIN tasks ON tasks.id=task_archive."taskId" WHERE tasks."spaceId"=$1',
        [spaceId]
    ))!.latest;
    const archivedAt = Math.max(now, latest + 1);
    const events: NewTaskEvent[] = [];
    if (open.length > 0) {
        const canceled = await resolveStatus(tx, spaceId, 'canceled');
        const statusNames = new Map(spaceStatuses.map(status => [status.id, status.name]));
        if (actor)
            for (const { member } of open)
                events.push({
                    taskId: member.id,
                    actor,
                    kind: 'edited',
                    field: 'status',
                    from: statusNames.get(member.statusId),
                    to: canceled.name,
                    createdAt: now,
                });
        const openIds = open.map(({ member }) => member.id);
        for (let offset = 0; offset < openIds.length; offset += HYDRATE_CHUNK_SIZE) {
            const chunk = openIds.slice(offset, offset + HYDRATE_CHUNK_SIZE);
            const placeholders = chunk.map((_, index) => `$${index + 3}`).join(',');
            await tx.execute(`UPDATE tasks SET "statusId"=$1, "closedAt"=$2 WHERE id IN (${placeholders})`, [
                canceled.id,
                now,
                ...chunk,
            ]);
        }
    }
    for (let offset = 0; offset < batchIds.length; offset += HYDRATE_CHUNK_SIZE) {
        const chunk = batchIds.slice(offset, offset + HYDRATE_CHUNK_SIZE);
        const placeholders = chunk.map((_, index) => `$${index + 2}`).join(',');
        await tx.execute(`UPDATE tasks SET "updatedAt"=$1, revision=revision+1 WHERE id IN (${placeholders})`, [
            now,
            ...chunk,
        ]);
        await tx.execute(
            `UPDATE task_claims SET state='released', reason='Archived', "updatedAt"=$1 WHERE "taskId" IN (${placeholders}) AND state IN ('pending','accepted')`,
            [now, ...chunk]
        );
    }
    for (let offset = 0; offset < batchIds.length; offset += ARCHIVE_INSERT_CHUNK_SIZE) {
        const chunk = batchIds.slice(offset, offset + ARCHIVE_INSERT_CHUNK_SIZE);
        const values = chunk.map((_, index) => `($${index * 2 + 1},$${index * 2 + 2})`).join(',');
        const bindings: DatabaseBinding[] = [];
        for (const id of chunk) bindings.push(id, archivedAt);
        await tx.execute(`INSERT INTO task_archive ("taskId","archivedAt") VALUES ${values}`, bindings);
    }
    if (actor) for (const taskId of batchIds) events.push({ taskId, actor, kind: 'archived', createdAt: now });
    await recordTaskEvents(tx, events);
    await clearTaskRetentionRestores(tx, batchIds);
    return {
        archived: batchIds,
        canceled: open.map(({ member }) => member.id),
        archivedAt,
    };
}

/**
 * Archives the task with every task inside it that is not archived yet, all with one `archivedAt`, so a restore brings back exactly
 * this batch. A live claim on any of them refuses it (`conflict`), except one held by the calling worker's own chat, which is
 * released; an open task refuses it (`invalid`) unless `cancel` moves it to Canceled in the same write. Members and granted workers
 * archive; archiving an archived task changes nothing.
 */
export async function archiveTask(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    reference: string,
    cancel = false,
    execution: BackendExecution = {}
): Promise<{
    task: BackendTask;
    archived: string[];
    canceled: string[];
}> {
    const { actor, machine } = await actorOf(ctx, tx, principal, spaceId, execution);
    return await withSpaceWrite(ctx, tx, spaceId, async () => {
        const root = await findTaskRow(tx, spaceId, reference);
        const { archived, canceled } = await archiveTargets(
            ctx,
            tx,
            spaceId,
            actor,
            machine,
            execution,
            [root],
            cancel
        );
        return {
            task: await hydrateTask(ctx, tx, archived.length > 0 ? await findTaskRow(tx, spaceId, root.id) : root),
            archived,
            canceled,
        };
    });
}

/**
 * Archives a list of tasks and any unarchived tasks inside them atomically in one write, sharing one `archivedAt`. Live claims,
 * open tasks, and already-archived tasks follow the exact rules of `archive()`.
 */
export async function archiveTaskBatch(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    input: { taskIds?: unknown; cancel?: unknown },
    execution: BackendExecution = {}
): Promise<{
    archived: string[];
    canceled: string[];
    archivedAt: number;
}> {
    const { actor, machine } = await actorOf(ctx, tx, principal, spaceId, execution);
    if (!input || typeof input !== 'object') throw invalid('Expected archive batch input');
    if (!Array.isArray(input.taskIds) || input.taskIds.length === 0 || input.taskIds.length > MAX_ARCHIVE_BATCH)
        throw invalid(`taskIds must be a non-empty list of up to ${MAX_ARCHIVE_BATCH}`);
    if (input.cancel !== undefined && typeof input.cancel !== 'boolean') throw invalid('cancel must be a boolean');
    const taskIds = input.taskIds;
    const cancel = input.cancel === true;
    return await withSpaceWrite(ctx, tx, spaceId, async () => {
        const roots = await resolveTaskRows(tx, spaceId, taskIds);
        return await archiveTargets(ctx, tx, spaceId, actor, machine, execution, roots, cancel);
    });
}

/**
 * Restores the task with the tasks below it archived in the same batch. Refused while its parent is archived: the parent comes back
 * first. Restoring a task on the board changes nothing.
 */
export async function unarchiveTask(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    reference: string,
    execution: BackendExecution = {}
): Promise<{
    task: BackendTask;
    restored: string[];
}> {
    const { actor } = await actorOf(ctx, tx, principal, spaceId, execution);
    return await withSpaceWrite(ctx, tx, spaceId, async () => {
        const root = await findTaskRow(tx, spaceId, reference);
        const archivedAt = await taskArchivedAt(tx, root.id);
        if (archivedAt === null) return { task: await hydrateTask(ctx, tx, root), restored: [] };
        if (root.parentId && (await taskArchivedAt(tx, root.parentId)) !== null)
            throw invalid('The task is inside an archived task: restore that one first');
        const batch = [root];
        for (const member of batch)
            batch.push(
                ...(await filterAsync(
                    await taskChildren(tx, member.id),
                    async child => (await taskArchivedAt(tx, child.id)) === archivedAt
                ))
            );
        const now = Date.now();
        for (const member of batch) {
            await tx.execute('DELETE FROM task_archive WHERE "taskId"=$1', [member.id]);
            await tx.execute('UPDATE tasks SET "updatedAt"=$1, revision=revision+1 WHERE id=$2', [now, member.id]);
        }
        await recordTaskEvents(
            tx,
            batch.map(member => ({ taskId: member.id, actor, kind: 'restored', createdAt: now }))
        );
        await rememberTaskRetentionRestores(
            tx,
            batch.map(member => member.id),
            now
        );
        return {
            task: await hydrateTask(ctx, tx, await findTaskRow(tx, spaceId, root.id)),
            restored: batch.map(member => member.id),
        };
    });
}

/** Archived tasks of the Space, the latest batch first and by number within one, `limit` at a time after the cursor `<archivedAt>.<number>`. */
export async function listArchivedTasks(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    query: {
        limit?: string | null;
        after?: string | null;
    },
    options: TaskReadOptions = {}
): Promise<{
    tasks: BackendTask[];
    nextCursor: string | null;
}> {
    await actorOf(ctx, tx, principal, spaceId, {}, options);
    const limit = query.limit ? Number(query.limit) : 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST) throw invalid(`limit is 1 to ${MAX_LIST}`);
    const after = query.after ? /^(\d+)\.(\d+)$/.exec(query.after) : null;
    if (query.after && !after) throw invalid('Pass the nextCursor of the previous page unchanged');
    const rows = await queryAll<TaskRow & { archivedAtSort: number }>(
        tx,
        `SELECT tasks.*, task_archive."archivedAt" AS "archivedAtSort" FROM tasks JOIN task_archive ON task_archive."taskId"=tasks.id
            WHERE tasks."spaceId"=$1 ${after ? 'AND (task_archive."archivedAt" < $2 OR (task_archive."archivedAt" = $3 AND tasks.number > $4))' : ''}
            ORDER BY "archivedAtSort" DESC, tasks.number ASC LIMIT ${after ? '$5' : '$2'}`,
        [...(after ? [spaceId, Number(after[1]), Number(after[1]), Number(after[2]), limit + 1] : [spaceId, limit + 1])]
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
        tasks: await hydrateTasks(
            ctx,
            tx,
            spaceId,
            page.map(({ archivedAtSort: _, ...row }) => row)
        ),
        nextCursor: rows.length > limit && last ? `${last.archivedAtSort}.${last.number}` : null,
    };
}

export async function archiveTasksForRetention(
    ctx: TaskContext,
    tx: BackendTransaction,
    spaceId: string,
    rootIds: readonly string[],
    now: number
): Promise<void> {
    if (rootIds.length === 0) return;
    await withSpaceWrite(ctx, tx, spaceId, async () => {
        const roots = await resolveTaskRows(tx, spaceId, rootIds);
        await archiveTargets(ctx, tx, spaceId, undefined, undefined, {}, roots, false, now);
    });
}

export async function removeTasksForRetention(
    ctx: TaskContext,
    tx: BackendTransaction,
    files: BackendTaskFileEffects,
    spaceId: string,
    taskIds: readonly string[]
): Promise<void> {
    for (const id of taskIds) await removeTaskRow(ctx, tx, files, spaceId, await findTaskRow(tx, spaceId, id));
}
