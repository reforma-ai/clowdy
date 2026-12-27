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
import { resolveWorkspaceAccess } from './workspaceGrants';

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
        capabilities: machine.capabilities ? JSON.parse(machine.capabilities) : null,
        online,
        lastSeenAt: machine.lastSeenAt,
        controllerRequired: !!machine.controllerRequired,
    };
    if (userId === null || userId === machine.ownerUserId) {
        view.workspace = {
            access: userId === null ? 'none' : await resolveWorkspaceAccess(tx, ctx, machine, userId, credentialId),
        };
        view.controllers = await listMachineControllers(tx, machine.id);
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
    const rows = await queryAll<MachineRow>(
        tx,
        'SELECT * FROM machines WHERE "revokedAt" IS NULL ORDER BY "createdAt", id',
        []
    );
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
    await requireOwnedMachine(tx, ctx, actor, machineId);
    if (body.name !== undefined)
        await tx.execute('UPDATE machines SET name=$1 WHERE id=$2', [nameOf(body.name as string), machineId]);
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
    await tx.execute('DELETE FROM controller_pairings WHERE "machineId"=$1', [machineId]);
    await tx.execute('UPDATE machine_controllers SET "revokedAt"=$1 WHERE "machineId"=$2 AND "revokedAt" IS NULL', [
        now,
        machineId,
    ]);
    await tx.execute(
        'UPDATE machines SET "revokedAt"=$1, "teamId"=NULL, restricted=0, "controllerRequired"=0 WHERE id=$2',
        [now, machineId]
    );
    const spaces = await queryAll<{ spaceId: string }>(
        tx,
        `SELECT DISTINCT t."spaceId" FROM task_claims tc
            JOIN tasks t ON t.id=tc."taskId"
            WHERE tc."machineId"=$1 AND tc.state IN ('pending','accepted')`,
        [machineId]
    );
    for (const { spaceId } of spaces) await releaseSpaceClaims(tx, machineId, spaceId, now);
    await tx.execute(
        `UPDATE machine_requests SET state='failed', error='${MACHINE_REMOVED}', "updatedAt"=$1
            WHERE "machineId"=$2 AND state IN ('pending','delivered','accepted')`,
        [now, machineId]
    );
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
