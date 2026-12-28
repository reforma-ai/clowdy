import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { hydrateTasks } from './board';
import {
    actorOf,
    assertMachineOwnerAccess,
    findTaskRow,
    flatMapAsync,
    invalid,
    requireWorker,
    statusCategory,
    taskArchivedAt,
    text,
    withSpaceWrite,
} from './context';

import type {
    BackendChatActivityEntry,
    BackendPrincipal,
    BackendTask,
    BackendTaskChatActivity,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendExecution, TaskContext, TaskReadOptions, TaskRow } from './context';

const LOCAL_RUN_STATUSES = new Set([
    'queued',
    'running',
    'waiting_background',
    'waiting_user',
    'blocked',
    'succeeded',
    'failed',
    'cancelled',
    'interrupted',
]);

/** The ID a machine gives its own local chat: printable, short, no separators that could make it look like another kind of ID. */
function localChatRef(value: unknown): string {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(value))
        throw invalid('The local chat ID is not valid');
    return value;
}

function localRunStatus(value: unknown): string {
    if (typeof value !== 'string' || !LOCAL_RUN_STATUSES.has(value)) throw invalid('Unknown run status');
    return value;
}

/** A task a chat may list: on the board and not canceled. */
export async function findLinkableTask(tx: BackendTransaction, spaceId: string, reference: string): Promise<TaskRow> {
    const row = await findTaskRow(tx, spaceId, reference);
    if ((await taskArchivedAt(tx, row.id)) !== null) throw invalid('The task is archived: restore it first');
    if ((await statusCategory(tx, row.statusId)) === 'canceled') throw invalid('The task is canceled: reopen it first');
    return row;
}

/** A worker acting for one of its own chats: a chat of this Space registered to this machine. */
export async function requireOwnMachineChat(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    chatId: string,
    options: TaskReadOptions = {}
): Promise<void> {
    const { machine } = await requireWorker(ctx, tx, principal, spaceId, { chatId }, options);
    const owned = await queryOne(tx, 'SELECT 1 FROM machine_chats WHERE id=$1 AND "spaceId"=$2 AND "machineId"=$3', [
        chatId,
        spaceId,
        machine.id,
    ]);
    if (!owned) throw new BackendError('not_found', 'Chat not found');
}

/**
 * Chats the machines of one account may register: far more than a person opens, and a bound for a machine that makes them
 * up. Those of removed machines stay and count, or replacing a machine would start over.
 */
const MAX_ACCOUNT_CHATS = 50_000;
/** Tasks one report may link a chat to, and all tasks a chat is linked to by reports. */
export const MAX_LINKED_TASKS = 500;

async function machineChatRoom(tx: BackendTransaction, machineId: string): Promise<number> {
    const row = await queryOne<{ n: number }>(
        tx,
        `SELECT count(*) AS n FROM machine_chats WHERE "machineId" IN (
            SELECT id FROM machines WHERE "ownerUserId"=(SELECT "ownerUserId" FROM machines WHERE id=$1)
        )`,
        [machineId]
    );
    return MAX_ACCOUNT_CHATS - row!.n;
}

async function assertMachineChatRoom(tx: BackendTransaction, machineId: string): Promise<void> {
    if ((await machineChatRoom(tx, machineId)) <= 0)
        throw new BackendError('conflict', 'The machines of this account have too many chats');
}

