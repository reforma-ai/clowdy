import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';

import type {
    BackendActor,
    BackendPrincipal,
    BackendSpace,
    BackendTask,
    BackendTaskClaim,
    BackendTaskLabel,
    BackendTaskStatus,
    BackendTaskStatusCategory,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendMachines } from '../machines';
import type { BackendStore } from '../store';

/** Internal sentinel thrown when a read-only task query hits a Space whose `task_spaces` row has not been initialized yet. */
export class NeedsSpaceInitError extends Error {
    constructor(readonly spaceId: string) {
        super(`Space ${spaceId} task metadata is not initialized`);
        this.name = 'NeedsSpaceInitError';
    }
}

export interface TaskReadOptions {
    readOnly?: boolean;
}

export interface HydrateTasksOptions {
    nonArchived?: boolean;
    scopeWide?: boolean;
    prefix?: string;
}

/** The run a worker acts for, from its request headers. */
export interface BackendExecution {
    chatId?: string;
    runId?: string;
    ownerUserId?: string;
    /** The automation run the chat works in, in the words of its device. */
    automationRunId?: string;
    /** The agent of the chat has full permissions. A device that does not know this word says nothing, and then the agent counts as limited. */
    rights?: 'full';
}

export interface TaskRow {
    priority: BackendTask['priority'] | null;
    estimate: BackendTask['estimate'] | null;
    id: string;
    spaceId: string;
    number: number;
    title: string;
    description: string;
    statusId: string;
    parentId: string | null;
    createdBy: string;
    createdAt: number;
    updatedAt: number;
    closedAt: number | null;
    revision: number;
}

export interface ClaimRow extends Omit<BackendTaskClaim, 'actor' | 'backendId' | 'spaceId' | 'reason' | 'runId'> {
    actor: string;
    reason: string | null;
    runId: string | null;
}

export interface TaskChange {
    spaceId: string;
    /** Without it the task is new. */
    before?: BackendTask;
    after: BackendTask;
    actor: BackendActor;
    execution?: BackendExecution;
}

/** Hears of tasks inside the transaction that changes them, and not of an import or the archive: there nobody decided about a single task. */
export interface TaskWatcher {
    changed(tx: BackendTransaction, change: TaskChange): Promise<void>;
    /** The task is gone. `row` is its last state. */
    removed(tx: BackendTransaction, row: TaskRow): Promise<void>;
}

export interface TaskContext {
    readonly store: BackendStore;
    readonly machines: BackendMachines;
    readonly watcher?: TaskWatcher;
}

export const HYDRATE_CHUNK_SIZE = 500;
export const MAX_TITLE = 500;
export const MAX_TEXT = 100000;
export const MAX_LIST = 100;

const DEFAULT_STATUSES: Omit<BackendTaskStatus, 'id'>[] = [
    { name: 'Backlog', category: 'backlog' },
    { name: 'To do', category: 'todo' },
    { name: 'In progress', category: 'active' },
    { name: 'Review', category: 'review' },
    { name: 'Done', category: 'done' },
    { name: 'Canceled', category: 'canceled' },
];

export const newId = (prefix: string) => `${prefix}_${crypto.randomUUID()}`;
export const invalid = (detail: string) => new BackendError('invalid', detail);

export function text(value: unknown, field: string, max: number): string {
    if (typeof value !== 'string' || value.length > max || value.includes('\0'))
        throw invalid(`${field} must be text up to ${max} characters`);
    return value;
}

export function list(value: unknown, field: string): unknown[] {
    if (!Array.isArray(value) || value.length > MAX_LIST) throw invalid(`${field} must be a list of up to ${MAX_LIST}`);
    return value;
}

export async function queryByTaskIds<Row>(
    tx: BackendTransaction,
    taskIds: readonly string[],
    buildSql: (placeholders: string) => string
): Promise<Row[]> {
    const out: Row[] = [];
    for (let offset = 0; offset < taskIds.length; offset += HYDRATE_CHUNK_SIZE) {
        const chunk = taskIds.slice(offset, offset + HYDRATE_CHUNK_SIZE);
        const placeholders = chunk.map((_, index) => `$${index + 1}`).join(',');
        out.push(...(await queryAll<Row>(tx, buildSql(placeholders), chunk)));
    }
    return out;
}

