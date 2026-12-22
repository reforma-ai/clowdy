import { BACKEND_MACHINE_OPS } from '@clowdy/protocol';

import { queryOne } from '../database';
import { BackendError } from '../errors';

import type { BackendMachineOp, BackendMachinePlatform, BackendPrincipal } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendStore } from '../store';

export interface MachineRow {
    id: string;
    machineKey: string;
    name: string;
    ownerUserId: string;
    platform: BackendMachinePlatform;
    arch: string;
    teamId: string | null;
    restricted: number;
    capabilities: string | null;
    lastSeenAt: number | null;
    revokedAt: number | null;
    controllerRequired: number;
}

export interface MachinePolicyContext {
    readonly store: BackendStore;
    readonly local: boolean;
    cleanup(tx: BackendTransaction): Promise<void>;
}

/** Short printable text: an ID that is stored and sent back. */
export function printable(value: unknown, what: string, max = 200): string {
    if (typeof value !== 'string' || !value || value.length > max || !/^[\x21-\x7e]+$/.test(value))
        throw new BackendError('invalid', `${what} is not valid`);
    return value;
}

export const isOp = (op: unknown): op is BackendMachineOp =>
    typeof op === 'string' && Object.hasOwn(BACKEND_MACHINE_OPS, op);

export async function findActiveMachine(tx: BackendTransaction, machineId: string): Promise<MachineRow | null> {
    return await queryOne<MachineRow>(tx, 'SELECT * FROM machines WHERE id=$1 AND "revokedAt" IS NULL', [machineId]);
}

/** Scoped machine visibility: the owner or eligible Organization members, independently of remote client trust. */
export async function canUseMachine(
    tx: BackendTransaction,
    store: BackendStore,
    machine: MachineRow,
    userId: string
): Promise<boolean> {
    // A machine acts for its owner: a disabled owner's machine serves nobody until the account is enabled again.
    if (!(await store.isActiveUser(tx, machine.ownerUserId))) return false;
    if (machine.ownerUserId === userId) return true;
    if (!machine.teamId || !(await store.isMember(tx, machine.teamId, userId))) return false;
    return (
        !machine.restricted ||
        !!(await queryOne(tx, 'SELECT 1 FROM machine_users WHERE "machineId"=$1 AND "userId"=$2', [machine.id, userId]))
    );
}

export function requireClientUserId(store: BackendStore, actor: BackendPrincipal): string {
    if (actor.backendId !== store.backendId || actor.kind !== 'client') throw new BackendError('forbidden');
    return actor.userId;
}

/** A machine the client may use; any other answers `not_found`, so its existence is not disclosed. */
export async function requireUsableMachine(
    tx: BackendTransaction,
    store: BackendStore,
    actor: BackendPrincipal,
    machineId: string
): Promise<{
    machine: MachineRow;
    userId: string;
}> {
    const userId = requireClientUserId(store, actor);
    const machine = await findActiveMachine(tx, machineId);
    if (!machine || !(await canUseMachine(tx, store, machine, userId)))
        throw new BackendError('not_found', 'Machine not found');
    return { machine, userId };
}

export async function requireOwnedMachine(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    actor: BackendPrincipal,
    machineId: string
): Promise<MachineRow> {
    if (actor.backendId === ctx.store.backendId && actor.kind === 'admin') {
        const machine = await findActiveMachine(tx, machineId);
        if (!machine) throw new BackendError('not_found', 'Machine not found');
        return machine;
    }
    await ctx.cleanup(tx);
    const { machine, userId } = await requireUsableMachine(tx, ctx.store, actor, machineId);
    if (machine.ownerUserId !== userId) throw new BackendError('forbidden', 'Only the owner manages the machine');
    return machine;
}

/** The owner's member credential only: the server administrator manages machines, but never confers workspace trust. */
export async function requireOwnerMachine(
    tx: BackendTransaction,
    store: BackendStore,
    actor: BackendPrincipal,
    machineId: string
): Promise<MachineRow> {
    const { machine, userId } = await requireUsableMachine(tx, store, actor, machineId);
    if (machine.ownerUserId !== userId) throw new BackendError('forbidden', 'Only the owner manages workspace access');
    return machine;
}

export async function dropMachineCredentials(tx: BackendTransaction, machineId: string): Promise<void> {
    await tx.execute(
        tx.dialect === 'postgres'
            ? `DELETE FROM credentials WHERE principal::jsonb->>'kind'='worker' AND principal::jsonb->>'machineId'=$1`
            : "DELETE FROM credentials WHERE json_extract(principal,'$.kind')='worker' AND json_extract(principal,'$.machineId')=$1",
        [machineId]
    );
}
