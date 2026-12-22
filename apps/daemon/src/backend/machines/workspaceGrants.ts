import { BACKEND_WORKSPACE_CONFIRMATION } from '@clowdy/protocol';

import { clientTrustApproved } from '../clientTrust';
import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { canUseMachine, findActiveMachine, printable, requireClientUserId, requireOwnerMachine } from './access';

import type { BackendMachineWorkspaceAccess, BackendMachineWorkspaceGrant, BackendPrincipal } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { WorkspaceRevocationReason } from '../store/revocation';
import type { MachinePolicyContext, MachineRow } from './access';

interface WorkspaceGrantRow {
    machineId: string;
    userId: string;
    teamId: string;
    grantedByUserId: string;
    grantedAt: number;
    confirmation: string;
}

/**
 * A member credential's full authority over one machine's workspace, as `authorizeWorkspace` decided it just now. A workspace
 * transport asks again on every open and while a session lasts; nothing here says the machine offers a workspace connection.
 */
export interface BackendWorkspaceAuthorization {
    machineId: string;
    ownerUserId: string;
    userId: string;
    access: Exclude<BackendMachineWorkspaceAccess, 'none'>;
}

/**
 * Full workspace authority, never derived from the scoped share alone: the owner of their own machine, or a member with the
 * owner's explicit grant made for the Organization the machine is shared with now, while the owner and the member are both
 * active members of it and the member is allowed on the machine. Everyone else, administrators included, has none.
 */
export async function resolveWorkspaceAccess(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    machine: MachineRow,
    userId: string,
    credentialId?: string | null
): Promise<BackendMachineWorkspaceAccess> {
    if (!(await canUseMachine(tx, ctx.store, machine, userId))) return 'none';
    if (ctx.local && machine.ownerUserId === userId) return 'owner';
    // Undefined context is reserved for internal worker authorization, never remote callers.
    if (
        credentialId !== undefined &&
        (!machine.controllerRequired || !(await clientTrustApproved(tx, userId, credentialId)))
    )
        return 'none';
    if (machine.ownerUserId === userId) {
        return credentialId === undefined || machine.controllerRequired ? 'owner' : 'none';
    }
    const grant = await queryOne<{ teamId: string }>(
        tx,
        'SELECT "teamId" FROM machine_workspace_grants WHERE "machineId"=$1 AND "userId"=$2',
        [machine.id, userId]
    );
    if (!grant || !machine.teamId || grant.teamId !== machine.teamId) return 'none';
    return (await ctx.store.isMember(tx, machine.teamId, machine.ownerUserId)) ? 'granted' : 'none';
}

/**
 * The backend's one decision on full workspace access to a machine, for the workspace transport to call on every open and
 * recheck. Only a member credential qualifies; a machine the member may not use is `not_found` as everywhere else, and one
 * they may use without full trust is `forbidden`. It does not look at whether the machine is online or what it advertises.
 */
export async function authorizeWorkspaceAccess(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    actor: BackendPrincipal,
    machineId: string,
    credentialId?: string | null
): Promise<BackendWorkspaceAuthorization> {
    const userId = requireClientUserId(ctx.store, actor);
    const machine = await findActiveMachine(tx, machineId);
    if (!machine || !(await canUseMachine(tx, ctx.store, machine, userId)))
        throw new BackendError('not_found', 'Machine not found');
    const access = await resolveWorkspaceAccess(tx, ctx, machine, userId, credentialId);
    if (access === 'none')
        throw new BackendError(
            'forbidden',
            machine.controllerRequired
                ? 'Approve this device with a pairing code to control this machine'
                : 'You have no workspace access to this machine'
        );
    return { machineId: machine.id, ownerUserId: machine.ownerUserId, userId, access };
}

export async function listWorkspaceGrants(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    machine: MachineRow
): Promise<BackendMachineWorkspaceGrant[]> {
    const rows = await queryAll<WorkspaceGrantRow>(
        tx,
        'SELECT * FROM machine_workspace_grants WHERE "machineId"=$1 ORDER BY "userId"',
        [machine.id]
    );
    const grants: BackendMachineWorkspaceGrant[] = [];
    for (const { machineId: _, ...grant } of rows) {
        if ((await resolveWorkspaceAccess(tx, ctx, machine, grant.userId)) === 'granted') grants.push(grant);
    }
    return grants;
}

