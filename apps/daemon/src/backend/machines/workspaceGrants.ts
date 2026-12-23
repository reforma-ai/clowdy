import { clientTrustApproved } from '../clientTrust';
import { BackendError } from '../errors';
import { canUseMachine, findActiveMachine, requireClientUserId } from './access';

import type { BackendMachineWorkspaceAccess, BackendPrincipal } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { MachinePolicyContext, MachineRow } from './access';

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

/** Full workspace authority: the active owner of their own machine on an approved client (or local backend). */
export async function resolveWorkspaceAccess(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    machine: MachineRow,
    userId: string,
    credentialId?: string | null
): Promise<BackendMachineWorkspaceAccess> {
    if (!(await canUseMachine(tx, ctx.store, machine, userId))) return 'none';
    if (ctx.local) return 'owner';
    // Undefined context is reserved for internal worker authorization, never remote callers.
    if (
        credentialId !== undefined &&
        (!machine.controllerRequired || !(await clientTrustApproved(tx, userId, credentialId)))
    )
        return 'none';
    return credentialId === undefined || machine.controllerRequired ? 'owner' : 'none';
}

/**
 * The backend's one decision on full workspace access to a machine, for the workspace transport to call on every open and
 * recheck. Only an active owner with an approved client qualifies; any other machine is `not_found`.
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
