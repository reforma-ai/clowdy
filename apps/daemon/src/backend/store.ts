import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';

import { ACTIVITY_JOURNAL_SCHEMA } from '../db/activity';
import { BackendAccess, spaceAccessSql } from './access';
import { BackendAttachmentQuota } from './attachmentQuota';
import { databaseNumber, SqliteBackendDatabase } from './database';
import { openBackendSqlite } from './sqlite';
import { initializeTaskRetention } from './taskRetention';

import type { BackendAttachmentQuotaOptions } from './attachmentQuota';
import type { BackendDatabase, BackendTransaction } from './database';

export { SCHEMA_VERSION } from './sqlite';

import type {
    BackendAuditAction,
    BackendAuditActor,
    BackendAuditEvent,
    BackendBrowserOrganization,
    BackendCredential,
    BackendMembership,
    BackendPrincipal,
    BackendRole,
    BackendScope,
    BackendSpace,
    BackendSpaceAccess,
    BackendTeam,
    BackendUser,
    MessageDescriptor,
} from '@clowdy/protocol';
import type { MailLocale } from './locale';

const id = () => crypto.randomUUID();
export const digest = (token: string) => createHash('sha256').update(token).digest('hex');
export type BackendErrorCode =
    | 'unauthorized'
    | 'forbidden'
    | 'invalid'
    | 'not_found'
    | 'conflict'
    | 'rate_limited'
    | 'too_large';
export class BackendError extends Error {
    constructor(
        public readonly code: BackendErrorCode,
        /** Safe to show to the caller; never contains credentials. */
        public readonly detail?: string,
        public readonly messageDescriptor?: MessageDescriptor
    ) {
        super(detail ?? code);
    }
}
export interface BackendBootstrap {
    admin: BackendCredential;
    client: BackendCredential;
    user: BackendUser;
    team: BackendTeam;
}
export const MAX_SPACE_ICON_BYTES = 512 * 1024;
const SPACE_ICON_MEDIA_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'image/svg+xml',
    'image/x-icon',
    'image/vnd.microsoft.icon',
]);