/** Registers or updates a single native chat on a granted machine before claiming or linking tasks. */
export async function registerMachineChat(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    rawChatId: string,
    body: Record<string, unknown>,
    execution: BackendExecution
): Promise<{
    id: string;
    spaceId: string;
    machineId: string;
    ownerUserId: string;
}> {
    const chatId = localChatRef(rawChatId);
    const { machine, actor } = await requireWorker(ctx, tx, principal, spaceId, {
        chatId,
        ownerUserId: execution.ownerUserId,
    });
    const ownerUserId = actor.kind === 'agent' ? actor.ownerUserId : machine.ownerUserId;
    const projectId = body.projectId === undefined ? '' : text(body.projectId, 'projectId', 200);
    const runStatus = body.runStatus === undefined || body.runStatus === null ? null : localRunStatus(body.runStatus);
    await ctx.store.assertSpaceExists(tx, spaceId);
    const existing = await queryOne<{ spaceId: string; machineId: string }>(
        tx,
        'SELECT "spaceId", "machineId" FROM machine_chats WHERE id=$1',
        [chatId]
    );
    if (existing && (existing.spaceId !== spaceId || existing.machineId !== machine.id)) {
        throw new BackendError('forbidden', 'Chat belongs to another Space or machine');
    }
    if (!existing) await assertMachineChatRoom(tx, machine.id);
    const now = Date.now();
    await tx.execute(
        tx.dialect === 'postgres'
            ? `INSERT INTO machine_chats (id, "spaceId", "machineId", "projectId", "ownerUserId", "runStatus", "createdAt", "updatedAt")
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                ON CONFLICT(id) DO UPDATE SET
                    "projectId" = CASE WHEN excluded."projectId" <> '' THEN excluded."projectId" ELSE machine_chats."projectId" END,
                    "runStatus" = COALESCE(excluded."runStatus", machine_chats."runStatus"),
                    "updatedAt" = GREATEST(machine_chats."updatedAt", excluded."updatedAt")`
            : `INSERT INTO machine_chats (id, "spaceId", "machineId", "projectId", "ownerUserId", "runStatus", "createdAt", "updatedAt")
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                ON CONFLICT(id) DO UPDATE SET
                    "projectId" = CASE WHEN excluded."projectId" <> '' THEN excluded."projectId" ELSE machine_chats."projectId" END,
                    "runStatus" = COALESCE(excluded."runStatus", machine_chats."runStatus"),
                    "updatedAt" = MAX(machine_chats."updatedAt", excluded."updatedAt")`,
        [chatId, spaceId, machine.id, projectId, ownerUserId, runStatus, now, now]
    );
    return { id: chatId, spaceId, machineId: machine.id, ownerUserId };
}

