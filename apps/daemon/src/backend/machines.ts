import { randomBytes } from 'node:crypto';
import { BACKEND_MACHINE_OPS, BACKEND_MACHINE_PLATFORMS, BACKEND_WORKSPACE_CONFIRMATION } from '@clowdy/protocol';

import { normalizeVerificationCode, verificationCode } from './auth';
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
import type { BackendStore, WorkspaceRevocationReason } from './store';

const PAIRING_TTL = 10 * 60_000;
const REQUEST_TTL = 5 * 60_000;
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
    seq: number;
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
const MACHINE_CLEANUP_INTERVAL_MS = 60_000;

export class BackendMachines {
    private nextCleanup = 0;

    private cleanup(): void {
        const now = Date.now();
        if (now < this.nextCleanup) return;
        this.db.run('DELETE FROM pairings WHERE expiresAt<?', [now]);
        this.db.run('DELETE FROM controller_pairings WHERE expiresAt<?', [now]);
        this.db.run("DELETE FROM machine_requests WHERE state IN ('completed','failed','expired') AND updatedAt<?", [
            now - MACHINE_REQUEST_RETENTION_MS,
        ]);
        this.nextCleanup = now + MACHINE_CLEANUP_INTERVAL_MS;
    }

    constructor(private readonly store: BackendStore) {}

    private get db() {
        return this.store.db;
    }

    private row(machineId: string): MachineRow | null {
        return this.db
            .query('SELECT * FROM machines WHERE id=? AND revokedAt IS NULL')
            .get(machineId) as MachineRow | null;
    }

    private hasActiveController(machineId: string, credentialId?: string | null): boolean {
        if (!credentialId) return false;
        return !!this.db
            .query(
                `SELECT 1 FROM machine_controllers mc
                JOIN credential_lifecycle cl ON cl.id=mc.credentialId
                JOIN users u ON u.id=mc.userId
                WHERE mc.machineId=? AND mc.credentialId=? AND mc.revokedAt IS NULL
                AND u.disabledAt IS NULL AND (cl.expiresAt IS NULL OR cl.expiresAt > ?)`
            )
            .get(machineId, credentialId, Date.now());
    }

    /** The owner always; an approved controller when code approval is enabled; otherwise team members allowed on the machine. */
    private canUse(machine: MachineRow, userId: string, credentialId?: string | null): boolean {
        // A machine acts for its owner: a disabled owner's machine serves nobody until the account is enabled again.
        if (!this.store.isActiveUser(machine.ownerUserId)) return false;
        if (machine.ownerUserId === userId) return true;
        if (machine.controllerRequired && this.hasActiveController(machine.id, credentialId)) return true;
        if (!machine.teamId || !this.store.isMember(machine.teamId, userId)) return false;
        return (
            !machine.restricted ||
            !!this.db.query('SELECT 1 FROM machine_users WHERE machineId=? AND userId=?').get(machine.id, userId)
        );
    }

    private client(actor: BackendPrincipal): string {
        if (actor.backendId !== this.store.backendId || actor.kind !== 'client') throw new BackendError('forbidden');
        return actor.userId;
    }

    /** A machine the client may use; any other answers `not_found`, so its existence is not disclosed. */
    private usable(
        actor: BackendPrincipal,
        machineId: string,
        credentialId?: string | null
    ): { machine: MachineRow; userId: string } {
        const userId = this.client(actor);
        const machine = this.row(machineId);
        if (!machine || !this.canUse(machine, userId, credentialId))
            throw new BackendError('not_found', 'Machine not found');
        return { machine, userId };
    }

    private owned(actor: BackendPrincipal, machineId: string): MachineRow {
        if (actor.backendId === this.store.backendId && actor.kind === 'admin') {
            const machine = this.row(machineId);
            if (!machine) throw new BackendError('not_found', 'Machine not found');
            return machine;
        }
        this.cleanup();
        const { machine, userId } = this.usable(actor, machineId);
        if (machine.ownerUserId !== userId) throw new BackendError('forbidden', 'Only the owner manages the machine');
        return machine;
    }

