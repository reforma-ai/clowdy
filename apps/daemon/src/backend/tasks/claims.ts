import { queryOne } from '../database';
import { BackendError } from '../errors';
import { findStartableTask, hydrateTask } from './board';
import { actorOf, findTaskRow, formatClaim, invalid, newId, requireWorker, text, withSpaceWrite } from './context';
import { outputUrl, recordPullRequestOutput } from './references';

import type { BackendActor, BackendPrincipal, BackendTaskClaim, BackendTaskLocation } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendExecution, ClaimRow, TaskContext, TaskRow } from './context';

function pullRequest(value: unknown): string {
    const url = outputUrl(value);
    if (new URL(url).protocol !== 'https:') throw invalid('The PR URL must be HTTPS without credentials');
    return url;
}

function checkoutPath(value: unknown): string {
    const path = text(value, 'The checkout path', 4096);
    if (!path.startsWith('/') && !/^[a-z]:[\\/]/i.test(path)) throw invalid('The checkout path must be absolute');
    return path;
}

/** Inside a write: a pending claim of exactly this execution, or `conflict` while another execution holds the task. */
export async function insertTaskClaim(
    ctx: TaskContext,
    tx: BackendTransaction,
    row: TaskRow,
    spaceId: string,
    machineId: string,
    chatId: string,
    runId: string | undefined,
    actor: BackendActor
): Promise<BackendTaskClaim> {
    const live = await queryOne<ClaimRow>(
        tx,
        "SELECT * FROM task_claims WHERE \"taskId\"=$1 AND state IN ('pending','accepted')",
        [row.id]
    );
    if (live) {
        // A claim made with the chat (no run yet) is the chat's own: its agent claiming again gets it back.
        if (
            live.machineId === machineId &&
            live.chatId === chatId &&
            (live.runId === null || live.runId === (runId ?? null))
        )
            return formatClaim(ctx.store.backendId, live, spaceId);
        throw new BackendError('conflict', `Task is already claimed by chat ${live.chatId}`);
    }
    const now = Date.now();
    const claim: ClaimRow = {
        id: newId('clm'),
        taskId: row.id,
        machineId,
        chatId,
        runId: runId ?? null,
        actor: JSON.stringify(actor),
        state: 'pending',
        reason: null,
        createdAt: now,
        updatedAt: now,
    };
    await tx.execute(
        'INSERT INTO task_claims (id,"taskId","machineId","chatId","runId",actor,state,reason,"createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [
            claim.id,
            claim.taskId,
            claim.machineId,
            claim.chatId,
            claim.runId,
            claim.actor,
            claim.state,
            claim.reason,
            claim.createdAt,
            claim.updatedAt,
        ]
    );
    return formatClaim(ctx.store.backendId, claim, spaceId);
}

/**
 * Records durable intent to execute the task on this machine and chat. One live claim per task: the partial unique index makes a
 * concurrent second claim fail even across processes. The same execution claiming again gets its claim back.
 */
export async function claimTask(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    reference: string,
    execution: BackendExecution
): Promise<BackendTaskClaim> {
    const { machine, chatId, actor } = await requireWorker(ctx, tx, principal, spaceId, execution);
    // A claim names an execution that exists: a chat of this Space registered in `machine_chats`.
    const known = await queryOne(tx, 'SELECT 1 FROM machine_chats WHERE id=$1 AND "spaceId"=$2 AND "machineId"=$3', [
        chatId,
        spaceId,
        machine.id,
    ]);
    if (!known)
        throw new BackendError('forbidden', 'The claim must name a chat of this Space that runs on this machine');
    return await withSpaceWrite(
        ctx,
        tx,
        spaceId,
        async () =>
            await insertTaskClaim(
                ctx,
                tx,
                await findStartableTask(tx, spaceId, reference),
                spaceId,
                machine.id,
                chatId,
                execution.runId,
                actor
            )
    );
}