/** Applies worker chat-activity metadata updates (no titles, prompts, or transcripts). */
export async function upsertMachineChats(
    ctx: TaskContext,
    tx: BackendTransaction,
    machineId: string,
    entries: readonly BackendChatActivityEntry[]
): Promise<void> {
    if (entries.length === 0) return;
    const spaces = new Map<string, string | null>();
    const ownerForSpace = async (spaceId: string): Promise<string | null> => {
        if (spaces.has(spaceId)) return spaces.get(spaceId)!;
        try {
            const { machine } = await ctx.store.spaceFor(
                tx,
                { backendId: ctx.store.backendId, kind: 'worker', machineId },
                spaceId
            );
            const owner = machine?.ownerUserId ?? null;
            spaces.set(spaceId, owner);
            return owner;
        } catch (error) {
            if (error instanceof BackendError) {
                spaces.set(spaceId, null);
                return null;
            }
            throw error;
        }
    };
    const now = Date.now();
    let room: number | undefined;
    for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        let chatId: string;
        try {
            chatId = localChatRef(entry.id);
        } catch {
            continue;
        }
        const machineOwner = await ownerForSpace(entry.spaceId);
        if (!machineOwner) continue;
        if (entry.deleted) {
            await tx.execute('DELETE FROM machine_chats WHERE id=$1 AND "spaceId"=$2 AND "machineId"=$3', [
                chatId,
                entry.spaceId,
                machineId,
            ]);
            await tx.execute(
                'DELETE FROM task_local_chats WHERE "machineId"=$1 AND "localChatId"=$2 AND "spaceId"=$3',
                [machineId, chatId, entry.spaceId]
            );
            await tx.execute(
                "UPDATE task_claims SET state='released', reason='Chat deleted', \"updatedAt\"=$1 WHERE \"chatId\"=$2 AND \"machineId\"=$3 AND state IN ('pending','accepted')",
                [now, chatId, machineId]
            );
            continue;
        }
        let ownerUserId = machineOwner;
        if (entry.ownerUserId !== undefined) {
            try {
                await assertMachineOwnerAccess(ctx, tx, machineId, entry.spaceId, entry.ownerUserId);
                ownerUserId = entry.ownerUserId;
            } catch {
                continue;
            }
        }
        const runStatus =
            entry.runStatus === null || entry.runStatus === undefined
                ? null
                : LOCAL_RUN_STATUSES.has(entry.runStatus)
                  ? entry.runStatus
                  : null;
        const createdAt = Number.isFinite(entry.createdAt) ? entry.createdAt : now;
        const updatedAt = Number.isFinite(entry.updatedAt) ? entry.updatedAt : now;
        const projectId = typeof entry.projectId === 'string' ? entry.projectId.slice(0, 200) : '';
        const conflict = await queryOne<{ spaceId: string; machineId: string }>(
            tx,
            'SELECT "spaceId", "machineId" FROM machine_chats WHERE id=$1',
            [chatId]
        );
        if (conflict && (conflict.spaceId !== entry.spaceId || conflict.machineId !== machineId)) continue;
        if (!conflict) {
            room ??= await machineChatRoom(tx, machineId);
            if (room <= 0) continue;
            room--;
        }
        await tx.execute(
            tx.dialect === 'postgres'
                ? `INSERT INTO machine_chats (id, "spaceId", "machineId", "projectId", "ownerUserId", "runStatus", "createdAt", "updatedAt")
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                    ON CONFLICT(id) DO UPDATE SET
                        "projectId" = CASE WHEN excluded."projectId" <> '' THEN excluded."projectId" ELSE machine_chats."projectId" END,
                        "runStatus" = excluded."runStatus",
                        "updatedAt" = GREATEST(machine_chats."updatedAt", excluded."updatedAt")`
                : `INSERT INTO machine_chats (id, "spaceId", "machineId", "projectId", "ownerUserId", "runStatus", "createdAt", "updatedAt")
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                    ON CONFLICT(id) DO UPDATE SET
                        "projectId" = CASE WHEN excluded."projectId" <> '' THEN excluded."projectId" ELSE machine_chats."projectId" END,
                        "runStatus" = excluded."runStatus",
                        "updatedAt" = MAX(machine_chats."updatedAt", excluded."updatedAt")`,
            [chatId, entry.spaceId, machineId, projectId, ownerUserId, runStatus, createdAt, updatedAt]
        );
        if (!Array.isArray(entry.taskIds)) continue;
        const taskIds = entry.taskIds.slice(0, MAX_LINKED_TASKS).filter(id => typeof id === 'string');
        if (!taskIds.length) continue;
        const links = await queryOne<{ n: number }>(
            tx,
            'SELECT count(*) AS n FROM machine_chat_tasks WHERE "chatId"=$1',
            [chatId]
        );
        if (links!.n >= MAX_LINKED_TASKS) continue;
        const placeholders = taskIds.map((_, i) => `$${i + 5}`).join(', ');
        const linked = await tx.execute(
            `INSERT INTO machine_chat_tasks ("chatId","taskId")
             SELECT $1, task.id FROM tasks task
             JOIN task_statuses status ON status.id=task."statusId"
             JOIN spaces space ON space.id=task."spaceId"
             JOIN machine_chats chat ON chat.id=$1 AND chat."spaceId"=space.id
                 AND chat."machineId"=$3 AND chat."ownerUserId"=$4
             WHERE task."spaceId"=$2 AND task.id IN (${placeholders}) AND status.category<>'canceled'
                 AND NOT EXISTS (SELECT 1 FROM task_archive WHERE "taskId"=task.id)
             ON CONFLICT DO NOTHING`,
            [chatId, entry.spaceId, machineId, ownerUserId, ...taskIds]
        );
        if (linked) await tx.execute('UPDATE task_spaces SET revision=revision+1 WHERE "spaceId"=$1', [entry.spaceId]);
    }
}