    /**
     * Full workspace authority, never derived from the scoped share alone: the owner of their own machine, or a member with the
     * owner's explicit grant made for the Organization the machine is shared with now, while the owner and the member are both
     * active members of it and the member is allowed on the machine. Everyone else, administrators included, has none.
     */
    private workspaceAccess(
        machine: MachineRow,
        userId: string,
        credentialId?: string | null
    ): BackendMachineWorkspaceAccess {
        if (!this.canUse(machine, userId, credentialId)) return 'none';
        if (machine.controllerRequired) {
            if (credentialId === undefined && machine.ownerUserId === userId) return 'owner';
            if (this.hasActiveController(machine.id, credentialId)) return 'owner';
            if (machine.ownerUserId === userId) return 'none';
        } else if (machine.ownerUserId === userId) {
            return 'owner';
        }
        const grant = this.db
            .query('SELECT teamId FROM machine_workspace_grants WHERE machineId=? AND userId=?')
            .get(machine.id, userId) as { teamId: string } | null;
        if (!grant || !machine.teamId || grant.teamId !== machine.teamId) return 'none';
        return this.store.isMember(machine.teamId, machine.ownerUserId) ? 'granted' : 'none';
    }

    /**
     * The backend's one decision on full workspace access to a machine, for the workspace transport to call on every open and
     * recheck. Only a member credential qualifies; a machine the member may not use is `not_found` as everywhere else, and one
     * they may use without full trust is `forbidden`. It does not look at whether the machine is online or what it advertises.
     */
    authorizeWorkspace(
        actor: BackendPrincipal,
        machineId: string,
        credentialId?: string | null
    ): BackendWorkspaceAuthorization {
        const userId = this.client(actor);
        const machine = this.row(machineId);
        if (!machine || !this.canUse(machine, userId, credentialId))
            throw new BackendError('not_found', 'Machine not found');
        const access = this.workspaceAccess(machine, userId, credentialId);
        if (access === 'none')
            throw new BackendError(
                'forbidden',
                machine.controllerRequired
                    ? 'Approve this device with a pairing code to control this machine'
                    : 'You have no workspace access to this machine'
            );
        if (credentialId && this.hasActiveController(machine.id, credentialId)) {
            const now = Date.now();
            this.db.run(
                'UPDATE machine_controllers SET lastSeenAt=? WHERE machineId=? AND credentialId=? AND revokedAt IS NULL AND (lastSeenAt IS NULL OR lastSeenAt<?)',
                [now, machine.id, credentialId, now - 60_000]
            );
        }
        return { machineId: machine.id, ownerUserId: machine.ownerUserId, userId, access };
    }

    /** The owner's member credential only: the server administrator manages machines, but never confers workspace trust. */
    private ownedByOwner(actor: BackendPrincipal, machineId: string): MachineRow {
        const { machine, userId } = this.usable(actor, machineId);
        if (machine.ownerUserId !== userId)
            throw new BackendError('forbidden', 'Only the owner manages workspace access');
        return machine;
    }

    private workspaceGrants(machine: MachineRow): BackendMachineWorkspaceGrant[] {
        return (
            this.db
                .query('SELECT * FROM machine_workspace_grants WHERE machineId=? ORDER BY userId')
                .all(machine.id) as WorkspaceGrantRow[]
        )
            .filter(row => this.workspaceAccess(machine, row.userId) === 'granted')
            .map(({ machineId: _, ...grant }) => grant);
    }

    /** Deletes the machine's grants that no longer hold (after a share or restriction changed), with an audit row each. */
    private pruneWorkspaceGrants(actor: BackendPrincipal, machineId: string, reason: WorkspaceRevocationReason): void {
        const machine = this.row(machineId);
        const users = (
            this.db.query('SELECT userId FROM machine_workspace_grants WHERE machineId=?').all(machineId) as {
                userId: string;
            }[]
        )
            .map(row => row.userId)
            .filter(userId => !machine || this.workspaceAccess(machine, userId) !== 'granted');
        for (const userId of users)
            this.store.revokeWorkspaceGrants(actor, reason, 'g.machineId=? AND g.userId=?', [machineId, userId]);
    }