export async function settleTaskClaim(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    claimId: string,
    state: unknown,
    reason: unknown,
    execution?: BackendExecution
): Promise<BackendTaskClaim> {
    const { machine } = await requireWorker(ctx, tx, principal, spaceId, execution);
    if (state !== 'accepted' && state !== 'failed' && state !== 'released')
        throw invalid('A claim becomes accepted, failed or released');
    const why = reason === undefined ? null : text(reason, 'The reason', 2000).trim() || null;
    if (state === 'failed' && !why) throw invalid('A failed claim needs its reason');
    return await withSpaceWrite(
        ctx,
        tx,
        spaceId,
        async () => {
            const claim = await queryOne<ClaimRow>(
                tx,
                'SELECT task_claims.* FROM task_claims JOIN tasks ON tasks.id=task_claims."taskId" WHERE task_claims.id=$1 AND tasks."spaceId"=$2',
                [claimId, spaceId]
            );
            if (!claim || claim.machineId !== machine.id) throw new BackendError('not_found', 'Claim not found');
            if (claim.state === state) return formatClaim(ctx.store.backendId, claim, spaceId);
            if (claim.state === 'failed' || claim.state === 'released')
                throw new BackendError('conflict', `The claim is already ${claim.state}`);
            if (state === 'accepted') await findStartableTask(tx, spaceId, claim.taskId);
            const now = Date.now();
            await tx.execute('UPDATE task_claims SET state=$1, reason=$2, "updatedAt"=$3 WHERE id=$4', [
                state,
                why,
                now,
                claim.id,
            ]);
            return formatClaim(ctx.store.backendId, { ...claim, state, reason: why, updatedAt: now }, spaceId);
        },
        state !== 'accepted'
    );
}

export async function addTaskLocation(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    reference: string,
    input: {
        path?: unknown;
        prUrl?: unknown;
    },
    execution: BackendExecution
): Promise<BackendTaskLocation> {
    const { machine, chatId, actor } = await requireWorker(ctx, tx, principal, spaceId, execution);
    const path = checkoutPath(input?.path);
    const prUrl = input.prUrl === undefined ? undefined : pullRequest(input.prUrl);
    return await withSpaceWrite(ctx, tx, spaceId, async () => {
        const row = await findTaskRow(tx, spaceId, reference);
        const location: BackendTaskLocation = {
            id: newId('loc'),
            taskId: row.id,
            backendId: ctx.store.backendId,
            spaceId,
            machineId: machine.id,
            chatId,
            ...(execution.runId && { runId: execution.runId }),
            path,
            ...(prUrl && { prUrl }),
        };
        await tx.execute(
            'INSERT INTO task_locations (id,"taskId","machineId","chatId","runId",path,"prUrl") VALUES ($1,$2,$3,$4,$5,$6,$7)',
            [location.id, row.id, machine.id, chatId, execution.runId ?? null, path, prUrl ?? null]
        );
        if (prUrl) await recordPullRequestOutput(tx, row.id, prUrl, actor);
        return location;
    });
}

/** A worker changes the path or pull request of a place on its own machine; `prUrl: null` clears it. */
export async function updateTaskLocation(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    reference: string,
    locationId: string,
    input: {
        path?: unknown;
        prUrl?: unknown;
    },
    execution: BackendExecution
): Promise<BackendTaskLocation> {
    const { machine, actor } = await requireWorker(ctx, tx, principal, spaceId, execution);
    return await withSpaceWrite(ctx, tx, spaceId, async () => {
        const task = await findTaskRow(tx, spaceId, reference);
        const existing = await queryOne<{ path: string; prUrl: string | null }>(
            tx,
            'SELECT id, "taskId", "machineId", "chatId", "runId", path, "prUrl" FROM task_locations WHERE id=$1 AND "taskId"=$2 AND "machineId"=$3',
            [locationId, task.id, machine.id]
        );
        if (!existing) throw new BackendError('not_found', 'Location not found');
        const path = input.path === undefined ? existing.path : checkoutPath(input.path);
        const prUrl =
            input.prUrl === null ? null : input.prUrl === undefined ? existing.prUrl : pullRequest(input.prUrl);
        await tx.execute('UPDATE task_locations SET path=$1, "prUrl"=$2 WHERE id=$3', [path, prUrl, locationId]);
        if (input.prUrl !== undefined && prUrl) await recordPullRequestOutput(tx, task.id, prUrl, actor);
        return (await hydrateTask(ctx, tx, task)).locations.find(
            location => location.id === locationId
        ) as BackendTaskLocation;
    });
}

/** A member removes any place of the Space's task; a worker only the places on its own machine. */
export async function removeTaskLocation(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    reference: string,
    locationId: string
): Promise<void> {
    const { machine } = await actorOf(ctx, tx, principal, spaceId);
    await withSpaceWrite(ctx, tx, spaceId, async () => {
        const row = await findTaskRow(tx, spaceId, reference);
        const removed = await tx.execute(
            `DELETE FROM task_locations WHERE id=$1 AND "taskId"=$2${machine ? ' AND "machineId"=$3' : ''}`,
            machine ? [locationId, row.id, machine.id] : [locationId, row.id]
        );
        if (removed === 0) throw new BackendError('not_found', 'Location not found');
    });
}