/** Deletes the machine's grants that no longer hold (after a share or restriction changed), with an audit row each. */
export async function pruneWorkspaceGrants(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    actor: BackendPrincipal,
    machineId: string,
    reason: WorkspaceRevocationReason
): Promise<void> {
    const machine = await findActiveMachine(tx, machineId);
    const users = (
        await queryAll<{ userId: string }>(tx, 'SELECT "userId" FROM machine_workspace_grants WHERE "machineId"=$1', [
            machineId,
        ])
    ).map(row => row.userId);
    for (const userId of users)
        if (!machine || (await resolveWorkspaceAccess(tx, ctx, machine, userId)) !== 'granted')
            await ctx.store.revokeWorkspaceGrants(tx, actor, reason, 'g."machineId"=$1 AND g."userId"=$2', [
                machineId,
                userId,
            ]);
}

/**
 * Owner only: trust a member with the machine's full workspace after confirming `BACKEND_WORKSPACE_CONFIRMATION`. The machine
 * must be shared with an Organization and the member allowed on it. Granting again returns the grant that holds.
 */
export async function grantWorkspaceAccess(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    actor: BackendPrincipal,
    machineId: string,
    memberId: unknown,
    body: Record<string, unknown>
): Promise<BackendMachineWorkspaceGrant> {
    const machine = await requireOwnerMachine(tx, ctx.store, actor, machineId);
    if (body.confirmation !== BACKEND_WORKSPACE_CONFIRMATION)
        throw new BackendError('invalid', 'Confirm that the member may use the machine as its OS account');
    const userId = printable(memberId, 'userId');
    if (userId === machine.ownerUserId)
        throw new BackendError('invalid', 'The owner already has full access to the machine');
    if (!machine.teamId) throw new BackendError('conflict', 'Share the machine with an Organization first');
    if (!(await canUseMachine(tx, ctx.store, machine, userId)))
        throw new BackendError('invalid', 'The member must be an active member allowed on the machine');
    const existing = await queryOne<WorkspaceGrantRow>(
        tx,
        'SELECT * FROM machine_workspace_grants WHERE "machineId"=$1 AND "userId"=$2',
        [machineId, userId]
    );
    if (existing && (await resolveWorkspaceAccess(tx, ctx, machine, userId)) === 'granted') {
        const { machineId: _, ...grant } = existing;
        return grant;
    }
    if (existing)
        await ctx.store.revokeWorkspaceGrants(tx, actor, 'access-removed', 'g."machineId"=$1 AND g."userId"=$2', [
            machineId,
            userId,
        ]);
    const grant: BackendMachineWorkspaceGrant = {
        userId,
        teamId: machine.teamId,
        grantedByUserId: machine.ownerUserId,
        grantedAt: Date.now(),
        confirmation: BACKEND_WORKSPACE_CONFIRMATION,
    };
    await tx.execute('INSERT INTO machine_workspace_grants VALUES ($1,$2,$3,$4,$5,$6)', [
        machineId,
        grant.userId,
        grant.teamId,
        grant.grantedByUserId,
        grant.grantedAt,
        grant.confirmation,
    ]);
    await ctx.store.audit(tx, actor, 'machine.workspace-granted', grant.teamId, userId, {
        machineId,
        confirmation: grant.confirmation,
    });
    return grant;
}

/** Owner only: withdraw a member's full workspace grant; one that does not exist changes nothing. */
export async function revokeWorkspaceAccess(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    actor: BackendPrincipal,
    machineId: string,
    memberId: unknown
): Promise<void> {
    const userId = printable(memberId, 'userId');
    await requireOwnerMachine(tx, ctx.store, actor, machineId);
    await ctx.store.revokeWorkspaceGrants(tx, actor, 'owner', 'g."machineId"=$1 AND g."userId"=$2', [
        machineId,
        userId,
    ]);
}
