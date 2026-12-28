import { BACKEND_MACHINE_OPS } from '@clowdy/protocol';

import { databaseNumber, queryOne } from '../database';
import { BackendError } from '../errors';
import { canUseMachine, findActiveMachine, isOp, printable, requireClientUserId, requireUsableMachine } from './access';

import type {
    BackendMachineCapabilities,
    BackendMachineOp,
    BackendMachineRequest,
    BackendPrincipal,
    BackendRequestEnvelope,
    BackendWorkerMessage,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { MachinePolicyContext, MachineRow } from './access';

const REQUEST_TTL = 5 * 60000;
const MAX_PAYLOAD = 64 * 1024;
const MAX_RESULT = 256 * 1024;
/** Requests of one machine that may wait at once, and finished ones that are kept. */
const MAX_OPEN_REQUESTS = 100;
const MAX_FINISHED_REQUESTS = 100;
const FINISHED = "state IN ('completed','failed','expired')";

/** Reasons a request never reached its machine; a chat command after one of them is not delivered either (except a withdrawal). */
export const REVOKED = 'Access to the machine was revoked';
export const WITHDRAWN = 'Withdrawn by its sender';
export const MACHINE_REQUEST_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

interface RequestRow {
    id: string;
    machineId: string;
    requesterUserId: string;
    op: BackendMachineOp;
    payload: string;
    spaceId: string | null;
    chatId: string | null;
    runId: string | null;
    state: BackendMachineRequest['state'];
    result: string | null;
    error: string | null;
    createdAt: number;
    updatedAt: number;
    expiresAt: number;
}

interface OutgoingRequestRow {
    seq: number | bigint;
    requesterUserId: string;
    op: BackendMachineOp;
    payload: string;
    spaceId: string | null;
    chatId: string | null;
    runId: string | null;
    expiresAt: number | bigint;
}

// seq is intentionally omitted from REQUEST_COLUMNS; it can exceed Number.MAX_SAFE_INTEGER and must never pass through queryOne/queryAll.
const REQUEST_COLUMNS =
    'id, "machineId", "requesterUserId", op, payload, "spaceId", "chatId", "runId", state, result, error, "createdAt", "updatedAt", "expiresAt"';

function optionalId(value: unknown, what: string): string | null {
    return value === undefined || value === null ? null : printable(value, what);
}

function wireSequence(value: string): bigint {
    if (!/^[1-9][0-9]*$/.test(value)) throw new BackendError('invalid');
    const seq = BigInt(value);
    if (seq > 9223372036854775807n) throw new BackendError('invalid');
    return seq;
}

function formatMachineRequest(row: RequestRow): BackendMachineRequest {
    return {
        id: row.id,
        machineId: row.machineId,
        requesterUserId: row.requesterUserId,
        op: row.op,
        payload: JSON.parse(row.payload),
        spaceId: row.spaceId,
        chatId: row.chatId,
        runId: row.runId,
        state: row.state,
        ...(row.result !== null && { result: JSON.parse(row.result) }),
        ...(row.error !== null && { error: row.error }),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        expiresAt: row.expiresAt,
    };
}

/** Whether the requester may still send this request: checked on create and again before every delivery. */
async function checkRequestAllowed(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    machine: MachineRow,
    userId: string,
    op: BackendMachineOp,
    spaceId: string | null
): Promise<string | null> {
    if (!(await canUseMachine(tx, ctx.store, machine, userId))) return 'not_found';
    if (BACKEND_MACHINE_OPS[op].access === 'owner' && machine.ownerUserId !== userId) return 'forbidden';
    if (spaceId && !(await ctx.store.access.canUseSpace(tx, spaceId, userId))) return 'not_found';
    return null;
}

export async function expireMachineRequests(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    machineId: string
): Promise<void> {
    await ctx.cleanup(tx);
    // Only a request never put on a connection expires: one that was delivered may already run on the worker.
    await tx.execute(
        'UPDATE machine_requests SET state=\'expired\', "updatedAt"=$1 WHERE "machineId"=$2 AND state=\'pending\' AND "expiresAt"<$3',
        [Date.now(), machineId, Date.now()]
    );
}

export async function createMachineRequest(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    actor: BackendPrincipal,
    machineId: string,
    body: Record<string, unknown>
): Promise<BackendMachineRequest> {
    await ctx.cleanup(tx);
    const { machine, userId } = await requireUsableMachine(tx, ctx.store, actor, machineId);
    const id = printable(body.requestId, 'requestId', 300);
    if (!isOp(body.op)) throw new BackendError('invalid', 'Unknown operation');
    const op = body.op;
    const spaceId = optionalId(body.spaceId, 'spaceId');
    const chatId = optionalId(body.chatId, 'chatId');
    const runId = optionalId(body.runId, 'runId');
    const payload = JSON.stringify(body.payload ?? null);
    if (payload.length > MAX_PAYLOAD) throw new BackendError('invalid', 'The payload is too large');
    const ttl = body.ttlMs === undefined ? REQUEST_TTL : body.ttlMs;
    if (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl < 1000 || ttl > 3600000)
        throw new BackendError('invalid', 'ttlMs must be from 1000 to 3600000');
    const denied = await checkRequestAllowed(tx, ctx, machine, userId, op, spaceId);
    if (denied === 'not_found') throw new BackendError('not_found');
    if (denied) throw new BackendError('forbidden', 'The machine does not accept this request from you');
    const existing = await queryOne<RequestRow>(
        tx,
        `SELECT ${REQUEST_COLUMNS} FROM machine_requests WHERE "machineId"=$1 AND "requesterUserId"=$2 AND id=$3`,
        [machineId, userId, id]
    );
    if (existing) {
        // A retry of the same request returns it; the same key for different content is a mistake.
        if (
            existing.op !== op ||
            existing.payload !== payload ||
            existing.spaceId !== spaceId ||
            existing.chatId !== chatId ||
            existing.runId !== runId
        )
            throw new BackendError('conflict', 'The request ID was used for another request');
        return formatMachineRequest(existing);
    }
    const capabilities = machine.capabilities ? (JSON.parse(machine.capabilities) as BackendMachineCapabilities) : null;
    if (!capabilities?.ops.includes(op)) throw new BackendError('invalid', `The machine does not support ${op}`);
    await expireMachineRequests(tx, ctx, machineId);
    const open = await queryOne<{ n: number }>(
        tx,
        `SELECT count(*) AS n FROM machine_requests WHERE "machineId"=$1 AND NOT ${FINISHED}`,
        [machineId]
    );
    if (open!.n >= MAX_OPEN_REQUESTS) throw new BackendError('conflict', 'The machine has too many waiting requests');
    await tx.execute(
        `DELETE FROM machine_requests WHERE "machineId"=$1 AND ${FINISHED} AND seq NOT IN (
            SELECT seq FROM machine_requests WHERE "machineId"=$1 AND ${FINISHED} ORDER BY "updatedAt" DESC, seq DESC LIMIT ${MAX_FINISHED_REQUESTS}
        )`,
        [machineId]
    );
    const now = Date.now();
    await tx.execute(
        'INSERT INTO machine_requests (id, "machineId", "requesterUserId", op, payload, "spaceId", "chatId", "runId", state, "createdAt", "updatedAt", "expiresAt")\n                    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,\'pending\',$9,$10,$11)',
        [id, machineId, userId, op, payload, spaceId, chatId, runId, now, now, now + ttl]
    );
    return formatMachineRequest(
        (await queryOne<RequestRow>(
            tx,
            `SELECT ${REQUEST_COLUMNS} FROM machine_requests WHERE "machineId"=$1 AND "requesterUserId"=$2 AND id=$3`,
            [machineId, userId, id]
        )) as RequestRow
    );
}

export async function getMachineRequest(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    actor: BackendPrincipal,
    machineId: string,
    requestId: string
): Promise<BackendMachineRequest> {
    const userId = requireClientUserId(ctx.store, actor);
    await expireMachineRequests(tx, ctx, machineId);
    const row = await queryOne<RequestRow>(
        tx,
        `SELECT ${REQUEST_COLUMNS} FROM machine_requests WHERE "machineId"=$1 AND "requesterUserId"=$2 AND id=$3`,
        [machineId, userId, requestId]
    );
    const machine = await findActiveMachine(tx, machineId);
    if (!row || !machine || (await checkRequestAllowed(tx, ctx, machine, userId, row.op, row.spaceId)))
        throw new BackendError('not_found', 'Request not found');
    return formatMachineRequest(row);
}

/**
 * Requests to put on the worker's connection, oldest first: those never acknowledged, including ones delivered before a
 * disconnect. A request whose requester lost access fails here instead.
 */
export async function listOutgoingMachineRequests(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    machineId: string
): Promise<BackendRequestEnvelope[]> {
    const machine = await findActiveMachine(tx, machineId);
    if (!machine) return [];
    await expireMachineRequests(tx, ctx, machineId);
    // Keep `seq` as exact int64 bigint (wire IDs accept up to INT64_MAX); convert `expiresAt` explicitly.
    const rows = await tx.all<OutgoingRequestRow>(
        'SELECT seq, "requesterUserId", op, payload, "spaceId", "chatId", "runId", "expiresAt" FROM machine_requests WHERE "machineId"=$1 AND state IN (\'pending\',\'delivered\') ORDER BY seq',
        [machineId]
    );
    const envelopes: BackendRequestEnvelope[] = [];
    for (const row of rows) {
        const error = (await checkRequestAllowed(tx, ctx, machine, row.requesterUserId, row.op, row.spaceId))
            ? REVOKED
            : null;
        if (error) {
            await tx.execute('UPDATE machine_requests SET state=\'failed\', error=$1, "updatedAt"=$2 WHERE seq=$3', [
                error,
                Date.now(),
                row.seq,
            ]);
            continue;
        }
        envelopes.push({
            type: 'request',
            id: String(row.seq),
            op: row.op,
            payload: JSON.parse(row.payload),
            actor: { userId: row.requesterUserId, owner: row.requesterUserId === machine.ownerUserId },
            scope: {
                backendId: ctx.store.backendId,
                machineId,
                ...(row.spaceId && { spaceId: row.spaceId }),
                ...(row.chatId && { chatId: row.chatId }),
                ...(row.runId && { runId: row.runId }),
            },
            expiresAt: databaseNumber(row.expiresAt),
        });
    }
    return envelopes;
}

/** The requester takes back a request that was never put on a connection. */
export async function withdrawMachineRequest(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    actor: BackendPrincipal,
    machineId: string,
    requestId: string
): Promise<void> {
    const userId = requireClientUserId(ctx.store, actor);
    const changes = await tx.execute(
        'UPDATE machine_requests SET state=\'failed\', error=$1, "updatedAt"=$2 WHERE "machineId"=$3 AND "requesterUserId"=$4 AND id=$5 AND state=\'pending\'',
        [WITHDRAWN, Date.now(), machineId, userId, requestId]
    );
    if (!changes)
        throw new BackendError('conflict', 'Only a command that has not reached the machine can be withdrawn');
}

export async function markMachineRequestDelivered(
    tx: BackendTransaction,
    machineId: string,
    wireId: string
): Promise<void> {
    await tx.execute(
        'UPDATE machine_requests SET state=\'delivered\', "updatedAt"=$1 WHERE seq=$2 AND "machineId"=$3 AND state=\'pending\'',
        [Date.now(), wireSequence(wireId), machineId]
    );
}

/** A worker acknowledgment; repeated ones change nothing, and a settled request never goes back. */
export async function acknowledgeMachineRequest(
    tx: BackendTransaction,
    machineId: string,
    wireId: string,
    state: 'accepted' | 'rejected',
    reason?: string
): Promise<void> {
    const accepted = state === 'accepted';
    await tx.execute(
        'UPDATE machine_requests SET state=$1, error=$2, "updatedAt"=$3 WHERE seq=$4 AND "machineId"=$5 AND state IN (\'pending\',\'delivered\')',
        [
            accepted ? 'accepted' : 'failed',
            accepted ? null : typeof reason === 'string' ? reason.slice(0, 500) : 'The machine refused the request',
            Date.now(),
            wireSequence(wireId),
            machineId,
        ]
    );
}

/** A worker result; it settles a request once, later copies are acknowledged and dropped. */
export async function recordMachineRequestResult(
    tx: BackendTransaction,
    machineId: string,
    message: Extract<
        BackendWorkerMessage,
        {
            type: 'result';
        }
    >
): Promise<void> {
    let result: string | null = null;
    let error: string | null = null;
    if (message.ok) {
        result = JSON.stringify(message.result ?? null);
        if (result.length > MAX_RESULT) {
            result = null;
            error = 'The result is too large';
        }
    } else error = typeof message.error === 'string' ? message.error.slice(0, 2000) : 'The request failed';
    await tx.execute(
        "UPDATE machine_requests SET state=$1, result=$2, error=$3, \"updatedAt\"=$4 WHERE seq=$5 AND \"machineId\"=$6\n            AND state IN ('pending','delivered','accepted')",
        [error === null ? 'completed' : 'failed', result, error, Date.now(), wireSequence(message.id), machineId]
    );
}
