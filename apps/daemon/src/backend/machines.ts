import { randomBytes } from 'node:crypto';
import { BACKEND_MACHINE_OPS, BACKEND_MACHINE_PLATFORMS, BACKEND_WORKSPACE_CONFIRMATION } from '@clowdy/protocol';

import { normalizeVerificationCode, verificationCode } from './auth';
import { databaseNumber } from './database';
import { BackendError, digest, nameOf } from './store';

import type {
    BackendControllerPairing,
    BackendCredential,
    BackendId,
    BackendMachine,
    BackendMachineCapabilities,
    BackendMachineController,
    BackendMachineOp,
    BackendMachinePlatform,
    BackendMachineRequest,
    BackendMachineView,
    BackendMachineWorkspaceAccess,
    BackendMachineWorkspaceGrant,
    BackendPairing,
    BackendPrincipal,
    BackendRequestEnvelope,
    BackendWorkerMessage,
} from '@clowdy/protocol';
import type { BackendTransaction, DatabaseBinding } from './database';
import type { BackendStore, WorkspaceRevocationReason } from './store';

const PAIRING_TTL = 10 * 60000;
const REQUEST_TTL = 5 * 60000;
const MAX_PAYLOAD = 64 * 1024;
const MAX_RESULT = 256 * 1024;
interface MachineRow {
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
interface RequestRow {
    seq: number | bigint;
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
/** Short printable text: an ID that is stored and sent back. */
function printable(value: unknown, what: string, max = 200): string {
    if (typeof value !== 'string' || !value || value.length > max || !/^[\x21-\x7e]+$/.test(value))
        throw new BackendError('invalid', `${what} is not valid`);
    return value;
}
function optionalId(value: unknown, what: string): string | null {
    return value === undefined || value === null ? null : printable(value, what);
}
/** Reasons a request never reached its machine; a chat command after one of them is not delivered either (except a withdrawal). */
export const REVOKED = 'Access to the machine was revoked';
export const MACHINE_REMOVED = 'The machine was removed';
export const WITHDRAWN = 'Withdrawn by its sender';
const isOp = (op: unknown): op is BackendMachineOp => typeof op === 'string' && Object.hasOwn(BACKEND_MACHINE_OPS, op);
/**
 * Pairing, sharing and durable requests of the machines of one backend. Who may use a machine is decided here for every
 * request, and again before each delivery, so a revoked membership or share stops requests that were still waiting.
 */
export const MACHINE_REQUEST_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MACHINE_CLEANUP_INTERVAL_MS = 60000;
export class BackendMachines {
    private nextCleanup = 0;
    private async cleanup(tx: BackendTransaction): Promise<void> {
        const now = Date.now();
        if (now < this.nextCleanup) return;
        await tx.execute('DELETE FROM pairings WHERE "expiresAt"<$1', [now]);
        await tx.execute('DELETE FROM controller_pairings WHERE "expiresAt"<$1', [now]);
        await tx.execute(
            "DELETE FROM machine_requests WHERE state IN ('completed','failed','expired') AND \"updatedAt\"<$1",
            [now - MACHINE_REQUEST_RETENTION_MS]
        );
        this.nextCleanup = now + MACHINE_CLEANUP_INTERVAL_MS;
    }
    constructor(private readonly store: BackendStore) {}
    private async row(tx: BackendTransaction, machineId: string): Promise<MachineRow | null> {
        return (await machineOne(tx, 'SELECT * FROM machines WHERE id=$1 AND "revokedAt" IS NULL', [
            machineId,
        ])) as MachineRow | null;
    }
    private async hasActiveController(
        tx: BackendTransaction,
        machineId: string,
        credentialId?: string | null
    ): Promise<boolean> {
        if (!credentialId) return false;
        return !!(await machineOne(
            tx,
            'SELECT 1 FROM machine_controllers mc\n                JOIN credential_lifecycle cl ON cl.id=mc."credentialId"\n                JOIN users u ON u.id=mc."userId"\n                WHERE mc."machineId"=$1 AND mc."credentialId"=$2 AND mc."revokedAt" IS NULL\n                AND u."disabledAt" IS NULL AND (cl."expiresAt" IS NULL OR cl."expiresAt" > $3)',
            [machineId, credentialId, Date.now()]
        ));
    }
    /** The owner always; an approved controller when code approval is enabled; otherwise team members allowed on the machine. */
    private async canUse(
        tx: BackendTransaction,
        machine: MachineRow,
        userId: string,
        credentialId?: string | null
    ): Promise<boolean> {
        // A machine acts for its owner: a disabled owner's machine serves nobody until the account is enabled again.
        if (!(await this.store.isActiveUser(tx, machine.ownerUserId))) return false;
        if (machine.ownerUserId === userId) return true;
        if (machine.controllerRequired && (await this.hasActiveController(tx, machine.id, credentialId))) return true;
        if (!machine.teamId || !(await this.store.isMember(tx, machine.teamId, userId))) return false;
        return (
            !machine.restricted ||
            !!(await machineOne(tx, 'SELECT 1 FROM machine_users WHERE "machineId"=$1 AND "userId"=$2', [
                machine.id,
                userId,
            ]))
        );
    }
    private client(actor: BackendPrincipal): string {
        if (actor.backendId !== this.store.backendId || actor.kind !== 'client') throw new BackendError('forbidden');
        return actor.userId;
    }
    /** A machine the client may use; any other answers `not_found`, so its existence is not disclosed. */
    private async usable(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        credentialId?: string | null
    ): Promise<{
        machine: MachineRow;
        userId: string;
    }> {
        const userId = this.client(actor);
        const machine = await this.row(tx, machineId);
        if (!machine || !(await this.canUse(tx, machine, userId, credentialId)))
            throw new BackendError('not_found', 'Machine not found');
        return { machine, userId };
    }
    private async owned(tx: BackendTransaction, actor: BackendPrincipal, machineId: string): Promise<MachineRow> {
        if (actor.backendId === this.store.backendId && actor.kind === 'admin') {
            const machine = await this.row(tx, machineId);
            if (!machine) throw new BackendError('not_found', 'Machine not found');
            return machine;
        }
        await this.cleanup(tx);
        const { machine, userId } = await this.usable(tx, actor, machineId);
        if (machine.ownerUserId !== userId) throw new BackendError('forbidden', 'Only the owner manages the machine');
        return machine;
    }
    /**
     * Full workspace authority, never derived from the scoped share alone: the owner of their own machine, or a member with the
     * owner's explicit grant made for the Organization the machine is shared with now, while the owner and the member are both
     * active members of it and the member is allowed on the machine. Everyone else, administrators included, has none.
     */
    private async workspaceAccess(
        tx: BackendTransaction,
        machine: MachineRow,
        userId: string,
        credentialId?: string | null
    ): Promise<BackendMachineWorkspaceAccess> {
        if (!(await this.canUse(tx, machine, userId, credentialId))) return 'none';
        if (machine.controllerRequired) {
            if (credentialId === undefined && machine.ownerUserId === userId) return 'owner';
            if (await this.hasActiveController(tx, machine.id, credentialId)) return 'owner';
            if (machine.ownerUserId === userId) return 'none';
        } else if (machine.ownerUserId === userId) {
            return 'owner';
        }
        const grant = (await machineOne(
            tx,
            'SELECT "teamId" FROM machine_workspace_grants WHERE "machineId"=$1 AND "userId"=$2',
            [machine.id, userId]
        )) as {
            teamId: string;
        } | null;
        if (!grant || !machine.teamId || grant.teamId !== machine.teamId) return 'none';
        return (await this.store.isMember(tx, machine.teamId, machine.ownerUserId)) ? 'granted' : 'none';
    }
    /**
     * The backend's one decision on full workspace access to a machine, for the workspace transport to call on every open and
     * recheck. Only a member credential qualifies; a machine the member may not use is `not_found` as everywhere else, and one
     * they may use without full trust is `forbidden`. It does not look at whether the machine is online or what it advertises.
     */
    async authorizeWorkspace(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        credentialId?: string | null
    ): Promise<BackendWorkspaceAuthorization> {
        const userId = this.client(actor);
        const machine = await this.row(tx, machineId);
        if (!machine || !(await this.canUse(tx, machine, userId, credentialId)))
            throw new BackendError('not_found', 'Machine not found');
        const access = await this.workspaceAccess(tx, machine, userId, credentialId);
        if (access === 'none')
            throw new BackendError(
                'forbidden',
                machine.controllerRequired
                    ? 'Approve this device with a pairing code to control this machine'
                    : 'You have no workspace access to this machine'
            );
        if (credentialId && (await this.hasActiveController(tx, machine.id, credentialId))) {
            const now = Date.now();
            await tx.execute(
                'UPDATE machine_controllers SET "lastSeenAt"=$1 WHERE "machineId"=$2 AND "credentialId"=$3 AND "revokedAt" IS NULL AND ("lastSeenAt" IS NULL OR "lastSeenAt"<$4)',
                [now, machine.id, credentialId, now - 60000]
            );
        }
        return { machineId: machine.id, ownerUserId: machine.ownerUserId, userId, access };
    }
    /** The owner's member credential only: the server administrator manages machines, but never confers workspace trust. */
    private async ownedByOwner(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string
    ): Promise<MachineRow> {
        const { machine, userId } = await this.usable(tx, actor, machineId);
        if (machine.ownerUserId !== userId)
            throw new BackendError('forbidden', 'Only the owner manages workspace access');
        return machine;
    }
    private async workspaceGrants(
        tx: BackendTransaction,
        machine: MachineRow
    ): Promise<BackendMachineWorkspaceGrant[]> {
        const rows = (await machineAll(
            tx,
            'SELECT * FROM machine_workspace_grants WHERE "machineId"=$1 ORDER BY "userId"',
            [machine.id]
        )) as WorkspaceGrantRow[];
        const grants: BackendMachineWorkspaceGrant[] = [];
        for (const { machineId: _, ...grant } of rows) {
            if ((await this.workspaceAccess(tx, machine, grant.userId)) === 'granted') grants.push(grant);
        }
        return grants;
    }
    /** Deletes the machine's grants that no longer hold (after a share or restriction changed), with an audit row each. */
    private async pruneWorkspaceGrants(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        reason: WorkspaceRevocationReason
    ): Promise<void> {
        const machine = await this.row(tx, machineId);
        const users = (
            (await machineAll(tx, 'SELECT "userId" FROM machine_workspace_grants WHERE "machineId"=$1', [
                machineId,
            ])) as {
                userId: string;
            }[]
        ).map(row => row.userId);
        for (const userId of users)
            if (!machine || (await this.workspaceAccess(tx, machine, userId)) !== 'granted')
                await this.store.revokeWorkspaceGrants(tx, actor, reason, 'g."machineId"=$1 AND g."userId"=$2', [
                    machineId,
                    userId,
                ]);
    }
    /**
     * Owner only: trust a member with the machine's full workspace after confirming `BACKEND_WORKSPACE_CONFIRMATION`. The machine
     * must be shared with an Organization and the member allowed on it. Granting again returns the grant that holds.
     */
    async grantWorkspace(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        memberId: unknown,
        body: Record<string, unknown>
    ): Promise<BackendMachineWorkspaceGrant> {
        return await (async () => {
            const machine = await this.ownedByOwner(tx, actor, machineId);
            if (body.confirmation !== BACKEND_WORKSPACE_CONFIRMATION)
                throw new BackendError('invalid', 'Confirm that the member may use the machine as its OS account');
            const userId = printable(memberId, 'userId');
            if (userId === machine.ownerUserId)
                throw new BackendError('invalid', 'The owner already has full access to the machine');
            if (!machine.teamId) throw new BackendError('conflict', 'Share the machine with an Organization first');
            if (!(await this.canUse(tx, machine, userId)))
                throw new BackendError('invalid', 'The member must be an active member allowed on the machine');
            const existing = (await machineOne(
                tx,
                'SELECT * FROM machine_workspace_grants WHERE "machineId"=$1 AND "userId"=$2',
                [machineId, userId]
            )) as WorkspaceGrantRow | null;
            if (existing && (await this.workspaceAccess(tx, machine, userId)) === 'granted') {
                const { machineId: _, ...grant } = existing;
                return grant;
            }
            if (existing)
                await this.store.revokeWorkspaceGrants(
                    tx,
                    actor,
                    'access-removed',
                    'g."machineId"=$1 AND g."userId"=$2',
                    [machineId, userId]
                );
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
            await this.store.audit(tx, actor, 'machine.workspace-granted', grant.teamId, userId, {
                machineId,
                confirmation: grant.confirmation,
            });
            return grant;
        })();
    }
    /** Owner only: withdraw a member's full workspace grant; one that does not exist changes nothing. */
    async revokeWorkspace(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        memberId: unknown
    ): Promise<void> {
        const userId = printable(memberId, 'userId');
        await (async () => {
            await this.ownedByOwner(tx, actor, machineId);
            await this.store.revokeWorkspaceGrants(tx, actor, 'owner', 'g."machineId"=$1 AND g."userId"=$2', [
                machineId,
                userId,
            ]);
        })();
    }
    private async controllers(tx: BackendTransaction, machineId: string): Promise<BackendMachineController[]> {
        return (await machineAll(
            tx,
            'SELECT mc.id, mc."userId", u.name AS "userName", mc.name, mc.platform, mc."createdAt", mc."lastSeenAt"\n                FROM machine_controllers mc\n                JOIN users u ON u.id=mc."userId"\n                JOIN credential_lifecycle cl ON cl.id=mc."credentialId"\n                WHERE mc."machineId"=$1 AND mc."revokedAt" IS NULL AND u."disabledAt" IS NULL\n                AND (cl."expiresAt" IS NULL OR cl."expiresAt" > $2)\n                ORDER BY mc."createdAt" DESC',
            [machineId, Date.now()]
        )) as BackendMachineController[];
    }
    private async view(
        tx: BackendTransaction,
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
                (await machineAll(tx, 'SELECT "userId" FROM machine_users WHERE "machineId"=$1 ORDER BY "userId"', [
                    machine.id,
                ])) as {
                    userId: string;
                }[]
            ).map(row => row.userId);
            view.spaceIds = (
                (await machineAll(tx, 'SELECT "spaceId" FROM machine_grants WHERE "machineId"=$1 ORDER BY "spaceId"', [
                    machine.id,
                ])) as {
                    spaceId: string;
                }[]
            ).map(row => row.spaceId);
            view.workspace = {
                access: userId === null ? 'none' : await this.workspaceAccess(tx, machine, userId, credentialId),
                grants: await this.workspaceGrants(tx, machine),
            };
            view.controllers = await this.controllers(tx, machine.id);
        } else {
            const access = await this.workspaceAccess(tx, machine, userId, credentialId);
            view.workspace = { access };
            if (access === 'granted') {
                view.spaceIds = (
                    (await machineAll(
                        tx,
                        'SELECT "spaceId" FROM machine_grants WHERE "machineId"=$1 ORDER BY "spaceId"',
                        [machine.id]
                    )) as {
                        spaceId: string;
                    }[]
                ).map(row => row.spaceId);
                const allowed: string[] = [];
                for (const spaceId of view.spaceIds)
                    if (await this.store.access.canUseSpace(tx, spaceId, userId)) allowed.push(spaceId);
                view.spaceIds = allowed;
            }
        }
        return view;
    }
    async createPairing(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        ownerUserId?: unknown
    ): Promise<BackendPairing> {
        await this.cleanup(tx);
        let owner: string;
        if (actor.backendId === this.store.backendId && actor.kind === 'admin') {
            owner = printable(ownerUserId, 'ownerUserId');
            if (!(await machineOne(tx, 'SELECT 1 FROM users WHERE id=$1', [owner])))
                throw new BackendError('not_found');
            if (!(await this.store.isActiveUser(tx, owner)))
                throw new BackendError('forbidden', 'The account is disabled');
        } else owner = this.client(actor);
        const code = randomBytes(16).toString('base64url');
        const expiresAt = Date.now() + PAIRING_TTL;
        await tx.execute('DELETE FROM pairings WHERE "expiresAt"<$1', [Date.now()]);
        await tx.execute('INSERT INTO pairings VALUES ($1,$2,$3)', [digest(code), owner, expiresAt]);
        return { code, expiresAt };
    }
    /** Redeems a pairing code; the code is spent only when the machine is paired. */
    async pair(
        tx: BackendTransaction,
        body: Record<string, unknown>
    ): Promise<{
        backendId: BackendId;
        machine: BackendMachine;
        credential: BackendCredential;
    }> {
        const code = typeof body.code === 'string' ? body.code : '';
        const machineKey = printable(body.machineKey, 'machineKey');
        const name = nameOf(body.name as string);
        if (!BACKEND_MACHINE_PLATFORMS.includes(body.platform as BackendMachinePlatform))
            throw new BackendError('invalid', 'The platform must be linux, darwin or windows');
        const platform = body.platform as BackendMachinePlatform;
        const arch = printable(body.arch, 'arch', 40);
        return await (async () => {
            const pairing = (await machineOne(
                tx,
                'SELECT "ownerUserId" FROM pairings WHERE hash=$1 AND "expiresAt">=$2',
                [digest(code), Date.now()]
            )) as {
                ownerUserId: string;
            } | null;
            // Same answer for an unknown, spent and expired code.
            if (!pairing) throw new BackendError('unauthorized', 'The pairing code is not valid');
            const owner = pairing.ownerUserId;
            if (!(await this.store.isActiveUser(tx, owner))) throw new BackendError('unauthorized');
            let existing = (await machineOne(tx, 'SELECT * FROM machines WHERE "machineKey"=$1', [
                machineKey,
            ])) as MachineRow | null;
            if (existing?.revokedAt && existing.ownerUserId !== owner) {
                // Preserve the former account's identity and history; the new account gets a fresh record.
                await tx.execute('UPDATE machines SET "machineKey"=$1 WHERE id=$2', [crypto.randomUUID(), existing.id]);
                existing = null;
            }
            let machineId: string;
            if (existing && !existing.revokedAt && existing.ownerUserId !== owner)
                throw new BackendError('conflict', 'The machine is paired with another user, who must remove it first');
            if (existing && !existing.revokedAt) {
                // The owner pairs the same worker again: it keeps its identity, shares and Spaces, with a new credential.
                machineId = existing.id;
                await tx.execute('UPDATE machines SET name=$1, platform=$2, arch=$3 WHERE id=$4', [
                    name,
                    platform,
                    arch,
                    machineId,
                ]);
            } else if (existing) {
                // A removed machine starts over as personal: nothing of its former sharing or Spaces comes back.
                machineId = existing.id;
                await tx.execute(
                    'UPDATE machines SET name=$1, platform=$2, arch=$3, "ownerUserId"=$4, "teamId"=NULL, restricted=0, capabilities=NULL, "revokedAt"=NULL WHERE id=$5',
                    [name, platform, arch, owner, machineId]
                );
            } else {
                machineId = crypto.randomUUID();
                await tx.execute(
                    'INSERT INTO machines (id, "machineKey", name, "ownerUserId", platform, arch, "createdAt") VALUES ($1,$2,$3,$4,$5,$6,$7)',
                    [machineId, machineKey, name, owner, platform, arch, Date.now()]
                );
            }
            await this.dropCredentials(tx, machineId);
            await tx.execute('DELETE FROM pairings WHERE hash=$1', [digest(code)]);
            return {
                backendId: this.store.backendId,
                machine: { id: machineId, name, ownerUserId: owner, platform, arch },
                credential: await this.store.issue(tx, { backendId: this.store.backendId, kind: 'worker', machineId }),
            };
        })();
    }
    private async dropCredentials(tx: BackendTransaction, machineId: string): Promise<void> {
        await tx.execute(
            tx.dialect === 'postgres'
                ? `DELETE FROM credentials WHERE principal::jsonb->>'kind'='worker' AND principal::jsonb->>'machineId'=$1`
                : "DELETE FROM credentials WHERE json_extract(principal,'$.kind')='worker' AND json_extract(principal,'$.machineId')=$1",
            [machineId]
        );
    }
    async list(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        online: (machineId: string) => boolean,
        credentialId?: string | null
    ): Promise<BackendMachineView[]> {
        const rows = (await machineAll(
            tx,
            'SELECT * FROM machines WHERE "revokedAt" IS NULL ORDER BY id',
            []
        )) as MachineRow[];
        const views: BackendMachineView[] = [];
        const admin = actor.backendId === this.store.backendId && actor.kind === 'admin';
        const userId = admin ? null : this.client(actor);
        for (const row of rows) {
            if (admin || (await this.canUse(tx, row, userId!, credentialId)))
                views.push(await this.view(tx, row, userId, online(row.id), credentialId));
        }
        return views;
    }

