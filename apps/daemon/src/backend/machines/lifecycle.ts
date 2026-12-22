import { BACKEND_MACHINE_PLATFORMS, sanitizeLinuxDistro } from '@clowdy/protocol';

import { queryAll } from '../database';
import { BackendError } from '../errors';
import { nameOf } from '../names';
import {
    canUseMachine,
    dropMachineCredentials,
    findActiveMachine,
    isOp,
    printable,
    requireClientUserId,
    requireOwnedMachine,
    requireUsableMachine,
} from './access';
import { listWorkspaceGrants, pruneWorkspaceGrants, resolveWorkspaceAccess } from './workspaceGrants';

import type {
    BackendMachineCapabilities,
    BackendMachineController,
    BackendMachineView,
    BackendPrincipal,
    BackendWorkerMessage,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { MachinePolicyContext, MachineRow } from './access';

export const MACHINE_REMOVED = 'The machine was removed';

async function listMachineControllers(tx: BackendTransaction, machineId: string): Promise<BackendMachineController[]> {
    return await queryAll<BackendMachineController>(
        tx,
        'SELECT mc.id, mc."userId", u.name AS "userName", mc.name, mc.platform, mc."createdAt", mc."lastSeenAt"\n                FROM machine_controllers mc\n                JOIN users u ON u.id=mc."userId"\n                JOIN credential_lifecycle cl ON cl.id=mc."credentialId"\n                WHERE mc."machineId"=$1 AND mc."revokedAt" IS NULL AND u."disabledAt" IS NULL\n                AND (cl."expiresAt" IS NULL OR cl."expiresAt" > $2)\n                ORDER BY mc."createdAt" DESC',
        [machineId, Date.now()]
    );
}

export async function buildMachineView(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    machine: MachineRow,
    userId: string | null,
    online: boolean,
    credentialId?: string | null
): Promise<BackendMachineView> {
    const view: BackendMachineView = {
        id: machine.id,
        name: machine.name,
        ownerUserId: machine.ownerUserId,
        platform: machine.platform,
        arch: machine.arch,
        teamId: machine.teamId,
        restricted: !!machine.restricted,
        capabilities: machine.capabilities ? JSON.parse(machine.capabilities) : null,
        online,
        lastSeenAt: machine.lastSeenAt,
        controllerRequired: !!machine.controllerRequired,
    };
    if (userId === null || userId === machine.ownerUserId) {
        view.allowedUserIds = (
            await queryAll<{ userId: string }>(
                tx,
                'SELECT "userId" FROM machine_users WHERE "machineId"=$1 ORDER BY "userId"',
                [machine.id]
            )
        ).map(row => row.userId);
        view.spaceIds = (
            await queryAll<{ spaceId: string }>(
                tx,
                'SELECT "spaceId" FROM machine_grants WHERE "machineId"=$1 ORDER BY "spaceId"',
                [machine.id]
            )
        ).map(row => row.spaceId);
        view.workspace = {
            access: userId === null ? 'none' : await resolveWorkspaceAccess(tx, ctx, machine, userId, credentialId),
            grants: await listWorkspaceGrants(tx, ctx, machine),
        };
        view.controllers = await listMachineControllers(tx, machine.id);
    } else {
        const access = await resolveWorkspaceAccess(tx, ctx, machine, userId, credentialId);
        view.workspace = { access };
        if (access === 'granted') {
            view.spaceIds = (
                await queryAll<{ spaceId: string }>(
                    tx,
                    'SELECT "spaceId" FROM machine_grants WHERE "machineId"=$1 ORDER BY "spaceId"',
                    [machine.id]
                )
            ).map(row => row.spaceId);
            const allowed: string[] = [];
            for (const spaceId of view.spaceIds)
                if (await ctx.store.access.canUseSpace(tx, spaceId, userId)) allowed.push(spaceId);
            view.spaceIds = allowed;
        }
    }
    return view;
}

export async function listMachines(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    actor: BackendPrincipal,
    online: (machineId: string) => boolean,
    credentialId?: string | null
): Promise<BackendMachineView[]> {
    const rows = await queryAll<MachineRow>(tx, 'SELECT * FROM machines WHERE "revokedAt" IS NULL ORDER BY id', []);
    const views: BackendMachineView[] = [];
    const admin = actor.backendId === ctx.store.backendId && actor.kind === 'admin';
    const userId = admin ? null : requireClientUserId(ctx.store, actor);
    for (const row of rows) {
        if (admin || (await canUseMachine(tx, ctx.store, row, userId!)))
            views.push(await buildMachineView(tx, ctx, row, userId, online(row.id), credentialId));
    }
    return views;
}

export async function getMachine(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    actor: BackendPrincipal,
    machineId: string,
    online: boolean,
    credentialId?: string | null
): Promise<BackendMachineView> {
    if (actor.backendId === ctx.store.backendId && actor.kind === 'admin')
        return await buildMachineView(tx, ctx, await requireOwnedMachine(tx, ctx, actor, machineId), null, online);
    await ctx.cleanup(tx);
    const { machine, userId } = await requireUsableMachine(tx, ctx.store, actor, machineId);
    return await buildMachineView(tx, ctx, machine, userId, online, credentialId);
}

export async function updateMachine(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    actor: BackendPrincipal,
    machineId: string,
    body: Record<string, unknown>,
    online: boolean,
    credentialId?: string | null
): Promise<BackendMachineView> {
    const machine = await requireOwnedMachine(tx, ctx, actor, machineId);
    if (body.name !== undefined)
        await tx.execute('UPDATE machines SET name=$1 WHERE id=$2', [nameOf(body.name as string), machineId]);
    let teamId = machine.teamId;
    if (body.teamId !== undefined) {
        teamId = body.teamId === null ? null : printable(body.teamId, 'teamId');
        if (teamId && !(await ctx.store.isMember(tx, teamId, machine.ownerUserId)))
            throw new BackendError('forbidden', "The machine's owner is not a member of the team");
        if (teamId !== machine.teamId) await tx.execute('DELETE FROM machine_users WHERE "machineId"=$1', [machineId]);
        await tx.execute('UPDATE machines SET "teamId"=$1, restricted=0 WHERE id=$2', [teamId, machineId]);
    }
    if (body.allowedUserIds !== undefined) {
        await tx.execute('DELETE FROM machine_users WHERE "machineId"=$1', [machineId]);
        if (body.allowedUserIds === null) await tx.execute('UPDATE machines SET restricted=0 WHERE id=$1', [machineId]);
        else {
            if (!teamId) throw new BackendError('invalid', 'Only a team machine is restricted to some members');
            if (!Array.isArray(body.allowedUserIds) || body.allowedUserIds.length > 500)
                throw new BackendError('invalid', 'allowedUserIds must be a list');
            for (const userId of body.allowedUserIds) {
                if (typeof userId !== 'string' || !(await ctx.store.isMember(tx, teamId, userId)))
                    throw new BackendError('invalid', 'Every allowed user must be a member of the team');
                await tx.execute('INSERT INTO machine_users VALUES ($1,$2) ON CONFLICT DO NOTHING', [
                    machineId,
                    userId,
                ]);
            }
            await tx.execute('UPDATE machines SET restricted=1 WHERE id=$1', [machineId]);
        }
    }
    if (body.controllerRequired !== undefined) {
        if (typeof body.controllerRequired !== 'boolean') throw new BackendError('invalid');
        await tx.execute('UPDATE machines SET "controllerRequired"=$1 WHERE id=$2', [
            body.controllerRequired ? 1 : 0,
            machineId,
        ]);
        if (!body.controllerRequired) {
            await tx.execute('DELETE FROM controller_pairings WHERE "machineId"=$1', [machineId]);
            await tx.execute(
                'UPDATE machine_controllers SET "revokedAt"=$1 WHERE "machineId"=$2 AND "revokedAt" IS NULL',
                [Date.now(), machineId]
            );
        }
    }
    // A grant is bound to its share: moving or ending the share, or excluding the member, deletes it for good.
    await pruneWorkspaceGrants(tx, ctx, actor, machineId, teamId !== machine.teamId ? 'unshared' : 'access-removed');
    return await buildMachineView(
        tx,
        ctx,
        (await findActiveMachine(tx, machineId)) as MachineRow,
        actor.kind === 'client' ? actor.userId : null,
        online,
        credentialId
    );
}

async function releaseSpaceClaims(
    tx: BackendTransaction,
    machineId: string,
    spaceId: string,
    now: number
): Promise<void> {
    // A machine that lost the Space can no longer settle its claims: they are released instead of blocking the tasks.
    await tx.execute(
        'UPDATE task_claims SET state=\'released\', reason=\'Machine access revoked\', "updatedAt"=$1 WHERE "machineId"=$2\n            AND state IN (\'pending\',\'accepted\') AND "taskId" IN (SELECT id FROM tasks WHERE "spaceId"=$3)',
        [now, machineId, spaceId]
    );
    await tx.execute('UPDATE task_spaces SET revision=revision+1 WHERE "spaceId"=$1', [spaceId]);
}

/** Unpairs: the credential stops working; live claims are released and open requests fail. */
export async function revokeMachine(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    actor: BackendPrincipal,
    machineId: string
): Promise<void> {
    await requireOwnedMachine(tx, ctx, actor, machineId);
    const now = Date.now();
    await dropMachineCredentials(tx, machineId);
    await ctx.store.revokeWorkspaceGrants(tx, actor, 'machine-removed', 'g."machineId"=$1', [machineId]);
    await tx.execute('DELETE FROM controller_pairings WHERE "machineId"=$1', [machineId]);
    await tx.execute('UPDATE machine_controllers SET "revokedAt"=$1 WHERE "machineId"=$2 AND "revokedAt" IS NULL', [
        now,
        machineId,
    ]);
    await tx.execute(
        'UPDATE machines SET "revokedAt"=$1, "teamId"=NULL, restricted=0, "controllerRequired"=0 WHERE id=$2',
        [now, machineId]
    );
    await tx.execute('DELETE FROM machine_users WHERE "machineId"=$1', [machineId]);
    const spaces = await queryAll<{ spaceId: string }>(
        tx,
        'SELECT "spaceId" FROM machine_grants WHERE "machineId"=$1',
        [machineId]
    );
    for (const { spaceId } of spaces) await releaseSpaceClaims(tx, machineId, spaceId, now);
    await tx.execute('DELETE FROM machine_grants WHERE "machineId"=$1', [machineId]);
    await tx.execute(
        `UPDATE machine_requests SET state='failed', error='${MACHINE_REMOVED}', "updatedAt"=$1
            WHERE "machineId"=$2 AND state IN ('pending','delivered','accepted')`,
        [now, machineId]
    );
}

/** Owner (a member of the Space's team) or admin: the Spaces the worker acts in for its owner. */
export async function setMachineSpaceGrant(
    tx: BackendTransaction,
    ctx: MachinePolicyContext,
    actor: BackendPrincipal,
    machineId: string,
    spaceId: unknown,
    granted: unknown
): Promise<void> {
    const machine = await requireOwnedMachine(tx, ctx, actor, machineId);
    if (typeof spaceId !== 'string' || typeof granted !== 'boolean') throw new BackendError('invalid');
    // A Space the owner does not reach is not disclosed, and a grant never reaches past the owner's own access.
    if (!(await ctx.store.access.canUseSpace(tx, spaceId, machine.ownerUserId))) throw new BackendError('not_found');
    if (granted)
        await tx.execute('INSERT INTO machine_grants VALUES ($1,$2) ON CONFLICT DO NOTHING', [machineId, spaceId]);
    else {
        await tx.execute('DELETE FROM machine_grants WHERE "machineId"=$1 AND "spaceId"=$2', [machineId, spaceId]);
        await releaseSpaceClaims(tx, machineId, spaceId, Date.now());
    }
}

/** The worker's `hello`: platform and capabilities as it reports them now. */
export async function recordMachineHello(
    tx: BackendTransaction,
    machineId: string,
    message: Extract<
        BackendWorkerMessage,
        {
            type: 'hello';
        }
    >
): Promise<void> {
    if (!BACKEND_MACHINE_PLATFORMS.includes(message.platform)) throw new BackendError('invalid');
    const caps = message.capabilities ?? ({} as BackendMachineCapabilities);
    const distro = sanitizeLinuxDistro(caps.distro);
    const capabilities: BackendMachineCapabilities = {
        version: printable(caps.version, 'version', 80),
        ops: Array.isArray(caps.ops) ? caps.ops.filter(isOp) : [],
        ...(distro && { distro }),
    };
    await tx.execute('UPDATE machines SET platform=$1, arch=$2, capabilities=$3, "lastSeenAt"=$4 WHERE id=$5', [
        message.platform,
        printable(message.arch, 'arch', 40),
        JSON.stringify(capabilities),
        Date.now(),
        machineId,
    ]);
}

export async function recordMachineSeen(tx: BackendTransaction, machineId: string): Promise<void> {
    await tx.execute('UPDATE machines SET "lastSeenAt"=$1 WHERE id=$2', [Date.now(), machineId]);
}