    /**
     * Owner only: trust a member with the machine's full workspace after confirming `BACKEND_WORKSPACE_CONFIRMATION`. The machine
     * must be shared with an Organization and the member allowed on it. Granting again returns the grant that holds.
     */
    grantWorkspace(
        actor: BackendPrincipal,
        machineId: string,
        memberId: unknown,
        body: Record<string, unknown>
    ): BackendMachineWorkspaceGrant {
        return this.db
            .transaction(() => {
                const machine = this.ownedByOwner(actor, machineId);
                if (body.confirmation !== BACKEND_WORKSPACE_CONFIRMATION)
                    throw new BackendError('invalid', 'Confirm that the member may use the machine as its OS account');
                const userId = printable(memberId, 'userId');
                if (userId === machine.ownerUserId)
                    throw new BackendError('invalid', 'The owner already has full access to the machine');
                if (!machine.teamId) throw new BackendError('conflict', 'Share the machine with an Organization first');
                if (!this.canUse(machine, userId))
                    throw new BackendError('invalid', 'The member must be an active member allowed on the machine');
                const existing = this.db
                    .query('SELECT * FROM machine_workspace_grants WHERE machineId=? AND userId=?')
                    .get(machineId, userId) as WorkspaceGrantRow | null;
                if (existing && this.workspaceAccess(machine, userId) === 'granted') {
                    const { machineId: _, ...grant } = existing;
                    return grant;
                }
                if (existing)
                    this.store.revokeWorkspaceGrants(actor, 'access-removed', 'g.machineId=? AND g.userId=?', [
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
                this.db.run('INSERT INTO machine_workspace_grants VALUES (?,?,?,?,?,?)', [
                    machineId,
                    grant.userId,
                    grant.teamId,
                    grant.grantedByUserId,
                    grant.grantedAt,
                    grant.confirmation,
                ]);
                this.store.audit(actor, 'machine.workspace-granted', grant.teamId, userId, {
                    machineId,
                    confirmation: grant.confirmation,
                });
                return grant;
            })
            .immediate();
    }

    /** Owner only: withdraw a member's full workspace grant; one that does not exist changes nothing. */
    revokeWorkspace(actor: BackendPrincipal, machineId: string, memberId: unknown): void {
        const userId = printable(memberId, 'userId');
        this.db
            .transaction(() => {
                this.ownedByOwner(actor, machineId);
                this.store.revokeWorkspaceGrants(actor, 'owner', 'g.machineId=? AND g.userId=?', [machineId, userId]);
            })
            .immediate();
    }

    private controllers(machineId: string): BackendMachineController[] {
        return this.db
            .query(
                `SELECT mc.id, mc.userId, u.name AS userName, mc.name, mc.platform, mc.createdAt, mc.lastSeenAt
                FROM machine_controllers mc
                JOIN users u ON u.id=mc.userId
                JOIN credential_lifecycle cl ON cl.id=mc.credentialId
                WHERE mc.machineId=? AND mc.revokedAt IS NULL AND u.disabledAt IS NULL
                AND (cl.expiresAt IS NULL OR cl.expiresAt > ?)
                ORDER BY mc.createdAt DESC`
            )
            .all(machineId, Date.now()) as BackendMachineController[];
    }

    private view(
        machine: MachineRow,
        userId: string | null,
        online: boolean,
        credentialId?: string | null
    ): BackendMachineView {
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
                this.db.query('SELECT userId FROM machine_users WHERE machineId=? ORDER BY userId').all(machine.id) as {
                    userId: string;
                }[]
            ).map(row => row.userId);
            view.spaceIds = (
                this.db
                    .query('SELECT spaceId FROM machine_grants WHERE machineId=? ORDER BY spaceId')
                    .all(machine.id) as {
                    spaceId: string;
                }[]
            ).map(row => row.spaceId);
            view.workspace = {
                access: userId === null ? 'none' : this.workspaceAccess(machine, userId, credentialId),
                grants: this.workspaceGrants(machine),
            };
            view.controllers = this.controllers(machine.id);
        } else {
            const access = this.workspaceAccess(machine, userId, credentialId);
            view.workspace = { access };
            if (access === 'granted') {
                view.spaceIds = (
                    this.db
                        .query('SELECT spaceId FROM machine_grants WHERE machineId=? ORDER BY spaceId')
                        .all(machine.id) as { spaceId: string }[]
                )
                    .map(row => row.spaceId)
                    .filter(spaceId => this.store.access.canUseSpace(spaceId, userId));
            }
        }
        return view;
    }

    createPairing(actor: BackendPrincipal, ownerUserId?: unknown): BackendPairing {
        this.cleanup();
        let owner: string;
        if (actor.backendId === this.store.backendId && actor.kind === 'admin') {
            owner = printable(ownerUserId, 'ownerUserId');
            if (!this.db.query('SELECT 1 FROM users WHERE id=?').get(owner)) throw new BackendError('not_found');
            if (!this.store.isActiveUser(owner)) throw new BackendError('forbidden', 'The account is disabled');
        } else owner = this.client(actor);
        const code = randomBytes(16).toString('base64url');
        const expiresAt = Date.now() + PAIRING_TTL;
        this.db.run('DELETE FROM pairings WHERE expiresAt<?', [Date.now()]);
        this.db.run('INSERT INTO pairings VALUES (?,?,?)', [digest(code), owner, expiresAt]);
        return { code, expiresAt };
    }