/**
 * The chats of the Space linked to the task or holding its live claim, and which one holds the claim. The caller checked
 * the actor's membership and decides what of each chat the actor may see.
 */
export async function readTaskChats(
    tx: BackendTransaction,
    spaceId: string,
    reference: string
): Promise<{
    chatIds: string[];
    claimChatId: string | null;
}> {
    const row = await findTaskRow(tx, spaceId, reference);
    const claim = await queryOne<{ chatId: string }>(
        tx,
        'SELECT "chatId" FROM task_claims WHERE "taskId"=$1 AND state IN (\'pending\',\'accepted\')',
        [row.id]
    );
    const chatIds = (
        await queryAll<{ id: string }>(
            tx,
            `SELECT id FROM machine_chats WHERE "spaceId"=$1 AND id IN (
                    SELECT "chatId" FROM machine_chat_tasks WHERE "taskId"=$2
                    UNION SELECT "chatId" FROM task_claims WHERE "taskId"=$2 AND state IN ('pending','accepted')
                ) ORDER BY "createdAt", id`,
            [spaceId, row.id]
        )
    ).map(chat => chat.id);
    return { chatIds, claimChatId: claim?.chatId ?? null };
}

/**
 * A worker records that an ordinary chat of its machine works on the task: the chat named in `x-clowdy-chat`.
 * Metadata only: no title, no transcript. Stored solely in `machine_chats` + `machine_chat_tasks`.
 */
export async function recordLocalTaskChat(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    reference: string,
    execution: BackendExecution,
    body: Record<string, unknown>
): Promise<{
    taskId: string;
    localChatId: string;
    runStatus: string | null;
}> {
    const { machine, chatId, actor } = await requireWorker(ctx, tx, principal, spaceId, execution);
    const ownerUserId = actor.kind === 'agent' ? actor.ownerUserId : machine.ownerUserId;
    const localChatId = localChatRef(chatId);
    const runStatus = body.runStatus === undefined ? null : localRunStatus(body.runStatus);
    return await withSpaceWrite(ctx, tx, spaceId, async () => {
        const row = await findLinkableTask(tx, spaceId, reference);
        const existing = await queryOne<{ spaceId: string; machineId: string }>(
            tx,
            'SELECT "spaceId", "machineId" FROM machine_chats WHERE id=$1',
            [localChatId]
        );
        if (existing && (existing.spaceId !== spaceId || existing.machineId !== machine.id)) {
            throw new BackendError('forbidden', 'Chat belongs to another Space or machine');
        }
        if (!existing) await assertMachineChatRoom(tx, machine.id);
        const now = Date.now();
        await tx.execute(
            tx.dialect === 'postgres'
                ? `INSERT INTO machine_chats (id, "spaceId", "machineId", "projectId", "ownerUserId", "runStatus", "createdAt", "updatedAt")
            VALUES ($1, $2, $3, '', $4, $5, $6, $7)
            ON CONFLICT(id) DO UPDATE SET
                "runStatus"=COALESCE(excluded."runStatus", machine_chats."runStatus"),
                "ownerUserId"=excluded."ownerUserId",
                "updatedAt"=GREATEST(machine_chats."updatedAt", excluded."updatedAt")`
                : `INSERT INTO machine_chats (id, "spaceId", "machineId", "projectId", "ownerUserId", "runStatus", "createdAt", "updatedAt")
            VALUES ($1, $2, $3, '', $4, $5, $6, $7)
            ON CONFLICT(id) DO UPDATE SET
                "runStatus"=COALESCE(excluded."runStatus", machine_chats."runStatus"),
                "ownerUserId"=excluded."ownerUserId",
                "updatedAt"=MAX(machine_chats."updatedAt", excluded."updatedAt")`,
            [localChatId, spaceId, machine.id, ownerUserId, runStatus, now, now]
        );
        await tx.execute('INSERT INTO machine_chat_tasks ("chatId","taskId") VALUES ($1,$2) ON CONFLICT DO NOTHING', [
            localChatId,
            row.id,
        ]);
        const stored = (await queryOne<{ runStatus: string | null }>(
            tx,
            'SELECT "runStatus" FROM machine_chats WHERE id=$1',
            [localChatId]
        ))!;
        return { taskId: row.id, localChatId, runStatus: stored.runStatus };
    });
}