function normalizeIconMediaType(value: string | null | undefined): string {
    const type = (value ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (!SPACE_ICON_MEDIA_TYPES.has(type)) throw new BackendError('invalid', 'Unsupported icon format');
    return type === 'image/vnd.microsoft.icon' ? 'image/x-icon' : type;
}

function formatSpaceRow(
    row: BackendSpace & { personal?: boolean | number; iconUpdatedAt?: number | bigint | null }
): BackendSpace {
    return {
        id: row.id,
        teamId: row.teamId,
        name: row.name,
        archivedAt: row.archivedAt == null ? null : databaseNumber(row.archivedAt),
        ...(Boolean(row.personal) && { personal: true }),
        ...(row.iconUpdatedAt != null && { iconUpdatedAt: databaseNumber(row.iconUpdatedAt) }),
    };
}

export const nameOf = (name: string) => {
    if (typeof name !== 'string' || !name.trim() || name.length > 200) throw new BackendError('invalid');
    return name.trim();
};
/** Why a full-workspace grant ended, as its audit row records it. */
export type WorkspaceRevocationReason =
    | 'owner'
    | 'unshared'
    | 'access-removed'
    | 'membership-removed'
    | 'account-disabled'
    | 'machine-removed';
type MembershipChange = {
    role: BackendRole;
    spaceAccess?: BackendSpaceAccess;
    spaceIds?: string[];
} | null;
/** A new database, deliberately unrelated to the execution daemon's database. */
export class BackendStore {
    readonly access: BackendAccess;
    readonly attachmentQuota: BackendAttachmentQuota;
    /** Does not repair membership: a revoked membership must stay revoked. Safe inside signup transactions. */
    async ensurePersonalOrganization(tx: BackendTransaction, userId: string): Promise<string> {
        const existing = (await appOne(tx, 'SELECT "teamId" FROM personal_organizations WHERE "userId"=$1', [
            userId,
        ])) as {
            teamId: string;
        } | null;
        if (existing) return existing.teamId;
        const teamId = id();
        await tx.execute('INSERT INTO teams VALUES ($1,$2)', [teamId, 'Personal']);
        await allocateOrganizationRoute(tx, teamId);
        await tx.execute('INSERT INTO personal_organizations VALUES ($1,$2)', [userId, teamId]);
        const actor = { kind: 'client' as const, backendId: this.backendId, userId };
        await this.audit(tx, actor, 'organization.created', teamId, null, { name: 'Personal' });
        await this.setMembership(tx, { kind: 'admin', backendId: this.backendId }, teamId, userId, {
            role: 'admin',
        });
        return teamId;
    }
    private constructor(
        readonly db: BackendDatabase,
        readonly backendId: string,
        readonly directory: string,
        readonly journalActivity: boolean,
        attachmentQuota?: BackendAttachmentQuotaOptions,
        readonly upgradeBackup?: string
    ) {
        this.access = new BackendAccess();
        this.attachmentQuota = new BackendAttachmentQuota(directory, attachmentQuota);
    }
    static async open(
        database: BackendDatabase,
        options: {
            directory?: string;
            journalActivity?: boolean;
            attachmentQuota?: BackendAttachmentQuotaOptions;
            upgradeBackup?: string;
        } = {}
    ): Promise<BackendStore> {
        const backendId = await database.write(async tx => {
            const row = await appOne<{
                id: string;
            }>(tx, 'SELECT id FROM identity');
            if (row) return row.id;
            const backendId = id();
            await tx.execute('INSERT INTO identity VALUES ($1)', [backendId]);
            return backendId;
        });
        return new BackendStore(
            database,
            backendId,
            options.directory ?? '',
            options.journalActivity ?? false,
            options.attachmentQuota,
            options.upgradeBackup
        );
    }
    static async openSqlite(
        directory: string,
        options: {
            journalActivity?: boolean;
            attachmentQuota?: BackendAttachmentQuotaOptions;
        } = {}
    ): Promise<BackendStore> {
        const opened = openBackendSqlite(directory);
        if (options.journalActivity) opened.db.exec(ACTIVITY_JOURNAL_SCHEMA);
        opened.db.close();
        const database = new SqliteBackendDatabase(join(directory, 'backend.sqlite'));
        try {
            return await BackendStore.open(database, { ...options, directory, upgradeBackup: opened.upgradeBackup });
        } catch (error) {
            await database.close();
            throw error;
        }
    }
    async preferredLocale(tx: BackendTransaction, userId: string): Promise<MailLocale | undefined> {
        const row = (await appOne(tx, 'SELECT preferred_locale FROM users WHERE id=$1', [userId])) as {
            preferred_locale: MailLocale | null;
        } | null;
        return row?.preferred_locale ?? undefined;
    }
    async bootstrap(
        tx: BackendTransaction,
        persist?: (bootstrap: BackendBootstrap) => void
    ): Promise<BackendBootstrap | null> {
        if (await appOne(tx, 'SELECT id FROM users LIMIT 1')) return null;
        const admin = await this.issue(tx, { backendId: this.backendId, kind: 'admin' });
        const user = await this.createUser(tx, admin.principal, 'Local user');
        const team = await this.createTeam(tx, admin.principal, 'Personal', user.user.id);
        const bootstrap = { admin, client: user.credential, user: user.user, team };
        // Persist the local bearer credentials before committing identities. A failed write
        // rolls back bootstrap, so startup can retry without losing administrative access.
        persist?.(bootstrap);
        return bootstrap;
    }
    async issue(tx: BackendTransaction, principal: BackendPrincipal): Promise<BackendCredential> {
        const token = randomBytes(32).toString('base64url');
        await tx.execute('INSERT INTO credentials VALUES ($1,$2)', [digest(token), JSON.stringify(principal)]);
        if (principal.kind === 'client')
            await tx.execute('INSERT INTO credential_lifecycle VALUES ($1,$2,$3,NULL)', [
                digest(token),
                id(),
                principal.userId,
            ]);
        return { token, principal };
    }
    /** A disabled account's member credentials stop working at once; enabling the account restores them. */
    async authenticate(tx: BackendTransaction, token: string): Promise<BackendPrincipal> {
        const row = (await appOne(tx, 'SELECT principal FROM credentials WHERE hash=$1', [digest(token)])) as {
            principal: string;
        } | null;
        if (!row) throw new BackendError('unauthorized');
        const lifetime = (await appOne(tx, 'SELECT "expiresAt" FROM credential_lifecycle WHERE hash=$1', [
            digest(token),
        ])) as {
            expiresAt: number | null;
        } | null;
        if (lifetime?.expiresAt && lifetime.expiresAt <= Date.now()) throw new BackendError('unauthorized');
        const principal = JSON.parse(row.principal) as BackendPrincipal;
        if (principal.kind === 'client' && !(await this.isActiveUser(tx, principal.userId)))
            throw new BackendError('unauthorized');
        // A machine acts for its owner, so a disabled owner's worker credential stops too (and works again on enabling).
        if (
            principal.kind === 'worker' &&
            (await appOne(
                tx,
                'SELECT 1 FROM machines JOIN users ON users.id=machines."ownerUserId" WHERE machines.id=$1 AND users."disabledAt" IS NOT NULL',
                [principal.machineId]
            ))
        )
            throw new BackendError('unauthorized');
        return principal;
    }
    /** Stable credential identifier (`credential_lifecycle.id`) for a client bearer token, if present. */
    async credentialId(tx: BackendTransaction, token: string): Promise<string | null> {
        const row = (await appOne(tx, 'SELECT id FROM credential_lifecycle WHERE hash=$1', [digest(token)])) as {
            id: string;
        } | null;
        return row?.id ?? null;
    }
    async revokeClientTrust(tx: BackendTransaction, userId: string, id: string): Promise<void> {
        await tx.execute(
            `DELETE FROM client_trust_requests WHERE "clientId" IN (SELECT id FROM client_trust WHERE id=$1 AND "userId"=$2) OR "issuerId" IN (SELECT id FROM client_trust WHERE id=$1 AND "userId"=$2)`,
            [id, userId]
        );
        // Deleting the unique request invalidates its code. Advance the epoch only when revoking an approval.
        await tx.execute(
            `UPDATE client_trust SET "approvedAt"=NULL,epoch=epoch+1 WHERE id=$1 AND "userId"=$2 AND "approvedAt" IS NOT NULL`,
            [id, userId]
        );
    }
    async isActiveUser(tx: BackendTransaction, userId: string): Promise<boolean> {
        return !!(await appOne(tx, 'SELECT 1 FROM users WHERE id=$1 AND "disabledAt" IS NULL', [userId]));
    }
    assertAdmin(actor: BackendPrincipal): void {
        if (actor.backendId !== this.backendId || actor.kind !== 'admin') throw new BackendError('forbidden');
    }
    /** The server's administrative credential, or an active administrator of the Organization. */
    async assertTeamAdmin(tx: BackendTransaction, actor: BackendPrincipal, teamId: string): Promise<void> {
        if (actor.backendId === this.backendId && actor.kind === 'admin') return;
        if (
            actor.backendId !== this.backendId ||
            actor.kind !== 'client' ||
            !(await this.access.isAdmin(tx, teamId, actor.userId))
        )
            throw new BackendError('forbidden');
    }
    async audit(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        action: BackendAuditAction,
        teamId: string | null,
        userId: string | null,
        detail: Record<string, unknown> = {}
    ): Promise<void> {
        const who: BackendAuditActor =
            actor.kind === 'client' ? { kind: 'user', userId: actor.userId } : { kind: 'admin' };
        await tx.execute(
            'INSERT INTO audit_events (at, actor, action, "teamId", "userId", detail) VALUES ($1,$2,$3,$4,$5,$6)',
            [Date.now(), JSON.stringify(who), action, teamId, userId, JSON.stringify(detail)]
        );
    }
    async createUser(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        name: string
    ): Promise<{
        user: BackendUser;
        credential: BackendCredential;
    }> {
        this.assertAdmin(actor);
        const user = { id: id(), name: nameOf(name) };
        await tx.execute('INSERT INTO users (id, name) VALUES ($1,$2)', [user.id, user.name]);
        await this.audit(tx, actor, 'user.created', null, user.id);
        return {
            user,
            credential: await this.issue(tx, { backendId: this.backendId, kind: 'client', userId: user.id }),
        };
    }
    /** Provisions an Organization; with `adminUserId` its first administrator is added in the same write. */
    async createTeam(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        name: string,
        adminUserId?: unknown
    ): Promise<BackendTeam> {
        this.assertAdmin(actor);
        if (adminUserId !== undefined && typeof adminUserId !== 'string') throw new BackendError('invalid');
        const team = { id: id(), name: nameOf(name) };
        await tx.execute('INSERT INTO teams VALUES ($1,$2)', [team.id, team.name]);
        await allocateOrganizationRoute(tx, team.id);
        await this.audit(tx, actor, 'organization.created', team.id, null, { name: team.name });
        if (adminUserId !== undefined) await this.setMembership(tx, actor, team.id, adminUserId, { role: 'admin' });
        return team;
    }
    /** Provisions an Organization created directly by an active client account, assigning it as the first admin. */
    async createClientOrganization(
        tx: BackendTransaction,
        userId: string,
        name: unknown,
        options: { requireVerifiedEmail?: boolean; maxOwned?: number } = {}
    ): Promise<BackendBrowserOrganization> {
        const display = nameOf(name as string);
        if (!(await this.isActiveUser(tx, userId))) throw new BackendError('unauthorized');
        if (
            options.requireVerifiedEmail &&
            !(await appOne(tx, 'SELECT 1 FROM account_emails WHERE "userId"=$1', [userId]))
        ) {
            throw new BackendError('forbidden', 'Verify your email to create an organization', {
                key: 'daemon_d4eea2f86f57',
            });
        }
        if (options.maxOwned !== undefined) {
            const created = (await appOne(tx, 'SELECT count(*) AS n FROM organization_creators WHERE "userId"=$1', [
                userId,
            ])) as { n: number };
            if (created.n >= options.maxOwned) {
                throw new BackendError('conflict', "You've reached the limit of organizations you can create", {
                    key: 'daemon_0a1dcc128ffb',
                });
            }
        }
        const team = { id: id(), name: display };
        await tx.execute('INSERT INTO teams VALUES ($1,$2)', [team.id, team.name]);
        await allocateOrganizationRoute(tx, team.id);
        await tx.execute('INSERT INTO organization_creators VALUES ($1,$2,$3)', [team.id, userId, Date.now()]);
        await this.audit(
            tx,
            { kind: 'client', backendId: this.backendId, userId },
            'organization.created',
            team.id,
            null,
            {
                name: team.name,
            }
        );
        await this.setMembership(tx, { kind: 'admin', backendId: this.backendId }, team.id, userId, { role: 'admin' });
        return await this.browserOrganization(tx, team);
    }
    /** Enriches an already authorized team for browser routing; never resolves authorization IDs. */
    async browserOrganization(tx: BackendTransaction, team: BackendTeam): Promise<BackendBrowserOrganization> {
        const route = (await appOne(tx, 'SELECT "shortId" FROM organization_routes WHERE "teamId"=$1', [team.id])) as {
            shortId: string;
        } | null;
        if (!route) throw new Error('Organization route is missing');
        const personal = Boolean(await appOne(tx, 'SELECT 1 FROM personal_organizations WHERE "teamId"=$1', [team.id]));
        return { ...team, shortId: route.shortId, ...(personal && { personal: true }) };
    }
    private async userRow(
        tx: BackendTransaction,
        userId: string
    ): Promise<{
        id: string;
        name: string;
        disabledAt: number | null;
    }> {
        const row = (await appOne(tx, 'SELECT id, name, "disabledAt" FROM users WHERE id=$1', [userId])) as {
            id: string;
            name: string;
            disabledAt: number | null;
        } | null;
        if (!row) throw new BackendError('not_found');
        return row;
    }
    /**
     * Adds, changes or removes (`null`) a membership. The server administrator does all three; an Organization administrator
     * changes or removes existing memberships of that Organization only. Space access the change takes away is revoked in the same
     * write: live claims of the user's machines in those Spaces are released and the machines' grants for them removed. Every
     * Organization keeps an active administrator; the check runs inside the write lock, so concurrent changes cannot both pass it.
     */
    async setMembership(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: string,
        userId: string,
        input: MembershipChange | BackendRole
    ): Promise<void> {
        await this.assertTeamAdmin(tx, actor, teamId);
        const change = typeof input === 'string' ? { role: input } : input;
        if (change !== null) {
            if (!change || typeof change !== 'object') throw new BackendError('invalid');
            if (change.role !== 'admin' && change.role !== 'member') throw new BackendError('invalid');
            if (change.spaceAccess !== undefined && change.spaceAccess !== 'all' && change.spaceAccess !== 'selected')
                throw new BackendError('invalid');
            if (
                change.spaceIds !== undefined &&
                (!Array.isArray(change.spaceIds) ||
                    change.spaceIds.length > 1000 ||
                    change.spaceIds.some(spaceId => typeof spaceId !== 'string'))
            )
                throw new BackendError('invalid');
            if (change.spaceIds !== undefined && change.spaceAccess !== 'selected')
                throw new BackendError('invalid', 'spaceIds go with selected Space access', {
                    key: 'daemon_11d3a0f80250',
                });
        }
        if (!(await appOne(tx, 'SELECT id FROM teams WHERE id=$1', [teamId]))) throw new BackendError('not_found');
        const current = (await appOne(
            tx,
            'SELECT role, "spaceAccess" FROM memberships WHERE "teamId"=$1 AND "userId"=$2',
            [teamId, userId]
        )) as {
            role: BackendRole;
            spaceAccess: BackendSpaceAccess;
        } | null;
        if (!current && actor.kind !== 'admin')
            throw new BackendError('forbidden', 'Only the server administrator adds people for now', {
                key: 'daemon_dcc89f5c24e1',
            });
        // Check the scoped target first: Organization administrators cannot probe unrelated account IDs.
        await this.userRow(tx, userId);
        if (!current && change === null) return;
        const before = await this.access.spaceIdsIn(tx, teamId, userId);
        const losesAdmin = current?.role === 'admin' && change?.role !== 'admin';
        if (
            losesAdmin &&
            (await this.access.isAdmin(tx, teamId, userId)) &&
            (await this.access.activeAdmins(tx, teamId)) <= 1
        )
            throw new BackendError('conflict', 'An Organization keeps at least one administrator', {
                key: 'daemon_4015ed59f45b',
            });
        if (change === null) {
            // Full trust in this Organization ends both ways: grants the user held, and grants on the user's machines.
            await this.revokeWorkspaceGrants(
                tx,
                actor,
                'membership-removed',
                'g."teamId"=$1 AND (g."userId"=$2 OR m."ownerUserId"=$3)',
                [teamId, userId, userId]
            );
            await tx.execute('DELETE FROM memberships WHERE "teamId"=$1 AND "userId"=$2', [teamId, userId]);
            // The user's machines stop being shared with the Organization, and the user loses its machines.
            await tx.execute('UPDATE machines SET "teamId"=NULL, restricted=0 WHERE "ownerUserId"=$1 AND "teamId"=$2', [
                userId,
                teamId,
            ]);
            await tx.execute(
                'DELETE FROM machine_users WHERE "userId"=$1 AND "machineId" IN (SELECT id FROM machines WHERE "teamId"=$2)',
                [userId, teamId]
            );
            await this.audit(tx, actor, 'membership.removed', teamId, userId, { role: current!.role });
        } else {
            const spaceAccess = change.role === 'admin' ? 'all' : (change.spaceAccess ?? current?.spaceAccess ?? 'all');
            await tx.execute(
                'INSERT INTO memberships ("teamId", "userId", role, "spaceAccess") VALUES ($1,$2,$3,$4) ON CONFLICT("teamId","userId") DO UPDATE SET role=excluded.role, "spaceAccess"=excluded."spaceAccess"',
                [teamId, userId, change.role, spaceAccess]
            );
            if (spaceAccess === 'all' || change.spaceIds !== undefined)
                await tx.execute('DELETE FROM membership_spaces WHERE "teamId"=$1 AND "userId"=$2', [teamId, userId]);
            for (const spaceId of spaceAccess === 'selected' ? new Set(change.spaceIds ?? []) : []) {
                if (!(await appOne(tx, 'SELECT 1 FROM spaces WHERE id=$1 AND "teamId"=$2', [spaceId, teamId])))
                    throw new BackendError('invalid', 'Every selected Space belongs to the Organization', {
                        key: 'daemon_e7f28c02db42',
                    });
                await tx.execute('INSERT INTO membership_spaces VALUES ($1,$2,$3)', [teamId, userId, spaceId]);
            }
            await this.audit(tx, actor, 'membership.set', teamId, userId, {
                role: change.role,
                spaceAccess,
                ...(spaceAccess === 'selected' && {
                    spaceIds: (
                        (await appAll(
                            tx,
                            'SELECT "spaceId" FROM membership_spaces WHERE "teamId"=$1 AND "userId"=$2 ORDER BY "spaceId"',
                            [teamId, userId]
                        )) as {
                            spaceId: string;
                        }[]
                    ).map(row => row.spaceId),
                }),
                ...(current && { previous: current }),
            });
        }
        const after = await this.access.spaceIdsIn(tx, teamId, userId);
        await this.revokeSpaces(
            tx,
            userId,
            [...before].filter(spaceId => !after.has(spaceId))
        );
        // Clients re-read boards and assignee lists when the revision moves.
        await tx.execute(
            'UPDATE task_spaces SET revision=revision+1 WHERE "spaceId" IN (SELECT id FROM spaces WHERE "teamId"=$1)',
            [teamId]
        );
    }
    /**
     * Deletes the full-workspace grants that `where` selects (an internal SQL condition over `machine_workspace_grants g` joined
     * with `machines m`), with one audit row each. A deleted grant is gone for good: restoring the access that ended it restores no
     * grant. Returns the affected machine IDs, so live workspace sessions there can be closed once they exist.
     */
    async revokeWorkspaceGrants(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        reason: WorkspaceRevocationReason,
        where: string,
        params: string[]
    ): Promise<string[]> {
        const grants = (await appAll(
            tx,
            `SELECT g."machineId", g."userId", g."teamId" FROM machine_workspace_grants g JOIN machines m ON m.id=g."machineId"
                WHERE ${where} ORDER BY g."machineId", g."userId"`,
            [...params]
        )) as {
            machineId: string;
            userId: string;
            teamId: string;
        }[];
        for (const grant of grants) {
            await tx.execute('DELETE FROM machine_workspace_grants WHERE "machineId"=$1 AND "userId"=$2', [
                grant.machineId,
                grant.userId,
            ]);
            await this.audit(tx, actor, 'machine.workspace-revoked', grant.teamId, grant.userId, {
                machineId: grant.machineId,
                reason,
            });
        }
        return [...new Set(grants.map(grant => grant.machineId))];
    }
    /** The user's machines stop acting in Spaces the user no longer reaches: live claims are released, grants removed. */
    private async revokeSpaces(
        tx: BackendTransaction,
        userId: string,
        spaceIds: string[],
        keepGrants = false
    ): Promise<void> {
        for (const spaceId of spaceIds) {
            await tx.execute(
                `UPDATE task_claims SET state='released', reason='Machine access revoked', "updatedAt"=$1 WHERE state IN ('pending','accepted')
                AND "machineId" IN (SELECT id FROM machines WHERE "ownerUserId"=$2)
                AND "taskId" IN (SELECT id FROM tasks WHERE "spaceId"=$3)`,
                [Date.now(), userId, spaceId]
            );
            if (!keepGrants)
                await tx.execute(
                    'DELETE FROM machine_grants WHERE "spaceId"=$1 AND "machineId" IN (SELECT id FROM machines WHERE "ownerUserId"=$2)',
                    [spaceId, userId]
                );
            await tx.execute('UPDATE task_spaces SET revision=revision+1 WHERE "spaceId"=$1', [spaceId]);
        }
    }
    /**
     * Server administrator: disables an account (its member credentials stop at once and it reaches no Organization; history and
     * memberships stay) or enables it again. Machine Space grants are kept for a re-enabled account; live claims are released.
     * Full-workspace grants the account held, and those on its machines, are deleted and not restored by enabling it.
     */
    async setUserDisabled(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        userId: string,
        disabled: unknown
    ): Promise<BackendUser> {
        this.assertAdmin(actor);
        if (typeof disabled !== 'boolean') throw new BackendError('invalid');
        const row = await this.userRow(tx, userId);
        if ((row.disabledAt !== null) === disabled) return this.userView(row);
        if (disabled) {
            const teams = (await appAll(tx, 'SELECT "teamId" FROM memberships WHERE "userId"=$1 AND role=\'admin\'', [
                userId,
            ])) as {
                teamId: string;
            }[];
            if (
                (await Promise.all(teams.map(({ teamId }) => this.access.activeAdmins(tx, teamId)))).some(
                    count => count <= 1
                )
            )
                throw new BackendError('conflict', 'An Organization keeps at least one administrator', {
                    key: 'daemon_4015ed59f45b',
                });
            const spaces = (await this.access.spacesOf(tx, userId)).map(space => space.id);
            await tx.execute('UPDATE users SET "disabledAt"=$1 WHERE id=$2', [Date.now(), userId]);
            await this.revokeSpaces(tx, userId, spaces, true);
            // Unlike scoped grants, full workspace trust does not wait for the account to come back.
            await this.revokeWorkspaceGrants(tx, actor, 'account-disabled', 'g."userId"=$1 OR m."ownerUserId"=$2', [
                userId,
                userId,
            ]);
        } else {
            await tx.execute('UPDATE users SET "disabledAt"=NULL WHERE id=$1', [userId]);
            await tx.execute(
                'UPDATE task_spaces SET revision=revision+1 WHERE "spaceId" IN (SELECT spaces.id FROM spaces JOIN memberships ON memberships."teamId"=spaces."teamId" WHERE memberships."userId"=$1)',
                [userId]
            );
        }
        await this.audit(
            tx,
            actor,
            disabled ? 'user.disabled' : 'user.enabled',
            null,
            userId,
            await this.teamsOf(tx, userId)
        );
        return this.userView(await this.userRow(tx, userId));
    }
    /** Server administrator, for recovery: every member credential of the account is revoked and a new one returned once. */
    async resetCredential(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        userId: string
    ): Promise<{
        credential: BackendCredential;
    }> {
        this.assertAdmin(actor);
        await this.userRow(tx, userId);
        await tx.execute(
            tx.dialect === 'postgres'
                ? `DELETE FROM credentials WHERE principal::jsonb->>'kind'='client' AND principal::jsonb->>'userId'=$1`
                : `DELETE FROM credentials WHERE json_extract(principal,'$.kind')='client' AND json_extract(principal,'$.userId')=$1`,
            [userId]
        );
        await tx.execute('DELETE FROM browser_sessions WHERE "userId"=$1', [userId]);
        await tx.execute('DELETE FROM desktop_authorizations WHERE "userId"=$1 OR "grantUserId"=$2', [userId, userId]);
        await this.audit(tx, actor, 'credential.reset', null, userId, await this.teamsOf(tx, userId));
        return { credential: await this.issue(tx, { backendId: this.backendId, kind: 'client', userId }) };
    }
    /** Account-level audit rows name the account's Organizations, so their administrators see them too. */
    private async teamsOf(
        tx: BackendTransaction,
        userId: string
    ): Promise<{
        teamIds: string[];
    }> {
        return {
            teamIds: (
                (await appAll(tx, 'SELECT "teamId" FROM memberships WHERE "userId"=$1 ORDER BY "teamId"', [
                    userId,
                ])) as {
                    teamId: string;
                }[]
            ).map(row => row.teamId),
        };
    }
    private userView(row: { id: string; name: string; disabledAt: number | null }): BackendUser {
        return { id: row.id, name: row.name, ...(row.disabledAt !== null && { disabled: true }) };
    }
    /** Organization-level membership: a precondition of Space access, not Space access itself (see `access`). */
    async isMember(tx: BackendTransaction, teamId: string, userId: string): Promise<boolean> {
        return await this.access.isMember(tx, teamId, userId);
    }
    async assertTeam(tx: BackendTransaction, actor: BackendPrincipal, teamId: string): Promise<void> {
        if (
            actor.backendId !== this.backendId ||
            actor.kind !== 'client' ||
            !(await this.access.isMember(tx, teamId, actor.userId))
        )
            throw new BackendError('forbidden');
    }
    async users(tx: BackendTransaction, actor: BackendPrincipal, teamId?: string): Promise<BackendUser[]> {
        if (teamId) {
            await this.assertTeam(tx, actor, teamId);
            const userId = (
                actor as {
                    userId: string;
                }
            ).userId;
            // An administrator sees every active member. Anyone else sees themself and the people who share at least one Space
            // they reach, so a Selected Spaces member learns nothing of the rest of the Organization.
            if (await this.access.isAdmin(tx, teamId, userId))
                return (await appAll(
                    tx,
                    'SELECT users.id, users.name FROM users JOIN memberships ON users.id=memberships."userId" WHERE "teamId"=$1 AND users."disabledAt" IS NULL ORDER BY users.id',
                    [teamId]
                )) as BackendUser[];
            return (await appAll(
                tx,
                `SELECT users.id, users.name FROM users JOIN memberships ON users.id=memberships."userId"
                    WHERE memberships."teamId"=$1 AND users."disabledAt" IS NULL AND (users.id=$2 OR EXISTS (
                        SELECT 1 FROM spaces WHERE spaces."teamId"=$1
                        AND ${spaceAccessSql('$2', 'spaces.id', 'spaces."teamId"')}
                        AND ${spaceAccessSql('users.id', 'spaces.id', 'spaces."teamId"')}))
                    ORDER BY users.id`,
                [teamId, userId]
            )) as BackendUser[];
        }
        this.assertAdmin(actor);
        return (
            (await appAll(tx, 'SELECT id, name, "disabledAt" FROM users ORDER BY id')) as {
                id: string;
                name: string;
                disabledAt: number | null;
            }[]
        ).map(row => this.userView(row));
    }
    async teams(tx: BackendTransaction, actor: BackendPrincipal): Promise<BackendTeam[]> {
        if (actor.backendId !== this.backendId) throw new BackendError('forbidden');
        if (actor.kind === 'admin') return (await appAll(tx, 'SELECT * FROM teams ORDER BY id')) as BackendTeam[];
        if (actor.kind !== 'client') throw new BackendError('forbidden');
        return (await appAll(
            tx,
            'SELECT teams.id, teams.name, memberships.role FROM teams JOIN memberships ON memberships."teamId"=teams.id WHERE memberships."userId"=$1 ORDER BY teams.id',
            [actor.userId]
        )) as BackendTeam[];
    }
    async memberships(tx: BackendTransaction, actor: BackendPrincipal, teamId: string): Promise<BackendMembership[]> {
        await this.assertTeamAdmin(tx, actor, teamId);
        const grants = (await appAll(
            tx,
            'SELECT "userId", "spaceId" FROM membership_spaces WHERE "teamId"=$1 ORDER BY "spaceId"',
            [teamId]
        )) as {
            userId: string;
            spaceId: string;
        }[];
        return (
            (await appAll(
                tx,
                'SELECT "teamId", "userId", role, "spaceAccess" FROM memberships WHERE "teamId"=$1 ORDER BY "userId"',
                [teamId]
            )) as BackendMembership[]
        ).map(membership =>
            membership.spaceAccess === 'selected'
                ? {
                      ...membership,
                      spaceIds: grants.filter(grant => grant.userId === membership.userId).map(grant => grant.spaceId),
                  }
                : membership
        );
    }
    /** Server administrator: every event, or one Organization's; an Organization administrator: that Organization's. */
    async auditEvents(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        options: {
            teamId?: string | null;
            after?: string | null;
            limit?: string | null;
        }
    ): Promise<{
        events: BackendAuditEvent[];
        nextAfter: number | null;
    }> {
        if (options.teamId) await this.assertTeamAdmin(tx, actor, options.teamId);
        else this.assertAdmin(actor);
        const after = options.after ? Number(options.after) : 0;
        const limit = options.limit ? Number(options.limit) : 100;
        if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500)
            throw new BackendError('invalid');
        const rows = (await appAll(
            tx,
            // An Organization's events, and account events that name it among the account's Organizations.
            `SELECT * FROM audit_events WHERE seq>$1 ${options.teamId ? (tx.dialect === 'postgres' ? `AND ("teamId"=$3 OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(detail::jsonb->'teamIds')='array' THEN detail::jsonb->'teamIds' ELSE '[]'::jsonb END) AS account_team(value) WHERE value=$3))` : `AND ("teamId"=$3 OR EXISTS (SELECT 1 FROM json_each(audit_events.detail,'$.teamIds') WHERE value=$3))`) : ''} ORDER BY seq LIMIT $2`,
            [...(options.teamId ? [after, limit, options.teamId] : [after, limit])]
        )) as {
            seq: number;
            at: number;
            actor: string;
            action: BackendAuditAction;
            teamId: string | null;
            userId: string | null;
            detail: string;
        }[];
        return {
            events: rows.map(row => {
                const detail = JSON.parse(row.detail) as Record<string, unknown>;
                // An Organization's reader learns only its own ID from an account event, not the account's other Organizations.
                if (options.teamId && Array.isArray(detail.teamIds)) detail.teamIds = [options.teamId];
                return { ...row, actor: JSON.parse(row.actor), detail };
            }),
            nextAfter: rows.length === limit ? rows[rows.length - 1]!.seq : null,
        };
    }
    /**
     * The Space a client may use or a granted worker may act in. A worker acts for its owner, who must still reach the Space
     * under the access policy: a grant never widens it.
     */
    async spaceFor(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string
    ): Promise<{
        space: BackendSpace;
        machine?: {
            id: string;
            ownerUserId: string;
        };
    }> {
        if (actor.backendId !== this.backendId) throw new BackendError('forbidden');
        if (actor.kind === 'client') {
            const space = (await appOne(
                tx,
                `SELECT spaces.id, spaces."teamId", spaces.name, spaces."archivedAt",
                    (ps."spaceId" IS NOT NULL) AS personal,
                    si."updatedAt" AS "iconUpdatedAt"
                 FROM spaces
                 LEFT JOIN personal_spaces ps ON ps."spaceId"=spaces.id AND ps."userId"=$2
                 LEFT JOIN space_icons si ON si."spaceId"=spaces.id
                 WHERE spaces.id=$1`,
                [spaceId, actor.userId]
            )) as (BackendSpace & { personal?: boolean | number; iconUpdatedAt?: number | bigint | null }) | null;
            if (!space) throw new BackendError('not_found');
            if (!(await this.access.canUseSpace(tx, spaceId, actor.userId))) throw new BackendError('forbidden');
            return { space: formatSpaceRow(space) };
        }
        const space = (await appOne(
            tx,
            `SELECT spaces.id, spaces."teamId", spaces.name, spaces."archivedAt",
                si."updatedAt" AS "iconUpdatedAt"
             FROM spaces
             LEFT JOIN space_icons si ON si."spaceId"=spaces.id
             WHERE spaces.id=$1`,
            [spaceId]
        )) as (BackendSpace & { iconUpdatedAt?: number | bigint | null }) | null;
        if (!space) throw new BackendError('not_found');
        if (actor.kind !== 'worker') throw new BackendError('forbidden');
        const machine = (await appOne(
            tx,
            `SELECT machines.id, machines."ownerUserId" FROM machines
                JOIN machine_grants ON machine_grants."machineId"=machines.id AND machine_grants."spaceId"=$1
                WHERE machines.id=$2 AND machines."revokedAt" IS NULL`,
            [spaceId, actor.machineId]
        )) as {
            id: string;
            ownerUserId: string;
        } | null;
        if (!machine || !(await this.access.canUseSpace(tx, spaceId, machine.ownerUserId)))
            throw new BackendError('forbidden');
        return { space: formatSpaceRow(space), machine };
    }
    /** The Spaces the client reaches, in every Organization. */
    async spaces(tx: BackendTransaction, actor: BackendPrincipal, includeArchived = false): Promise<BackendSpace[]> {
        if (actor.backendId !== this.backendId || actor.kind !== 'client') throw new BackendError('forbidden');
        return (await this.access.spacesOf(tx, actor.userId)).filter(space => includeArchived || !space.archivedAt);
    }
    /** Organization administrators make shared Spaces; members with All Spaces reach them at once. */
    async createSpace(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: string,
        name: string,
        options?: { personal?: boolean; transferSource?: BackendScope }
    ): Promise<BackendSpace> {
        if (actor.backendId !== this.backendId || actor.kind !== 'client') throw new BackendError('forbidden');
        await this.assertTeamAdmin(tx, actor, teamId);
        const source = options?.transferSource;
        const transfer = source && JSON.stringify([teamId, source.backendId, source.spaceId]);
        if (transfer) {
            const saved = await tx.one<{ value: string }>(
                'SELECT value FROM scoped_settings WHERE scope=$1 AND "subjectId"=$2',
                ['space-transfer', transfer]
            );
            if (saved) {
                const space = await appOne<Pick<BackendSpace, 'id' | 'teamId' | 'archivedAt'>>(
                    tx,
                    'SELECT id,"teamId","archivedAt" FROM spaces WHERE id=$1',
                    [saved.value]
                );
                if (!space || space.teamId !== teamId || space.archivedAt !== null)
                    throw new BackendError('conflict', 'The destination for this Space transfer is no longer active');
                return this.space(tx, actor, space.id);
            }
        }
        if (options?.personal) {
            const personalOrg = (await appOne(tx, 'SELECT "teamId" FROM personal_organizations WHERE "userId"=$1', [
                actor.userId,
            ])) as { teamId: string } | null;
            if (personalOrg) {
                if (personalOrg.teamId !== teamId)
                    throw new BackendError('invalid', 'Personal Space must belong to your Personal organization');
            } else {
                const team = (await appOne(tx, 'SELECT id, name FROM teams WHERE id=$1', [teamId])) as {
                    id: string;
                    name: string;
                } | null;
                const userCreated = Boolean(
                    await appOne(tx, 'SELECT 1 FROM organization_creators WHERE "teamId"=$1', [teamId])
                );
                const ownedByOther = Boolean(
                    await appOne(tx, 'SELECT 1 FROM personal_organizations WHERE "teamId"=$1', [teamId])
                );
                if (!team || team.name !== 'Personal' || userCreated || ownedByOther)
                    throw new BackendError('invalid', 'Personal Space must belong to your Personal organization');
                await tx.execute('INSERT INTO personal_organizations VALUES ($1,$2)', [actor.userId, teamId]);
            }
            const existingCanonical = (await appOne(tx, 'SELECT "spaceId" FROM personal_spaces WHERE "userId"=$1', [
                actor.userId,
            ])) as { spaceId: string } | null;
            if (existingCanonical) {
                const existingSpace = (await appOne(tx, 'SELECT id, "archivedAt" FROM spaces WHERE id=$1', [
                    existingCanonical.spaceId,
                ])) as { id: string; archivedAt: number | null } | null;
                if (existingSpace) {
                    if (existingSpace.archivedAt !== null) {
                        await tx.execute('UPDATE spaces SET "archivedAt"=NULL WHERE id=$1', [existingSpace.id]);
                    }
                    return await this.space(tx, actor, existingSpace.id);
                }
            }
            const legacyPersonal = (await appOne(
                tx,
                'SELECT id FROM spaces WHERE "teamId"=$1 AND name=\'Personal\' AND "archivedAt" IS NULL ORDER BY id LIMIT 1',
                [teamId]
            )) as { id: string } | null;
            if (legacyPersonal) {
                const claimed = (await appOne(tx, 'SELECT "userId" FROM personal_spaces WHERE "spaceId"=$1', [
                    legacyPersonal.id,
                ])) as { userId: string } | null;
                if (!claimed) {
                    await tx.execute('INSERT INTO personal_spaces ("userId", "spaceId") VALUES ($1,$2)', [
                        actor.userId,
                        legacyPersonal.id,
                    ]);
                    return await this.space(tx, actor, legacyPersonal.id);
                }
                if (claimed.userId === actor.userId) {
                    return await this.space(tx, actor, legacyPersonal.id);
                }
            }
        }
        const space: BackendSpace = {
            id: id(),
            teamId,
            name: nameOf(name),
            archivedAt: null,
            ...(options?.personal && { personal: true }),
        };
        await tx.execute('INSERT INTO spaces (id,"teamId",name) VALUES ($1,$2,$3)', [space.id, teamId, space.name]);
        await initializeTaskRetention(tx, space.id);
        if (transfer)
            await tx.execute('INSERT INTO scoped_settings (scope,"subjectId",value,revision) VALUES ($1,$2,$3,1)', [
                'space-transfer',
                transfer,
                space.id,
            ]);
        if (options?.personal) {
            await tx.execute('INSERT INTO personal_spaces ("userId","spaceId") VALUES ($1,$2)', [
                actor.userId,
                space.id,
            ]);
        }
        await this.audit(tx, actor, 'space.created', teamId, null, {
            spaceId: space.id,
            ...(options?.personal && { personal: true }),
        });
        return space;
    }
    /** Archive freezes new work, retaining records and validated tails of work already dispatched. */
    async assertSpaceWritable(tx: BackendTransaction, spaceId: string): Promise<void> {
        const row = (await appOne(tx, 'SELECT "archivedAt" FROM spaces WHERE id=$1', [spaceId])) as {
            archivedAt: number | null;
        } | null;
        if (!row) throw new BackendError('not_found');
        if (row.archivedAt !== null)
            throw new BackendError('conflict', 'Restore this Space before making changes', {
                key: 'daemon_ccb646c87b14',
            });
    }
    async updateSpace(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: string,
        spaceId: string,
        changes: Record<string, unknown>
    ): Promise<BackendSpace> {
        await this.assertTeamAdmin(tx, actor, teamId);
        const space = await this.space(tx, actor, spaceId);
        if (space.teamId !== teamId) throw new BackendError('forbidden');
        if (
            Object.keys(changes).some(key => !['name', 'archived', 'targetTeamId'].includes(key)) ||
            !Object.keys(changes).length
        )
            throw new BackendError('invalid');
        if (changes.archived !== undefined && typeof changes.archived !== 'boolean') throw new BackendError('invalid');
        if (changes.targetTeamId !== undefined && (typeof changes.targetTeamId !== 'string' || !changes.targetTeamId))
            throw new BackendError('invalid');

        let nextTeamId = space.teamId;
        if (typeof changes.targetTeamId === 'string' && changes.targetTeamId !== space.teamId) {
            const isPersonal = Boolean(await appOne(tx, 'SELECT 1 FROM personal_spaces WHERE "spaceId"=$1', [spaceId]));
            if (isPersonal)
                throw new BackendError('conflict', 'Your Personal Space stays in your Personal organization');
            await this.assertTeamAdmin(tx, actor, changes.targetTeamId);
            await this.attachmentQuota.checkSpaceMove(tx, spaceId, changes.targetTeamId);
            nextTeamId = changes.targetTeamId;
        }

        const name = changes.name === undefined ? space.name : nameOf(changes.name as string);
        const archivedAt =
            changes.archived === undefined
                ? (space.archivedAt ?? null)
                : changes.archived
                  ? (space.archivedAt ?? Date.now())
                  : null;
        await tx.execute('UPDATE spaces SET "teamId"=$1, name=$2, "archivedAt"=$3 WHERE id=$4', [
            nextTeamId,
            name,
            archivedAt,
            spaceId,
        ]);
        if (nextTeamId !== space.teamId) {
            await tx.execute('DELETE FROM membership_spaces WHERE "spaceId"=$1', [spaceId]);
            await tx.execute(
                `DELETE FROM github_authorizations WHERE ${tx.dialect === 'postgres' ? "value::jsonb->>'spaceId'" : "json_extract(value,'$.spaceId')"}=$1`,
                [spaceId]
            );
            await tx.execute('DELETE FROM github_grants WHERE "spaceId"=$1', [spaceId]);
            const pendingInvites = await appAll<{ id: string; spaceIds: string }>(
                tx,
                'SELECT id, "spaceIds" FROM invitations WHERE "teamId"=$1 AND state=\'pending\' AND "spaceAccess"=\'selected\'',
                [space.teamId]
            );
            for (const invite of pendingInvites) {
                const currentIds = JSON.parse(invite.spaceIds) as string[];
                if (!currentIds.includes(spaceId)) continue;
                const filtered = currentIds.filter(candidate => candidate !== spaceId);
                await tx.execute('UPDATE invitations SET "spaceIds"=$1 WHERE id=$2', [
                    JSON.stringify(filtered),
                    invite.id,
                ]);
            }
            const grants = await appAll<{ machineId: string; ownerUserId: string }>(
                tx,
                'SELECT mg."machineId", m."ownerUserId" FROM machine_grants mg JOIN machines m ON m.id=mg."machineId" WHERE mg."spaceId"=$1',
                [spaceId]
            );
            const now = Date.now();
            for (const grant of grants) {
                if (await this.access.canUseSpace(tx, spaceId, grant.ownerUserId)) continue;
                await tx.execute('DELETE FROM machine_grants WHERE "machineId"=$1 AND "spaceId"=$2', [
                    grant.machineId,
                    spaceId,
                ]);
                await tx.execute(
                    'UPDATE task_claims SET state=\'released\', reason=\'Space moved to another Organization\', "updatedAt"=$1 WHERE "machineId"=$2 AND state IN (\'pending\',\'accepted\') AND "taskId" IN (SELECT id FROM tasks WHERE "spaceId"=$3)',
                    [now, grant.machineId, spaceId]
                );
            }
            await tx.execute('UPDATE task_spaces SET revision=revision+1 WHERE "spaceId"=$1', [spaceId]);
            await this.audit(tx, actor, 'space.moved', nextTeamId, null, {
                spaceId,
                fromTeamId: space.teamId,
                toTeamId: nextTeamId,
            });
        }
        if (changes.name !== undefined || changes.archived !== undefined) {
            await this.audit(tx, actor, 'space.updated', nextTeamId, null, { spaceId, name, archivedAt });
        }
        return await this.space(tx, actor, spaceId);
    }
    async spaceIcon(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string
    ): Promise<{ bytes: Uint8Array; mediaType: string; updatedAt: number } | null> {
        await this.spaceFor(tx, actor, spaceId);
        const row = (await appOne(tx, 'SELECT icon, "updatedAt" FROM space_icons WHERE "spaceId"=$1', [spaceId])) as {
            icon: string;
            updatedAt: number | bigint;
        } | null;
        if (!row) return null;
        const match = /^data:([^;]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(row.icon);
        if (!match) return null;
        return {
            mediaType: normalizeIconMediaType(match[1]),
            bytes: Buffer.from(match[2]!, 'base64'),
            updatedAt: databaseNumber(row.updatedAt),
        };
    }
    async setSpaceIcon(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        input: { bytes: Uint8Array; mediaType: string | null | undefined }
    ): Promise<{ iconUpdatedAt: number }> {
        const space = await this.space(tx, actor, spaceId);
        await this.assertTeamAdmin(tx, actor, space.teamId);
        const isPersonal = Boolean(await appOne(tx, 'SELECT 1 FROM personal_spaces WHERE "spaceId"=$1', [spaceId]));
        if (isPersonal) throw new BackendError('conflict', 'Personal Space uses the home icon');
        if (input.bytes.length === 0) throw new BackendError('invalid', 'Space icon cannot be empty');
        if (input.bytes.length > MAX_SPACE_ICON_BYTES) throw new BackendError('too_large');
        const mediaType = normalizeIconMediaType(input.mediaType);
        const dataUrl = `data:${mediaType};base64,${Buffer.from(input.bytes).toString('base64')}`;
        const updatedAt = Date.now();
        await tx.execute(
            'INSERT INTO space_icons ("spaceId", icon, "updatedAt") VALUES ($1,$2,$3) ON CONFLICT("spaceId") DO UPDATE SET icon=excluded.icon, "updatedAt"=excluded."updatedAt"',
            [spaceId, dataUrl, updatedAt]
        );
        return { iconUpdatedAt: updatedAt };
    }
    async clearSpaceIcon(tx: BackendTransaction, actor: BackendPrincipal, spaceId: string): Promise<void> {
        const space = await this.space(tx, actor, spaceId);
        await this.assertTeamAdmin(tx, actor, space.teamId);
        const isPersonal = Boolean(await appOne(tx, 'SELECT 1 FROM personal_spaces WHERE "spaceId"=$1', [spaceId]));
        if (isPersonal) throw new BackendError('conflict', 'Personal Space uses the home icon');
        await tx.execute('DELETE FROM space_icons WHERE "spaceId"=$1', [spaceId]);
    }
    async space(tx: BackendTransaction, actor: BackendPrincipal, spaceId: string): Promise<BackendSpace> {
        if (actor.kind !== 'client') throw new BackendError('forbidden');
        return (await this.spaceFor(tx, actor, spaceId)).space;
    }
    async close(): Promise<void> {
        await this.db.close();
    }
}
/** Storage retains int64 exactly; application rows use only checked safe numbers. */
function applicationRow<Row>(row: Row): Row {
    if (row === null) return row;
    return Object.fromEntries(
        Object.entries(row as Record<string, unknown>).map(([key, value]) => [
            key,
            typeof value === 'bigint' ? databaseNumber(value) : value,
        ])
    ) as Row;
}
async function appOne<Row = Record<string, unknown>>(
    tx: BackendTransaction,
    query: string,
    bindings?: readonly import('./database').DatabaseBinding[]
): Promise<Row | null> {
    return applicationRow(await tx.one<Row>(query, bindings));
}
async function appAll<Row = Record<string, unknown>>(
    tx: BackendTransaction,
    query: string,
    bindings?: readonly import('./database').DatabaseBinding[]
): Promise<Row[]> {
    return (await tx.all<Row>(query, bindings)).map(applicationRow);
}
export async function allocateOrganizationRoute(tx: BackendTransaction, teamId: string): Promise<void> {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
    for (let attempt = 0; attempt < 100; attempt++) {
        let shortId = '';
        while (shortId.length < 6) {
            for (const byte of randomBytes(12)) {
                if (byte < 252) shortId += alphabet[byte % 36];
                if (shortId.length === 6) break;
            }
        }
        if (
            (await tx.execute(
                'INSERT INTO organization_routes ("teamId","shortId") VALUES ($1,$2) ON CONFLICT("shortId") DO NOTHING',
                [teamId, shortId]
            )) === 1
        )
            return;
    }
    throw new Error('Could not allocate a unique organization route');
}