    /** Redeems a pairing code; the code is spent only when the machine is paired. */
    pair(body: Record<string, unknown>): {
        backendId: BackendId;
        machine: BackendMachine;
        credential: BackendCredential;
    } {
        const code = typeof body.code === 'string' ? body.code : '';
        const machineKey = printable(body.machineKey, 'machineKey');
        const name = nameOf(body.name as string);
        if (!BACKEND_MACHINE_PLATFORMS.includes(body.platform as BackendMachinePlatform))
            throw new BackendError('invalid', 'The platform must be linux, darwin or windows');
        const platform = body.platform as BackendMachinePlatform;
        const arch = printable(body.arch, 'arch', 40);
        return this.db
            .transaction(() => {
                const pairing = this.db
                    .query('SELECT ownerUserId FROM pairings WHERE hash=? AND expiresAt>=?')
                    .get(digest(code), Date.now()) as { ownerUserId: string } | null;
                // Same answer for an unknown, spent and expired code.
                if (!pairing) throw new BackendError('unauthorized', 'The pairing code is not valid');
                const owner = pairing.ownerUserId;
                if (!this.store.isActiveUser(owner)) throw new BackendError('unauthorized');
                let existing = this.db
                    .query('SELECT * FROM machines WHERE machineKey=?')
                    .get(machineKey) as MachineRow | null;
                if (existing?.revokedAt && existing.ownerUserId !== owner) {
                    // Preserve the former account's identity and history; the new account gets a fresh record.
                    this.db.run('UPDATE machines SET machineKey=? WHERE id=?', [crypto.randomUUID(), existing.id]);
                    existing = null;
                }
                let machineId: string;
                if (existing && !existing.revokedAt && existing.ownerUserId !== owner)
                    throw new BackendError(
                        'conflict',
                        'The machine is paired with another user, who must remove it first'
                    );
                if (existing && !existing.revokedAt) {
                    // The owner pairs the same worker again: it keeps its identity, shares and Spaces, with a new credential.
                    machineId = existing.id;
                    this.db.run('UPDATE machines SET name=?, platform=?, arch=? WHERE id=?', [
                        name,
                        platform,
                        arch,
                        machineId,
                    ]);
                } else if (existing) {
                    // A removed machine starts over as personal: nothing of its former sharing or Spaces comes back.
                    machineId = existing.id;
                    this.db.run(
                        'UPDATE machines SET name=?, platform=?, arch=?, ownerUserId=?, teamId=NULL, restricted=0, capabilities=NULL, revokedAt=NULL WHERE id=?',
                        [name, platform, arch, owner, machineId]
                    );
                } else {
                    machineId = crypto.randomUUID();
                    this.db.run(
                        'INSERT INTO machines (id, machineKey, name, ownerUserId, platform, arch, createdAt) VALUES (?,?,?,?,?,?,?)',
                        [machineId, machineKey, name, owner, platform, arch, Date.now()]
                    );
                }
                this.dropCredentials(machineId);
                this.db.run('DELETE FROM pairings WHERE hash=?', [digest(code)]);
                return {
                    backendId: this.store.backendId,
                    machine: { id: machineId, name, ownerUserId: owner, platform, arch },
                    credential: this.store.issue({ backendId: this.store.backendId, kind: 'worker', machineId }),
                };
            })
            .immediate();
    }

    private dropCredentials(machineId: string): void {
        this.db.run(
            "DELETE FROM credentials WHERE json_extract(principal,'$.kind')='worker' AND json_extract(principal,'$.machineId')=?",
            [machineId]
        );
    }

    list(
        actor: BackendPrincipal,
        online: (machineId: string) => boolean,
        credentialId?: string | null
    ): BackendMachineView[] {
        const rows = this.db.query('SELECT * FROM machines WHERE revokedAt IS NULL ORDER BY id').all() as MachineRow[];
        if (actor.backendId === this.store.backendId && actor.kind === 'admin')
            return rows.map(row => this.view(row, null, online(row.id)));
        const userId = this.client(actor);
        return rows
            .filter(row => this.canUse(row, userId, credentialId))
            .map(row => this.view(row, userId, online(row.id), credentialId));
    }

    get(actor: BackendPrincipal, machineId: string, online: boolean, credentialId?: string | null): BackendMachineView {
        if (actor.backendId === this.store.backendId && actor.kind === 'admin')
            return this.view(this.owned(actor, machineId), null, online);
        this.cleanup();
        const { machine, userId } = this.usable(actor, machineId, credentialId);
        return this.view(machine, userId, online, credentialId);
    }

