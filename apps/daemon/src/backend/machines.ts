import { randomBytes } from 'node:crypto';
import { BACKEND_MACHINE_OPS, BACKEND_MACHINE_PLATFORMS, sanitizeLinuxDistro } from '@clowdy/protocol';

import { normalizeVerificationCode, verificationCode } from './auth';
import { BackendClientTrust, clientTrustApproved } from './clientTrust';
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
    BackendPairing,
    BackendPrincipal,
    BackendRequestEnvelope,
    BackendWorkerMessage,
} from '@clowdy/protocol';
import type { BackendTransaction, DatabaseBinding } from './database';
import type { BackendStore } from './store';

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
    capabilities: string | null;
    lastSeenAt: number | null;
    revokedAt: number | null;
    controllerRequired: number;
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
    constructor(
        private readonly store: BackendStore,
        private readonly local = false
    ) {}
    private async row(tx: BackendTransaction, machineId: string): Promise<MachineRow | null> {
        return (await machineOne(tx, 'SELECT * FROM machines WHERE id=$1 AND "revokedAt" IS NULL', [
            machineId,
        ])) as MachineRow | null;
    }
    /** Owner-only machine visibility, independently of remote client trust. */
    private async canUse(tx: BackendTransaction, machine: MachineRow, userId: string): Promise<boolean> {
        // A machine acts for its owner: a disabled owner's machine serves nobody until the account is enabled again.
        return machine.ownerUserId === userId && (await this.store.isActiveUser(tx, machine.ownerUserId));
    }
    private client(actor: BackendPrincipal): string {
        if (actor.backendId !== this.store.backendId || actor.kind !== 'client') throw new BackendError('forbidden');
        return actor.userId;
    }
    /** A machine the client owns; any other answers `not_found`, so its existence is not disclosed. */
    private async usable(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string
    ): Promise<{
        machine: MachineRow;
        userId: string;
    }> {
        const userId = this.client(actor);
        const machine = await this.row(tx, machineId);
        if (!machine || !(await this.canUse(tx, machine, userId)))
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
        const { machine } = await this.usable(tx, actor, machineId);
        return machine;
    }
    /** Full workspace authority: the active owner of their own machine on an approved client (or local backend). */
    private async workspaceAccess(
        tx: BackendTransaction,
        machine: MachineRow,
        userId: string,
        credentialId?: string | null
    ): Promise<BackendMachineWorkspaceAccess> {
        if (!(await this.canUse(tx, machine, userId))) return 'none';
        if (this.local) return 'owner';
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
    async authorizeWorkspace(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        credentialId?: string | null
    ): Promise<BackendWorkspaceAuthorization> {
        const userId = this.client(actor);
        const machine = await this.row(tx, machineId);
        if (!machine || !(await this.canUse(tx, machine, userId)))
            throw new BackendError('not_found', 'Machine not found');
        const access = await this.workspaceAccess(tx, machine, userId, credentialId);
        if (access === 'none')
            throw new BackendError(
                'forbidden',
                machine.controllerRequired
                    ? 'Approve this device with a pairing code to control this machine'
                    : 'You have no workspace access to this machine'
            );
        return { machineId: machine.id, ownerUserId: machine.ownerUserId, userId, access };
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
            capabilities: machine.capabilities ? JSON.parse(machine.capabilities) : null,
            online,
            lastSeenAt: machine.lastSeenAt,
            controllerRequired: !!machine.controllerRequired,
        };
        if (userId === null || userId === machine.ownerUserId) {
            view.workspace = {
                access: userId === null ? 'none' : await this.workspaceAccess(tx, machine, userId, credentialId),
            };
            view.controllers = await this.controllers(tx, machine.id);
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
        if (body.remoteAccess !== undefined && typeof body.remoteAccess !== 'boolean')
            throw new BackendError('invalid', 'remoteAccess must be a boolean');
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
            if (body.remoteAccess !== undefined)
                await tx.execute('UPDATE machines SET "controllerRequired"=$1 WHERE id=$2', [
                    body.remoteAccess ? 1 : 0,
                    machineId,
                ]);
            await this.dropCredentials(tx, machineId);
            await tx.execute('DELETE FROM pairings WHERE hash=$1', [digest(code)]);
            const credential = await this.store.issue(tx, {
                backendId: this.store.backendId,
                kind: 'worker',
                machineId,
            });
            await new BackendClientTrust(this.store).pinAnchor(tx, owner);
            return {
                backendId: this.store.backendId,
                machine: { id: machineId, name, ownerUserId: owner, platform, arch },
                credential,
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
            if (admin || (await this.canUse(tx, row, userId!)))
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
        const { machine, userId } = await this.usable(tx, actor, machineId);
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
        await this.owned(tx, actor, machineId);
        await (async () => {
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
        await this.usable(tx, actor, machineId);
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
            await this.store.audit(tx, actor, 'machine.controller-paired', null, userId, {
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
        await this.usable(tx, actor, machineId);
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
            await this.store.audit(tx, actor, 'machine.controller-revoked', null, row.userId, {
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
            await tx.execute('DELETE FROM controller_pairings WHERE "machineId"=$1', [machineId]);
            await tx.execute(
                'UPDATE machine_controllers SET "revokedAt"=$1 WHERE "machineId"=$2 AND "revokedAt" IS NULL',
                [now, machineId]
            );
            await tx.execute(
                'UPDATE machines SET "revokedAt"=$1, "teamId"=NULL, restricted=0, "controllerRequired"=0 WHERE id=$2',
                [now, machineId]
            );
            const spaces = (await machineAll(
                tx,
                `SELECT DISTINCT t."spaceId" FROM task_claims tc
                    JOIN tasks t ON t.id=tc."taskId"
                    WHERE tc."machineId"=$1 AND tc.state IN ('pending','accepted')`,
                [machineId]
            )) as {
                spaceId: string;
            }[];
            for (const { spaceId } of spaces) await this.releaseClaims(tx, machineId, spaceId, now);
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