    async get(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        online: boolean,
        credentialId?: string | null
    ): Promise<BackendMachineView> {
        if (actor.backendId === this.store.backendId && actor.kind === 'admin')
            return await this.view(tx, await this.owned(tx, actor, machineId), null, online);
        await this.cleanup(tx);
        const { machine, userId } = await this.usable(tx, actor, machineId, credentialId);
        return await this.view(tx, machine, userId, online, credentialId);
    }
    async update(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        body: Record<string, unknown>,
        online: boolean,
        credentialId?: string | null
    ): Promise<BackendMachineView> {
        const machine = await this.owned(tx, actor, machineId);
        await (async () => {
            if (body.name !== undefined)
                await tx.execute('UPDATE machines SET name=$1 WHERE id=$2', [nameOf(body.name as string), machineId]);
            let teamId = machine.teamId;
            if (body.teamId !== undefined) {
                teamId = body.teamId === null ? null : printable(body.teamId, 'teamId');
                if (teamId && !(await this.store.isMember(tx, teamId, machine.ownerUserId)))
                    throw new BackendError('forbidden', "The machine's owner is not a member of the team");
                if (teamId !== machine.teamId)
                    await tx.execute('DELETE FROM machine_users WHERE "machineId"=$1', [machineId]);
                await tx.execute('UPDATE machines SET "teamId"=$1, restricted=0 WHERE id=$2', [teamId, machineId]);
            }
            if (body.allowedUserIds !== undefined) {
                await tx.execute('DELETE FROM machine_users WHERE "machineId"=$1', [machineId]);
                if (body.allowedUserIds === null)
                    await tx.execute('UPDATE machines SET restricted=0 WHERE id=$1', [machineId]);
                else {
                    if (!teamId) throw new BackendError('invalid', 'Only a team machine is restricted to some members');
                    if (!Array.isArray(body.allowedUserIds) || body.allowedUserIds.length > 500)
                        throw new BackendError('invalid', 'allowedUserIds must be a list');
                    for (const userId of body.allowedUserIds) {
                        if (typeof userId !== 'string' || !(await this.store.isMember(tx, teamId, userId)))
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
            await this.pruneWorkspaceGrants(
                tx,
                actor,
                machineId,
                teamId !== machine.teamId ? 'unshared' : 'access-removed'
            );
        })();
        return await this.view(
            tx,
            (await this.row(tx, machineId)) as MachineRow,
            actor.kind === 'client' ? actor.userId : null,
            online,
            credentialId
        );
    }
    /** Owner only: enable controller approval and return a short-lived XXXX-XXXX code for another signed-in device. */
    async createControllerPairing(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string
    ): Promise<BackendControllerPairing> {
        await this.cleanup(tx);
        await this.ownedByOwner(tx, actor, machineId);
        const code = verificationCode();
        const normalized = normalizeVerificationCode(code)!;
        const expiresAt = Date.now() + PAIRING_TTL;
        await (async () => {
            await tx.execute('UPDATE machines SET "controllerRequired"=1 WHERE id=$1', [machineId]);
            await tx.execute('DELETE FROM controller_pairings WHERE "machineId"=$1', [machineId]);
            await tx.execute('INSERT INTO controller_pairings VALUES ($1,$2,$3)', [
                digest(normalized),
                machineId,
                expiresAt,
            ]);
        })();
        return { code, expiresAt };
    }
    /** Any signed-in client: redeem a controller pairing code so this credential can control that machine. */
    async redeemControllerPairing(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        credentialId: string | null,
        body: Record<string, unknown>,
        online: (machineId: string) => boolean
    ): Promise<{
        machine: BackendMachineView;
    }> {
        const userId = this.client(actor);
        if (!credentialId) throw new BackendError('forbidden', 'A signed-in client session is required');
        const invalidCode =
            'The pairing code is invalid or expired. Get a new code from the device you want to control.';
        const normalized = normalizeVerificationCode(body.code);
        if (!normalized) throw new BackendError('invalid', invalidCode);
        const name = nameOf(body.name as string);
        if (!BACKEND_MACHINE_PLATFORMS.includes(body.platform as BackendMachinePlatform))
            throw new BackendError('invalid', 'The platform must be linux, darwin or windows');
        const platform = body.platform as BackendMachinePlatform;
        const machineId = await (async () => {
            const now = Date.now();
            const pairing = (await machineOne(
                tx,
                'SELECT "machineId" FROM controller_pairings WHERE hash=$1 AND "expiresAt">=$2',
                [digest(normalized), now]
            )) as {
                machineId: string;
            } | null;
            if (!pairing) throw new BackendError('invalid', invalidCode);
            const machine = await this.row(tx, pairing.machineId);
            if (!machine || !(await this.store.isActiveUser(tx, machine.ownerUserId)))
                throw new BackendError('invalid', invalidCode);
            await tx.execute('DELETE FROM controller_pairings WHERE hash=$1', [digest(normalized)]);
            const existing = (await machineOne(
                tx,
                'SELECT id FROM machine_controllers WHERE "machineId"=$1 AND "credentialId"=$2 AND "revokedAt" IS NULL',
                [machine.id, credentialId]
            )) as {
                id: string;
            } | null;
            const controllerId = existing?.id ?? crypto.randomUUID();
            if (existing) {
                await tx.execute('UPDATE machine_controllers SET name=$1, platform=$2, "lastSeenAt"=$3 WHERE id=$4', [
                    name,
                    platform,
                    now,
                    controllerId,
                ]);
            } else {
                await tx.execute('INSERT INTO machine_controllers VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL)', [
                    controllerId,
                    machine.id,
                    credentialId,
                    userId,
                    name,
                    platform,
                    now,
                    now,
                ]);
            }
            await this.store.audit(tx, actor, 'machine.controller-paired', machine.teamId, userId, {
                machineId: machine.id,
                controllerId,
                name,
                platform,
            });
            return machine.id;
        })();
        const machine = (await this.row(tx, machineId)) as MachineRow;
        return { machine: await this.view(tx, machine, userId, online(machine.id), credentialId) };
    }
    /** Owner only: revoke one approved controller device. */
    async revokeController(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        controllerId: unknown
    ): Promise<void> {
        const machine = await this.ownedByOwner(tx, actor, machineId);
        const id = printable(controllerId, 'controllerId');
        await (async () => {
            const row = (await machineOne(
                tx,
                'SELECT id, "userId" FROM machine_controllers WHERE id=$1 AND "machineId"=$2 AND "revokedAt" IS NULL',
                [id, machineId]
            )) as {
                id: string;
                userId: string;
            } | null;
            if (!row) return;
            await tx.execute('UPDATE machine_controllers SET "revokedAt"=$1 WHERE id=$2', [Date.now(), id]);
            await this.store.audit(tx, actor, 'machine.controller-revoked', machine.teamId, row.userId, {
                machineId,
                controllerId: id,
            });
        })();
    }
    /** Unpairs: the credential stops working; live claims are released and open requests fail. */
    async revoke(tx: BackendTransaction, actor: BackendPrincipal, machineId: string): Promise<void> {
        await this.owned(tx, actor, machineId);
        const now = Date.now();
        await (async () => {
            await this.dropCredentials(tx, machineId);
            await this.store.revokeWorkspaceGrants(tx, actor, 'machine-removed', 'g."machineId"=$1', [machineId]);
            await tx.execute('DELETE FROM controller_pairings WHERE "machineId"=$1', [machineId]);
            await tx.execute(
                'UPDATE machine_controllers SET "revokedAt"=$1 WHERE "machineId"=$2 AND "revokedAt" IS NULL',
                [now, machineId]
            );
            await tx.execute(
                'UPDATE machines SET "revokedAt"=$1, "teamId"=NULL, restricted=0, "controllerRequired"=0 WHERE id=$2',
                [now, machineId]
            );
            await tx.execute('DELETE FROM machine_users WHERE "machineId"=$1', [machineId]);
            const spaces = (await machineAll(tx, 'SELECT "spaceId" FROM machine_grants WHERE "machineId"=$1', [
                machineId,
            ])) as {
                spaceId: string;
            }[];
            for (const { spaceId } of spaces) await this.releaseClaims(tx, machineId, spaceId, now);
            await tx.execute('DELETE FROM machine_grants WHERE "machineId"=$1', [machineId]);
            await tx.execute(
                `UPDATE machine_requests SET state='failed', error='${MACHINE_REMOVED}', \"updatedAt\"=$1
                    WHERE \"machineId\"=$2 AND state IN ('pending','delivered','accepted')`,
                [now, machineId]
            );
        })();
    }
    private async releaseClaims(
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
    /** Owner (a member of the Space's team) or admin: the Spaces the worker acts in for its owner. */
    async setSpaceGrant(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        spaceId: unknown,
        granted: unknown
    ): Promise<void> {
        const machine = await this.owned(tx, actor, machineId);
        if (typeof spaceId !== 'string' || typeof granted !== 'boolean') throw new BackendError('invalid');
        // A Space the owner does not reach is not disclosed, and a grant never reaches past the owner's own access.
        if (!(await this.store.access.canUseSpace(tx, spaceId, machine.ownerUserId)))
            throw new BackendError('not_found');
        if (granted)
            await tx.execute('INSERT INTO machine_grants VALUES ($1,$2) ON CONFLICT DO NOTHING', [machineId, spaceId]);
        else
            await (async () => {
                await tx.execute('DELETE FROM machine_grants WHERE "machineId"=$1 AND "spaceId"=$2', [
                    machineId,
                    spaceId,
                ]);
                await this.releaseClaims(tx, machineId, spaceId, Date.now());
            })();
    }
    /** The worker's `hello`: platform and capabilities as it reports them now. */
    async hello(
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
        const capabilities: BackendMachineCapabilities = {
            version: printable(caps.version, 'version', 80),
            ops: Array.isArray(caps.ops) ? caps.ops.filter(isOp) : [],
        };
        await tx.execute('UPDATE machines SET platform=$1, arch=$2, capabilities=$3, "lastSeenAt"=$4 WHERE id=$5', [
            message.platform,
            printable(message.arch, 'arch', 40),
            JSON.stringify(capabilities),
            Date.now(),
            machineId,
        ]);
    }
    async seen(tx: BackendTransaction, machineId: string): Promise<void> {
        await tx.execute('UPDATE machines SET "lastSeenAt"=$1 WHERE id=$2', [Date.now(), machineId]);
    }
    private request(row: RequestRow): BackendMachineRequest {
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
    async expire(tx: BackendTransaction, machineId: string): Promise<void> {
        await this.cleanup(tx);
        // Only a request never put on a connection expires: one that was delivered may already run on the worker.
        await tx.execute(
            'UPDATE machine_requests SET state=\'expired\', "updatedAt"=$1 WHERE "machineId"=$2 AND state=\'pending\' AND "expiresAt"<$3',
            [Date.now(), machineId, Date.now()]
        );
    }
    /** Whether the requester may still send this request: checked on create and again before every delivery. */
    private async allowed(
        tx: BackendTransaction,
        machine: MachineRow,
        userId: string,
        op: BackendMachineOp,
        spaceId: string | null
    ): Promise<string | null> {
        if (!(await this.canUse(tx, machine, userId))) return 'not_found';
        if (BACKEND_MACHINE_OPS[op].access === 'owner' && machine.ownerUserId !== userId) return 'forbidden';
        if (spaceId) {
            if (!(await this.store.access.canUseSpace(tx, spaceId, userId))) return 'not_found';
            const granted = await machineOne(tx, 'SELECT 1 FROM machine_grants WHERE "machineId"=$1 AND "spaceId"=$2', [
                machine.id,
                spaceId,
            ]);
            if (!granted || !(await this.store.access.canUseSpace(tx, spaceId, machine.ownerUserId)))
                return 'forbidden';
            const space = (await machineOne(tx, 'SELECT "archivedAt" FROM spaces WHERE id=$1', [spaceId])) as {
                archivedAt: number | null;
            };
            if (space.archivedAt !== null) return 'conflict';
        }
        return null;
    }
    async createRequest(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        body: Record<string, unknown>
    ): Promise<BackendMachineRequest> {
        await this.cleanup(tx);
        const { machine, userId } = await this.usable(tx, actor, machineId);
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
        return await (async () => {
            const denied = await this.allowed(tx, machine, userId, op, spaceId);
            if (denied === 'not_found') throw new BackendError('not_found');
            if (denied) throw new BackendError('forbidden', 'The machine does not accept this request from you');
            const existing = (await machineOne(
                tx,
                'SELECT * FROM machine_requests WHERE "machineId"=$1 AND "requesterUserId"=$2 AND id=$3',
                [machineId, userId, id]
            )) as RequestRow | null;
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
                return this.request(existing);
            }
            const capabilities = machine.capabilities
                ? (JSON.parse(machine.capabilities) as BackendMachineCapabilities)
                : null;
            if (!capabilities?.ops.includes(op))
                throw new BackendError('invalid', `The machine does not support ${op}`);
            const now = Date.now();
            await tx.execute(
                'INSERT INTO machine_requests (id, "machineId", "requesterUserId", op, payload, "spaceId", "chatId", "runId", state, "createdAt", "updatedAt", "expiresAt")\n                    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,\'pending\',$9,$10,$11)',
                [id, machineId, userId, op, payload, spaceId, chatId, runId, now, now, now + ttl]
            );
            return this.request(
                (await machineOne(
                    tx,
                    'SELECT * FROM machine_requests WHERE "machineId"=$1 AND "requesterUserId"=$2 AND id=$3',
                    [machineId, userId, id]
                )) as RequestRow
            );
        })();
    }
    async getRequest(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        requestId: string
    ): Promise<BackendMachineRequest> {
        const userId = this.client(actor);
        await this.expire(tx, machineId);
        const row = (await machineOne(
            tx,
            'SELECT * FROM machine_requests WHERE "machineId"=$1 AND "requesterUserId"=$2 AND id=$3',
            [machineId, userId, requestId]
        )) as RequestRow | null;
        const machine = await this.row(tx, machineId);
        if (!row || !machine || (await this.allowed(tx, machine, userId, row.op, row.spaceId)))
            throw new BackendError('not_found', 'Request not found');
        return this.request(row);
    }
    /**
     * Requests to put on the worker's connection, oldest first: those never acknowledged, including ones delivered before a
     * disconnect. A request whose requester lost access fails here instead.
     */
    async outgoing(tx: BackendTransaction, machineId: string): Promise<BackendRequestEnvelope[]> {
        const machine = await this.row(tx, machineId);
        if (!machine) return [];
        await this.expire(tx, machineId);
        const rows = (await machineAll(
            tx,
            "SELECT * FROM machine_requests WHERE \"machineId\"=$1 AND state IN ('pending','delivered') ORDER BY seq",
            [machineId]
        )) as RequestRow[];
        const envelopes: BackendRequestEnvelope[] = [];
        for (const row of rows) {
            const error = (await this.allowed(tx, machine, row.requesterUserId, row.op, row.spaceId)) ? REVOKED : null;
            if (error) {
                await tx.execute(
                    'UPDATE machine_requests SET state=\'failed\', error=$1, "updatedAt"=$2 WHERE seq=$3',
                    [error, Date.now(), row.seq]
                );
                continue;
            }
            envelopes.push({
                type: 'request',
                id: String(row.seq),
                op: row.op,
                payload: JSON.parse(row.payload),
                actor: { userId: row.requesterUserId, owner: row.requesterUserId === machine.ownerUserId },
                scope: {
                    backendId: this.store.backendId,
                    machineId,
                    ...(row.spaceId && { spaceId: row.spaceId }),
                    ...(row.chatId && { chatId: row.chatId }),
                    ...(row.runId && { runId: row.runId }),
                },
                expiresAt: row.expiresAt,
            });
        }
        return envelopes;
    }
    /** The requester takes back a request that was never put on a connection. */
    async withdraw(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        requestId: string
    ): Promise<void> {
        const userId = this.client(actor);
        const changes = await tx.execute(
            'UPDATE machine_requests SET state=\'failed\', error=$1, "updatedAt"=$2 WHERE "machineId"=$3 AND "requesterUserId"=$4 AND id=$5 AND state=\'pending\'',
            [WITHDRAWN, Date.now(), machineId, userId, requestId]
        );
        if (!changes)
            throw new BackendError('conflict', 'Only a command that has not reached the machine can be withdrawn');
    }
    async delivered(tx: BackendTransaction, machineId: string, wireId: string): Promise<void> {
        await tx.execute(
            'UPDATE machine_requests SET state=\'delivered\', "updatedAt"=$1 WHERE seq=$2 AND "machineId"=$3 AND state=\'pending\'',
            [Date.now(), wireSequence(wireId), machineId]
        );
    }
    /** A worker acknowledgment; repeated ones change nothing, and a settled request never goes back. */
    async ack(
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
    async result(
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
}

function wireSequence(value: string): bigint {
    if (!/^[1-9][0-9]*$/.test(value)) throw new BackendError('invalid');
    const seq = BigInt(value);
    if (seq > 9223372036854775807n) throw new BackendError('invalid');
    return seq;
}
function machineRow<Row>(row: Row): Row {
    if (row === null) return row;
    return Object.fromEntries(
        Object.entries(row as Record<string, unknown>).map(([key, value]) => [
            key,
            typeof value === 'bigint' && key !== 'seq' ? databaseNumber(value) : value,
        ])
    ) as Row;
}
async function machineOne(
    tx: BackendTransaction,
    query: string,
    bindings: readonly DatabaseBinding[]
): Promise<unknown> {
    return machineRow(await tx.one(query, bindings));
}
async function machineAll(
    tx: BackendTransaction,
    query: string,
    bindings: readonly DatabaseBinding[]
): Promise<unknown[]> {
    return (await tx.all(query, bindings)).map(machineRow);
}