    update(
        actor: BackendPrincipal,
        machineId: string,
        body: Record<string, unknown>,
        online: boolean,
        credentialId?: string | null
    ): BackendMachineView {
        const machine = this.owned(actor, machineId);
        this.db
            .transaction(() => {
                if (body.name !== undefined)
                    this.db.run('UPDATE machines SET name=? WHERE id=?', [nameOf(body.name as string), machineId]);
                let teamId = machine.teamId;
                if (body.teamId !== undefined) {
                    teamId = body.teamId === null ? null : printable(body.teamId, 'teamId');
                    if (teamId && !this.store.isMember(teamId, machine.ownerUserId))
                        throw new BackendError('forbidden', "The machine's owner is not a member of the team");
                    if (teamId !== machine.teamId)
                        this.db.run('DELETE FROM machine_users WHERE machineId=?', [machineId]);
                    this.db.run('UPDATE machines SET teamId=?, restricted=0 WHERE id=?', [teamId, machineId]);
                }
                if (body.allowedUserIds !== undefined) {
                    this.db.run('DELETE FROM machine_users WHERE machineId=?', [machineId]);
                    if (body.allowedUserIds === null)
                        this.db.run('UPDATE machines SET restricted=0 WHERE id=?', [machineId]);
                    else {
                        if (!teamId)
                            throw new BackendError('invalid', 'Only a team machine is restricted to some members');
                        if (!Array.isArray(body.allowedUserIds) || body.allowedUserIds.length > 500)
                            throw new BackendError('invalid', 'allowedUserIds must be a list');
                        for (const userId of body.allowedUserIds) {
                            if (typeof userId !== 'string' || !this.store.isMember(teamId, userId))
                                throw new BackendError('invalid', 'Every allowed user must be a member of the team');
                            this.db.run('INSERT OR IGNORE INTO machine_users VALUES (?,?)', [machineId, userId]);
                        }
                        this.db.run('UPDATE machines SET restricted=1 WHERE id=?', [machineId]);
                    }
                }
                if (body.controllerRequired !== undefined) {
                    if (typeof body.controllerRequired !== 'boolean') throw new BackendError('invalid');
                    this.db.run('UPDATE machines SET controllerRequired=? WHERE id=?', [
                        body.controllerRequired ? 1 : 0,
                        machineId,
                    ]);
                    if (!body.controllerRequired) {
                        this.db.run('DELETE FROM controller_pairings WHERE machineId=?', [machineId]);
                        this.db.run(
                            'UPDATE machine_controllers SET revokedAt=? WHERE machineId=? AND revokedAt IS NULL',
                            [Date.now(), machineId]
                        );
                    }
                }
                // A grant is bound to its share: moving or ending the share, or excluding the member, deletes it for good.
                this.pruneWorkspaceGrants(actor, machineId, teamId !== machine.teamId ? 'unshared' : 'access-removed');
            })
            .immediate();
        return this.view(
            this.row(machineId) as MachineRow,
            actor.kind === 'client' ? actor.userId : null,
            online,
            credentialId
        );
    }

    /** Owner only: enable controller approval and return a short-lived XXXX-XXXX code for another signed-in device. */
    createControllerPairing(actor: BackendPrincipal, machineId: string): BackendControllerPairing {
        this.cleanup();
        this.ownedByOwner(actor, machineId);
        const code = verificationCode();
        const normalized = normalizeVerificationCode(code)!;
        const expiresAt = Date.now() + PAIRING_TTL;
        this.db
            .transaction(() => {
                this.db.run('UPDATE machines SET controllerRequired=1 WHERE id=?', [machineId]);
                this.db.run('DELETE FROM controller_pairings WHERE machineId=?', [machineId]);
                this.db.run('INSERT INTO controller_pairings VALUES (?,?,?)', [
                    digest(normalized),
                    machineId,
                    expiresAt,
                ]);
            })
            .immediate();
        return { code, expiresAt };
    }