/** The tasks linked to a chat, archived ones included; the caller checked that the actor reads the chat. */
export async function readChatTasks(
    ctx: TaskContext,
    tx: BackendTransaction,
    spaceId: string,
    chatId: string
): Promise<BackendTask[]> {
    const rows = await queryAll<TaskRow>(
        tx,
        `SELECT tasks.* FROM tasks WHERE tasks."spaceId"=$1 AND EXISTS (
                SELECT 1 FROM machine_chat_tasks WHERE machine_chat_tasks."chatId"=$2 AND machine_chat_tasks."taskId"=tasks.id
            ) ORDER BY tasks.number`,
        [spaceId, chatId]
    );
    return await hydrateTasks(ctx, tx, spaceId, rows);
}

/** The chat's linked tasks: for the chat's owner or the worker machine holding it. */
export async function readLinkedTasks(
    ctx: TaskContext,
    tx: BackendTransaction,
    actor: BackendPrincipal,
    spaceId: string,
    chatId: string,
    options: TaskReadOptions = {}
): Promise<BackendTask[]> {
    if (actor.kind === 'worker') {
        await requireOwnMachineChat(ctx, tx, actor, spaceId, chatId, options);
    } else {
        const { actor: client } = await actorOf(ctx, tx, actor, spaceId, {}, options);
        const mc = await queryOne<{ ownerUserId: string }>(
            tx,
            'SELECT "ownerUserId" FROM machine_chats WHERE id=$1 AND "spaceId"=$2',
            [chatId, spaceId]
        );
        if (!mc || client.kind !== 'user' || mc.ownerUserId !== client.userId)
            throw new BackendError('not_found', 'Chat not found');
    }
    return await readChatTasks(ctx, tx, spaceId, chatId);
}

/** Privacy-safe activity of chats working on a task from the `machine_chats` registry. */
export async function readTaskActivity(
    ctx: TaskContext,
    tx: BackendTransaction,
    actor: BackendPrincipal,
    spaceId: string,
    taskRef: string,
    options: TaskReadOptions = {}
): Promise<BackendTaskChatActivity[]> {
    if (actor.backendId !== ctx.store.backendId || actor.kind !== 'client') throw new BackendError('forbidden');
    await actorOf(ctx, tx, actor, spaceId, {}, options);
    const ref = text(taskRef, 'task', 200);
    const { chatIds, claimChatId } = await readTaskChats(tx, spaceId, ref);
    return await flatMapAsync(chatIds, async (chatId): Promise<BackendTaskChatActivity[]> => {
        const mc = await queryOne<{ id: string; machineId: string; ownerUserId: string; runStatus: string | null }>(
            tx,
            'SELECT * FROM machine_chats WHERE id=$1 AND "spaceId"=$2',
            [chatId, spaceId]
        );
        if (!mc) return [];
        try {
            const { machine } = await ctx.store.spaceFor(
                tx,
                { backendId: ctx.store.backendId, kind: 'worker', machineId: mc.machineId },
                spaceId
            );
            if (!machine) return [];
        } catch (error) {
            if (error instanceof BackendError) return [];
            throw error;
        }
        return [
            {
                readable: false as const,
                visibility: 'private' as const,
                creatorUserId: mc.ownerUserId,
                state: 'ready' as const,
                runStatus: mc.runStatus,
                claim: mc.id === claimChatId,
                local: true as const,
                ...(mc.ownerUserId === actor.userId && {
                    localChat: { machineId: mc.machineId, localChatId: mc.id },
                }),
            },
        ];
    });
}