export async function mapAsync<Value, Result>(
    values: readonly Value[],
    work: (value: Value, index: number) => Promise<Result>
): Promise<Result[]> {
    const result: Result[] = [];
    for (const [index, value] of values.entries()) result.push(await work(value, index));
    return result;
}

export async function eachAsync<Value>(
    values: readonly Value[],
    work: (value: Value, index: number) => Promise<unknown>
): Promise<void> {
    for (const [index, value] of values.entries()) await work(value, index);
}

export async function filterAsync<Value>(
    values: readonly Value[],
    predicate: (value: Value) => Promise<boolean>
): Promise<Value[]> {
    const result: Value[] = [];
    for (const value of values) if (await predicate(value)) result.push(value);
    return result;
}

export async function flatMapAsync<Value, Result>(
    values: readonly Value[],
    work: (value: Value) => Promise<Result[]>
): Promise<Result[]> {
    return (await mapAsync(values, work)).flat();
}

/**
 * A worker may act for another user of its machine (`x-clowdy-chat-owner`) only when that user has workspace access to the machine
 * and, for Space work, reaches the Space.
 */
export async function assertChatOwner(
    store: BackendStore,
    machines: BackendMachines,
    tx: BackendTransaction,
    machineId: string,
    ownerUserId: string,
    spaceId?: string
): Promise<void> {
    const clientActor: BackendPrincipal = { backendId: store.backendId, kind: 'client', userId: ownerUserId };
    const space = spaceId !== undefined ? (await store.spaceFor(tx, clientActor, spaceId)).space : undefined;
    try {
        const auth = await machines.authorizeWorkspace(tx, clientActor, machineId);
        if (space && auth.access !== 'owner' && !auth.usableTeamIds.includes(space.teamId))
            throw new BackendError('forbidden', 'This machine is not shared with the organization of this Space');
    } catch (error) {
        if (error instanceof BackendError && error.code === 'not_found') {
            throw new BackendError('forbidden', 'The named chat owner has no workspace access to this machine');
        }
        throw error;
    }
}

export async function assertMachineOwnerAccess(
    ctx: TaskContext,
    tx: BackendTransaction,
    machineId: string,
    spaceId: string,
    ownerUserId: string
): Promise<void> {
    await assertChatOwner(ctx.store, ctx.machines, tx, machineId, ownerUserId, spaceId);
}

export async function authenticateActor(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    execution: BackendExecution = {}
) {
    const { space, machine } = await ctx.store.spaceFor(tx, principal, spaceId);
    let workerOwnerId = machine?.ownerUserId;
    if (principal.kind === 'worker' && execution.ownerUserId !== undefined) {
        // Only an active Space member with workspace access on this machine can be named as the chat owner.
        await assertMachineOwnerAccess(ctx, tx, machine!.id, spaceId, execution.ownerUserId);
        workerOwnerId = execution.ownerUserId;
    }
    const actor: BackendActor =
        principal.kind === 'client'
            ? { kind: 'user', userId: principal.userId }
            : {
                  kind: 'agent',
                  machineId: (machine as NonNullable<typeof machine>).id,
                  ownerUserId: workerOwnerId!,
                  ...(execution.chatId && { chatId: execution.chatId }),
                  ...(execution.runId && { runId: execution.runId }),
              };
    return { space, actor, machine };
}

/** Statuses and numbering are made with the first task access of a Space, in the same write. */
export async function ensureSpace(tx: BackendTransaction, space: Pick<BackendSpace, 'id' | 'name'>): Promise<void> {
    if (await queryOne(tx, 'SELECT 1 FROM task_spaces WHERE "spaceId"=$1', [space.id])) return;
    const letters = space.name.toUpperCase().replace(/[^A-Z]/g, '');
    await tx.execute('INSERT INTO task_spaces ("spaceId",prefix,"nextNumber",revision) VALUES ($1,$2,1,0)', [
        space.id,
        letters.slice(0, 3) || 'TSK',
    ]);
    await eachAsync(
        DEFAULT_STATUSES,
        async (status, position) =>
            await tx.execute(
                'INSERT INTO task_statuses (id,"spaceId",name,category,position) VALUES ($1,$2,$3,$4,$5)',
                [newId('sts'), space.id, status.name, status.category, position]
            )
    );
}