    /** Any signed-in client: redeem a controller pairing code so this credential can control that machine. */
    redeemControllerPairing(
        actor: BackendPrincipal,
        credentialId: string | null,
        body: Record<string, unknown>,
        online: (machineId: string) => boolean
    ): { machine: BackendMachineView } {
        const userId = this.client(actor);
        if (!credentialId) throw new BackendError('forbidden', 'A signed-in client session is required');
        const normalized = normalizeVerificationCode(body.code);
        if (!normalized) throw new BackendError('unauthorized', 'The pairing code is not valid');
        const name = nameOf(body.name as string);
        if (!BACKEND_MACHINE_PLATFORMS.includes(body.platform as BackendMachinePlatform))
            throw new BackendError('invalid', 'The platform must be linux, darwin or windows');
        const platform = body.platform as BackendMachinePlatform;
        const machineId = this.db
            .transaction(() => {
                const now = Date.now();
                const pairing = this.db
                    .query('SELECT machineId FROM controller_pairings WHERE hash=? AND expiresAt>=?')
                    .get(digest(normalized), now) as { machineId: string } | null;
                if (!pairing) throw new BackendError('unauthorized', 'The pairing code is not valid');
                const machine = this.row(pairing.machineId);
                if (!machine || !this.store.isActiveUser(machine.ownerUserId))
                    throw new BackendError('unauthorized', 'The pairing code is not valid');
                this.db.run('DELETE FROM controller_pairings WHERE hash=?', [digest(normalized)]);
                const existing = this.db
                    .query(
                        'SELECT id FROM machine_controllers WHERE machineId=? AND credentialId=? AND revokedAt IS NULL'
                    )
                    .get(machine.id, credentialId) as { id: string } | null;
                const controllerId = existing?.id ?? crypto.randomUUID();
                if (existing) {
                    this.db.run('UPDATE machine_controllers SET name=?, platform=?, lastSeenAt=? WHERE id=?', [
                        name,
                        platform,
                        now,
                        controllerId,
                    ]);
                } else {
                    this.db.run('INSERT INTO machine_controllers VALUES (?,?,?,?,?,?,?,?,NULL)', [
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
                this.store.audit(actor, 'machine.controller-paired', machine.teamId, userId, {
                    machineId: machine.id,
                    controllerId,
                    name,
                    platform,
                });
                return machine.id;
            })
            .immediate();
        const machine = this.row(machineId) as MachineRow;
        return { machine: this.view(machine, userId, online(machine.id), credentialId) };
    }

    /** Owner only: revoke one approved controller device. */
    revokeController(actor: BackendPrincipal, machineId: string, controllerId: unknown): void {
        const machine = this.ownedByOwner(actor, machineId);
        const id = printable(controllerId, 'controllerId');
        this.db
            .transaction(() => {
                const row = this.db
                    .query(
                        'SELECT id, userId FROM machine_controllers WHERE id=? AND machineId=? AND revokedAt IS NULL'
                    )
                    .get(id, machineId) as { id: string; userId: string } | null;
                if (!row) return;
                this.db.run('UPDATE machine_controllers SET revokedAt=? WHERE id=?', [Date.now(), id]);
                this.store.audit(actor, 'machine.controller-revoked', machine.teamId, row.userId, {
                    machineId,
                    controllerId: id,
                });
            })
            .immediate();
    }

    /** Unpairs: the credential stops working; live claims are released and open requests fail. */
    revoke(actor: BackendPrincipal, machineId: string): void {
        this.owned(actor, machineId);
        const now = Date.now();
        this.db
            .transaction(() => {
                this.dropCredentials(machineId);
                this.store.revokeWorkspaceGrants(actor, 'machine-removed', 'g.machineId=?', [machineId]);
                this.db.run('DELETE FROM controller_pairings WHERE machineId=?', [machineId]);
                this.db.run('UPDATE machine_controllers SET revokedAt=? WHERE machineId=? AND revokedAt IS NULL', [
                    now,
                    machineId,
                ]);
                this.db.run(
                    'UPDATE machines SET revokedAt=?, teamId=NULL, restricted=0, controllerRequired=0 WHERE id=?',
                    [now, machineId]
                );
                this.db.run('DELETE FROM machine_users WHERE machineId=?', [machineId]);
                const spaces = this.db.query('SELECT spaceId FROM machine_grants WHERE machineId=?').all(machineId) as {
                    spaceId: string;
                }[];
                for (const { spaceId } of spaces) this.releaseClaims(machineId, spaceId, now);
                this.db.run('DELETE FROM machine_grants WHERE machineId=?', [machineId]);
                this.db.run(
                    `UPDATE machine_requests SET state='failed', error='${MACHINE_REMOVED}', updatedAt=?
                    WHERE machineId=? AND state IN ('pending','delivered','accepted')`,
                    [now, machineId]
                );
            })
            .immediate();
    }

    private releaseClaims(machineId: string, spaceId: string, now: number): void {
        // A machine that lost the Space can no longer settle its claims: they are released instead of blocking the tasks.
        this.db.run(
            `UPDATE task_claims SET state='released', reason='Machine access revoked', updatedAt=? WHERE machineId=?
            AND state IN ('pending','accepted') AND taskId IN (SELECT id FROM tasks WHERE spaceId=?)`,
            [now, machineId, spaceId]
        );
        this.db.run('UPDATE task_spaces SET revision=revision+1 WHERE spaceId=?', [spaceId]);
    }

    /** Owner (a member of the Space's team) or admin: the Spaces the worker acts in for its owner. */
    setSpaceGrant(actor: BackendPrincipal, machineId: string, spaceId: unknown, granted: unknown): void {
        const machine = this.owned(actor, machineId);
        if (typeof spaceId !== 'string' || typeof granted !== 'boolean') throw new BackendError('invalid');
        // A Space the owner does not reach is not disclosed, and a grant never reaches past the owner's own access.
        if (!this.store.access.canUseSpace(spaceId, machine.ownerUserId)) throw new BackendError('not_found');
        if (granted) this.db.run('INSERT OR IGNORE INTO machine_grants VALUES (?,?)', [machineId, spaceId]);
        else
            this.db
                .transaction(() => {
                    this.db.run('DELETE FROM machine_grants WHERE machineId=? AND spaceId=?', [machineId, spaceId]);
                    this.releaseClaims(machineId, spaceId, Date.now());
                })
                .immediate();
    }

    /** The worker's `hello`: platform and capabilities as it reports them now. */
    hello(machineId: string, message: Extract<BackendWorkerMessage, { type: 'hello' }>): void {
        if (!BACKEND_MACHINE_PLATFORMS.includes(message.platform)) throw new BackendError('invalid');
        const caps = message.capabilities ?? ({} as BackendMachineCapabilities);
        const capabilities: BackendMachineCapabilities = {
            version: printable(caps.version, 'version', 80),
            ops: Array.isArray(caps.ops) ? caps.ops.filter(isOp) : [],
        };
        this.db.run('UPDATE machines SET platform=?, arch=?, capabilities=?, lastSeenAt=? WHERE id=?', [
            message.platform,
            printable(message.arch, 'arch', 40),
            JSON.stringify(capabilities),
            Date.now(),
            machineId,
        ]);
    }

    seen(machineId: string): void {
        this.db.run('UPDATE machines SET lastSeenAt=? WHERE id=?', [Date.now(), machineId]);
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

    expire(machineId: string): void {
        this.cleanup();
        // Only a request never put on a connection expires: one that was delivered may already run on the worker.
        this.db.run(
            "UPDATE machine_requests SET state='expired', updatedAt=? WHERE machineId=? AND state='pending' AND expiresAt<?",
            [Date.now(), machineId, Date.now()]
        );
    }

    /** Whether the requester may still send this request: checked on create and again before every delivery. */
    private allowed(machine: MachineRow, userId: string, op: BackendMachineOp, spaceId: string | null): string | null {
        if (!this.canUse(machine, userId)) return 'not_found';
        if (BACKEND_MACHINE_OPS[op].access === 'owner' && machine.ownerUserId !== userId) return 'forbidden';
        if (spaceId) {
            if (!this.store.access.canUseSpace(spaceId, userId)) return 'not_found';
            const granted = this.db
                .query('SELECT 1 FROM machine_grants WHERE machineId=? AND spaceId=?')
                .get(machine.id, spaceId);
            if (!granted || !this.store.access.canUseSpace(spaceId, machine.ownerUserId)) return 'forbidden';
            const space = this.db.query('SELECT archivedAt FROM spaces WHERE id=?').get(spaceId) as {
                archivedAt: number | null;
            };
            if (space.archivedAt !== null) return 'conflict';
        }
        return null;
    }

    createRequest(actor: BackendPrincipal, machineId: string, body: Record<string, unknown>): BackendMachineRequest {
        this.cleanup();
        const { machine, userId } = this.usable(actor, machineId);
        const id = printable(body.requestId, 'requestId', 300);
        if (!isOp(body.op)) throw new BackendError('invalid', 'Unknown operation');
        const op = body.op;
        const spaceId = optionalId(body.spaceId, 'spaceId');
        const chatId = optionalId(body.chatId, 'chatId');
        const runId = optionalId(body.runId, 'runId');
        const payload = JSON.stringify(body.payload ?? null);
        if (payload.length > MAX_PAYLOAD) throw new BackendError('invalid', 'The payload is too large');
        const ttl = body.ttlMs === undefined ? REQUEST_TTL : body.ttlMs;
        if (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl < 1000 || ttl > 3_600_000)
            throw new BackendError('invalid', 'ttlMs must be from 1000 to 3600000');
        return this.db
            .transaction(() => {
                const denied = this.allowed(machine, userId, op, spaceId);
                if (denied === 'not_found') throw new BackendError('not_found');
                if (denied) throw new BackendError('forbidden', 'The machine does not accept this request from you');
                const existing = this.db
                    .query('SELECT * FROM machine_requests WHERE machineId=? AND requesterUserId=? AND id=?')
                    .get(machineId, userId, id) as RequestRow | null;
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
                this.db.run(
                    `INSERT INTO machine_requests (id, machineId, requesterUserId, op, payload, spaceId, chatId, runId, state, createdAt, updatedAt, expiresAt)
                    VALUES (?,?,?,?,?,?,?,?,'pending',?,?,?)`,
                    [id, machineId, userId, op, payload, spaceId, chatId, runId, now, now, now + ttl]
                );
                return this.request(
                    this.db
                        .query('SELECT * FROM machine_requests WHERE machineId=? AND requesterUserId=? AND id=?')
                        .get(machineId, userId, id) as RequestRow
                );
            })
            .immediate();
    }

    getRequest(actor: BackendPrincipal, machineId: string, requestId: string): BackendMachineRequest {
        const userId = this.client(actor);
        this.expire(machineId);
        const row = this.db
            .query('SELECT * FROM machine_requests WHERE machineId=? AND requesterUserId=? AND id=?')
            .get(machineId, userId, requestId) as RequestRow | null;
        const machine = this.row(machineId);
        if (!row || !machine || this.allowed(machine, userId, row.op, row.spaceId))
            throw new BackendError('not_found', 'Request not found');
        return this.request(row);
    }

    /**
     * Requests to put on the worker's connection, oldest first: those never acknowledged, including ones delivered before a
     * disconnect. A request whose requester lost access fails here instead.
     */
    outgoing(machineId: string): BackendRequestEnvelope[] {
        const machine = this.row(machineId);
        if (!machine) return [];
        this.expire(machineId);
        const rows = this.db
            .query("SELECT * FROM machine_requests WHERE machineId=? AND state IN ('pending','delivered') ORDER BY seq")
            .all(machineId) as RequestRow[];
        const envelopes: BackendRequestEnvelope[] = [];
        for (const row of rows) {
            const error = this.allowed(machine, row.requesterUserId, row.op, row.spaceId) ? REVOKED : null;
            if (error) {
                this.db.run("UPDATE machine_requests SET state='failed', error=?, updatedAt=? WHERE seq=?", [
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
    withdraw(actor: BackendPrincipal, machineId: string, requestId: string): void {
        const userId = this.client(actor);
        const { changes } = this.db.run(
            "UPDATE machine_requests SET state='failed', error=?, updatedAt=? WHERE machineId=? AND requesterUserId=? AND id=? AND state='pending'",
            [WITHDRAWN, Date.now(), machineId, userId, requestId]
        );
        if (!changes)
            throw new BackendError('conflict', 'Only a command that has not reached the machine can be withdrawn');
    }

    delivered(machineId: string, wireId: string): void {
        this.db.run(
            "UPDATE machine_requests SET state='delivered', updatedAt=? WHERE seq=? AND machineId=? AND state='pending'",
            [Date.now(), Number(wireId), machineId]
        );
    }

    /** A worker acknowledgment; repeated ones change nothing, and a settled request never goes back. */
    ack(machineId: string, wireId: string, state: 'accepted' | 'rejected', reason?: string): void {
        const accepted = state === 'accepted';
        this.db.run(
            `UPDATE machine_requests SET state=?, error=?, updatedAt=? WHERE seq=? AND machineId=? AND state IN ('pending','delivered')`,
            [
                accepted ? 'accepted' : 'failed',
                accepted ? null : typeof reason === 'string' ? reason.slice(0, 500) : 'The machine refused the request',
                Date.now(),
                Number(wireId),
                machineId,
            ]
        );
    }

    /** A worker result; it settles a request once, later copies are acknowledged and dropped. */
    result(machineId: string, message: Extract<BackendWorkerMessage, { type: 'result' }>): void {
        let result: string | null = null;
        let error: string | null = null;
        if (message.ok) {
            result = JSON.stringify(message.result ?? null);
            if (result.length > MAX_RESULT) {
                result = null;
                error = 'The result is too large';
            }
        } else error = typeof message.error === 'string' ? message.error.slice(0, 2000) : 'The request failed';
        this.db.run(
            `UPDATE machine_requests SET state=?, result=?, error=?, updatedAt=? WHERE seq=? AND machineId=?
            AND state IN ('pending','delivered','accepted')`,
            [error === null ? 'completed' : 'failed', result, error, Date.now(), Number(message.id), machineId]
        );
    }
}
