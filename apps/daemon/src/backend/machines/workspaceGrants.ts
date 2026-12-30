import { clientTrustApproved } from '../clientTrust';
import { BackendError } from '../errors';
import { canUseMachine, findActiveMachine, requireClientUserId, usableMachineTeamIds } from './access';

import type { BackendMachineWorkspaceAccess, BackendPrincipal } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { MachinePolicyContext, MachineRow } from './access';

/**
 * A caller's authority and organization boundaries over one machine's workspace, as `authorizeWorkspace` decided it. A workspace
 * transport asks again on every open and while a session lasts; nothing here says the machine offers a workspace connection.
 */
export interface BackendWorkspaceAuthorization {
    machineId: string;
    ownerUserId: string;
    userId: string;
    access: Exclude<BackendMachineWorkspaceAccess, 'none'>;
    usableTeamIds: 'all' | string[];
}

/** Workspace authority for an active owner or authorized organization member on an approved client. */
export async function resolveWorkspaceAccess(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    machine: MachineRow,
    userId: string,
    credentialId?: string | null
): Promise<BackendMachineWorkspaceAccess> {
    if (!(await canUseMachine(tx, ctx.store, machine, userId))) return 'none';
    // Undefined context is reserved for internal worker authorization, never remote callers.
    if (
        credentialId !== undefined &&
        (!machine.controllerRequired || !(await clientTrustApproved(tx, userId, credentialId)))
    )
        return 'none';
    return machine.ownerUserId === userId ? 'owner' : 'member';
}

/**
 * The backend's one decision on workspace access to a machine, for the workspace transport to call on every open and
 * recheck. An active owner or authorized member with an approved client qualifies; any other machine is `not_found`.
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
                : 'Remote access is disabled on this machine'
        );
    return {
        machineId: machine.id,
        ownerUserId: machine.ownerUserId,
        userId,
        access,
        usableTeamIds: await usableMachineTeamIds(tx, ctx.store, machine, userId),
    };
}