export async function actorOf(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    execution: BackendExecution = {},
    options: TaskReadOptions = {}
) {
    const access = await authenticateActor(ctx, tx, principal, spaceId, execution);
    if (options.readOnly) {
        if (!(await queryOne(tx, 'SELECT 1 FROM task_spaces WHERE "spaceId"=$1', [access.space.id])))
            throw new NeedsSpaceInitError(access.space.id);
    } else {
        await ensureSpace(tx, access.space);
    }
    return access;
}

export async function requireWorker(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    execution: BackendExecution = {},
    options: TaskReadOptions = {}
) {
    const access = await actorOf(ctx, tx, principal, spaceId, execution, options);
    if (!access.machine) throw new BackendError('forbidden', 'Only a worker machine acts for an execution');
    if (!execution.chatId) throw invalid('The worker names its chat in x-clowdy-chat');
    return { ...access, machine: access.machine, chatId: execution.chatId };
}

/** A member's client; workers do not archive, delete or curate labels. */
export async function requireMember(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string
) {
    const access = await actorOf(ctx, tx, principal, spaceId);
    if (access.machine || principal.kind !== 'client') throw new BackendError('forbidden', 'Only a member can do this');
    return { ...access, userId: principal.userId };
}

export async function withSpaceWrite<T>(
    ctx: TaskContext,
    tx: BackendTransaction,
    spaceId: string,
    work: () => Promise<T> | T
): Promise<T> {
    await ctx.store.assertSpaceExists(tx, spaceId);
    const result = await work();
    await tx.execute('UPDATE task_spaces SET revision=revision+1 WHERE "spaceId"=$1', [spaceId]);
    return result;
}

export async function spacePrefix(tx: BackendTransaction, spaceId: string): Promise<string> {
    return (await queryOne<{ prefix: string }>(tx, 'SELECT prefix FROM task_spaces WHERE "spaceId"=$1', [spaceId]))!
        .prefix;
}

export async function listSpaceStatuses(tx: BackendTransaction, spaceId: string): Promise<BackendTaskStatus[]> {
    return await queryAll<BackendTaskStatus>(
        tx,
        'SELECT id, name, category FROM task_statuses WHERE "spaceId"=$1 ORDER BY position',
        [spaceId]
    );
}

export async function listSpaceLabels(tx: BackendTransaction, spaceId: string): Promise<BackendTaskLabel[]> {
    return await queryAll<BackendTaskLabel>(
        tx,
        'SELECT id, name, color FROM task_labels WHERE "spaceId"=$1 ORDER BY name',
        [spaceId]
    );
}

export async function resolveStatus(
    tx: BackendTransaction,
    spaceId: string,
    value: unknown
): Promise<BackendTaskStatus> {
    const wanted = text(value, 'A status', 200).trim().toLowerCase();
    const statuses = await listSpaceStatuses(tx, spaceId);
    const found =
        statuses.find(status => status.id === value) ??
        statuses.find(status => status.name.toLowerCase() === wanted) ??
        statuses.find(status => status.category === wanted);
    if (!found) throw invalid(`Unknown status. Statuses: ${statuses.map(status => status.name).join(', ')}`);
    return found;
}

export async function statusCategory(tx: BackendTransaction, statusId: string): Promise<BackendTaskStatusCategory> {
    return (await queryOne<{ category: BackendTaskStatusCategory }>(
        tx,
        'SELECT category FROM task_statuses WHERE id=$1',
        [statusId]
    ))!.category;
}

export async function findTaskRow(tx: BackendTransaction, spaceId: string, reference: unknown): Promise<TaskRow> {
    const ref = text(reference, 'A task', 200).trim();
    const match = /^(.+)-(\d+)$/.exec(ref);
    const row =
        (await queryOne<TaskRow>(tx, 'SELECT * FROM tasks WHERE "spaceId"=$1 AND id=$2', [spaceId, ref])) ??
        (match && match[1].toUpperCase() === (await spacePrefix(tx, spaceId))
            ? await queryOne<TaskRow>(tx, 'SELECT * FROM tasks WHERE "spaceId"=$1 AND number=$2', [
                  spaceId,
                  Number(match[2]),
              ])
            : null);
    // A task of another Space reads as missing: its existence is not disclosed.
    if (!row) throw new BackendError('not_found', `Task ${ref} not found`);
    return row;
}

/** Resolves a list of task IDs or Space keys in bulk, preserving input order and failing with `not_found` if any is missing. */
export async function resolveTaskRows(
    tx: BackendTransaction,
    spaceId: string,
    references: readonly unknown[]
): Promise<TaskRow[]> {
    const refs = [...new Set(references.map(reference => text(reference, 'A task', 200).trim()))];
    const prefix = await spacePrefix(tx, spaceId);
    const keyNumbers = new Map<string, number>();
    const numbers: number[] = [];
    for (const ref of refs) {
        const match = /^(.+)-(\d+)$/.exec(ref);
        if (match && match[1].toUpperCase() === prefix) {
            const num = Number(match[2]);
            keyNumbers.set(ref, num);
            numbers.push(num);
        }
    }
    const byId = new Map<string, TaskRow>();
    for (let offset = 0; offset < refs.length; offset += HYDRATE_CHUNK_SIZE) {
        const chunk = refs.slice(offset, offset + HYDRATE_CHUNK_SIZE);
        const placeholders = chunk.map((_, index) => `$${index + 2}`).join(',');
        const rows = await queryAll<TaskRow>(tx, `SELECT * FROM tasks WHERE "spaceId"=$1 AND id IN (${placeholders})`, [
            spaceId,
            ...chunk,
        ]);
        for (const row of rows) byId.set(row.id, row);
    }
    const byNumber = new Map<number, TaskRow>();
    if (numbers.length > 0) {
        const uniqueNumbers = [...new Set(numbers)];
        for (let offset = 0; offset < uniqueNumbers.length; offset += HYDRATE_CHUNK_SIZE) {
            const chunk = uniqueNumbers.slice(offset, offset + HYDRATE_CHUNK_SIZE);
            const placeholders = chunk.map((_, index) => `$${index + 2}`).join(',');
            const rows = await queryAll<TaskRow>(
                tx,
                `SELECT * FROM tasks WHERE "spaceId"=$1 AND number IN (${placeholders})`,
                [spaceId, ...chunk]
            );
            for (const row of rows) byNumber.set(row.number, row);
        }
    }
    const resolved: TaskRow[] = [];
    const seen = new Set<string>();
    for (const ref of refs) {
        const num = keyNumbers.get(ref);
        const row = byId.get(ref) ?? (num !== undefined ? byNumber.get(num) : undefined);
        // A task of another Space reads as missing: its existence is not disclosed.
        if (!row) throw new BackendError('not_found', `Task ${ref} not found`);
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        resolved.push(row);
    }
    return resolved;
}

export async function taskArchivedAt(tx: BackendTransaction, taskId: string): Promise<number | null> {
    return (
        (
            await queryOne<{ archivedAt: number }>(tx, 'SELECT "archivedAt" FROM task_archive WHERE "taskId"=$1', [
                taskId,
            ])
        )?.archivedAt ?? null
    );
}

export async function hasLiveClaim(tx: BackendTransaction, taskId: string): Promise<boolean> {
    return !!(await queryOne(tx, "SELECT 1 FROM task_claims WHERE \"taskId\"=$1 AND state IN ('pending','accepted')", [
        taskId,
    ]));
}

export async function taskChildren(tx: BackendTransaction, taskId: string): Promise<TaskRow[]> {
    return await queryAll<TaskRow>(tx, 'SELECT * FROM tasks WHERE "parentId"=$1 ORDER BY number', [taskId]);
}

export function formatClaim(backendId: string, row: ClaimRow, spaceId: string): BackendTaskClaim {
    return {
        id: row.id,
        taskId: row.taskId,
        backendId,
        spaceId,
        machineId: row.machineId,
        chatId: row.chatId,
        ...(row.runId && { runId: row.runId }),
        state: row.state,
        ...(row.reason && { reason: row.reason }),
        actor: JSON.parse(row.actor),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    };
}
