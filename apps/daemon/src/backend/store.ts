import { join } from 'node:path';

import { BackendAccess } from './access';
import { BackendAttachmentQuota } from './attachmentQuota';
import { queryOne, SqliteBackendDatabase } from './database';
import { BackendResourceAccess } from './resourceAccess';
import { openBackendSqlite } from './sqlite';
import { queryAuditEvents, recordAuditEvent } from './store/audit';
import {
    assertAdminPrincipal,
    assertTeamAdminPrincipal,
    assertTeamMemberPrincipal,
    authenticateCredential,
    credentialLifecycleId,
    issueCredential,
    revokeClientTrustEntry,
} from './store/credentials';
import { deleteSpaceRecord } from './store/deleteSpace';
import { deleteOrganizationIcon, readOrganizationIcon, writeOrganizationIcon } from './store/organizationIcons';
import {
    createClientOrganization,
    createTeamOrganization,
    enrichBrowserOrganization,
    ensurePersonalOrganization,
    listMemberships,
    listTeams,
    type MembershipChange,
    renameOrganization,
    setTeamMembership,
} from './store/organizations';
import { deleteSpaceIcon, readSpaceIcon, writeSpaceIcon } from './store/spaceIcons';
import { saveSpaceOrder } from './store/spaceOrder';
import {
    assertSpaceExists,
    createSpaceRecord,
    listAccessibleSpaces,
    readSpace,
    resolveSpaceFor,
    updateSpaceRecord,
} from './store/spaces';
import {
    createUserAccount,
    isActiveUser,
    listUsers,
    preferredUserLocale,
    resetUserCredential,
    setUserDisabledState,
} from './store/users';
import { BackendTextQuota } from './textQuota';

import type {
    BackendAuditAction,
    BackendAuditEvent,
    BackendBrowserOrganization,
    BackendCredential,
    BackendMembership,
    BackendPrincipal,
    BackendRole,
    BackendScope,
    BackendSpace,
    BackendSpaceOrderInput,
    BackendTeam,
    BackendUser,
} from '@clowdy/protocol';
import type { BackendAttachmentQuotaOptions } from './attachmentQuota';
import type { BackendDatabase, BackendTransaction } from './database';
import type { MailLocale } from './locale';

export interface BackendBootstrap {
    admin: BackendCredential;
    client: BackendCredential;
    user: BackendUser;
    team: BackendTeam;
}

/** What one Organization may store and how many machines one account may have; nothing is limited without them. */
export interface BackendStoreLimits {
    attachmentQuota?: BackendAttachmentQuotaOptions;
    textLimitBytes?: number | null;
    machineLimit?: number | null;
}

/** A new database, deliberately unrelated to the execution daemon's database. */
export class BackendStore {
    readonly access: BackendAccess;
    readonly resourceAccess: BackendResourceAccess;
    readonly attachmentQuota: BackendAttachmentQuota;
    readonly textQuota: BackendTextQuota;
    readonly machineLimit: number | null;

    private constructor(
        readonly db: BackendDatabase,
        readonly backendId: string,
        readonly directory: string,
        limits: BackendStoreLimits,
        readonly upgradeBackup?: string
    ) {
        this.access = new BackendAccess();
        this.resourceAccess = new BackendResourceAccess(this);
        this.attachmentQuota = new BackendAttachmentQuota(directory, limits.attachmentQuota);
        this.textQuota = new BackendTextQuota(limits.textLimitBytes);
        this.machineLimit = limits.machineLimit ?? null;
    }

    static async open(
        database: BackendDatabase,
        options: BackendStoreLimits & {
            directory?: string;
            upgradeBackup?: string;
        } = {}
    ): Promise<BackendStore> {
        const backendId = await database.write(async tx => {
            const row = await queryOne<{ id: string }>(tx, 'SELECT id FROM identity');
            if (row) return row.id;
            const id = crypto.randomUUID();
            await tx.execute('INSERT INTO identity VALUES ($1)', [id]);
            return id;
        });
        return new BackendStore(database, backendId, options.directory ?? '', options, options.upgradeBackup);
    }

    static async openSqlite(directory: string, options: BackendStoreLimits = {}): Promise<BackendStore> {
        const opened = openBackendSqlite(directory);
        opened.db.close();
        const database = new SqliteBackendDatabase(join(directory, 'backend.sqlite'));
        try {
            return await BackendStore.open(database, { ...options, directory, upgradeBackup: opened.upgradeBackup });
        } catch (error) {
            await database.close();
            throw error;
        }
    }

    async bootstrap(
        tx: BackendTransaction,
        persist?: (bootstrap: BackendBootstrap) => void
    ): Promise<BackendBootstrap | null> {
        if (await queryOne(tx, 'SELECT id FROM users LIMIT 1')) return null;
        const admin = await this.issue(tx, { backendId: this.backendId, kind: 'admin' });
        const user = await this.createUser(tx, admin.principal, 'Local user');
        const team = await this.createTeam(tx, admin.principal, 'Personal', user.user.id);
        const bootstrap = { admin, client: user.credential, user: user.user, team };
        // Persist the local bearer credentials before committing identities. A failed write
        // rolls back bootstrap, so startup can retry without losing administrative access.
        persist?.(bootstrap);
        return bootstrap;
    }

    async close(): Promise<void> {
        await this.db.close();
    }

    // --- Credentials & principal checks ---

    issue(tx: BackendTransaction, principal: BackendPrincipal): Promise<BackendCredential> {
        return issueCredential(tx, principal);
    }

    authenticate(tx: BackendTransaction, token: string): Promise<BackendPrincipal> {
        return authenticateCredential(tx, token);
    }

    credentialId(tx: BackendTransaction, token: string): Promise<string | null> {
        return credentialLifecycleId(tx, token);
    }

    revokeClientTrust(tx: BackendTransaction, userId: string, id: string): Promise<void> {
        return revokeClientTrustEntry(tx, userId, id);
    }

    assertAdmin(actor: BackendPrincipal): void {
        assertAdminPrincipal(this.backendId, actor);
    }

    assertTeamAdmin(tx: BackendTransaction, actor: BackendPrincipal, teamId: string): Promise<void> {
        return assertTeamAdminPrincipal(tx, this.access, this.backendId, actor, teamId);
    }

    assertTeam(tx: BackendTransaction, actor: BackendPrincipal, teamId: string): Promise<void> {
        return assertTeamMemberPrincipal(tx, this.access, this.backendId, actor, teamId);
    }

    // --- Users ---

    preferredLocale(tx: BackendTransaction, userId: string): Promise<MailLocale | undefined> {
        return preferredUserLocale(tx, userId);
    }

    isActiveUser(tx: BackendTransaction, userId: string): Promise<boolean> {
        return isActiveUser(tx, userId);
    }

    createUser(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        name: string
    ): Promise<{ user: BackendUser; credential: BackendCredential }> {
        return createUserAccount(tx, this.backendId, actor, name);
    }

    setUserDisabled(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        userId: string,
        disabled: unknown
    ): Promise<BackendUser> {
        return setUserDisabledState(tx, this.access, this.backendId, actor, userId, disabled);
    }

    resetCredential(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        userId: string
    ): Promise<{ credential: BackendCredential }> {
        return resetUserCredential(tx, this.backendId, actor, userId);
    }

    users(tx: BackendTransaction, actor: BackendPrincipal, teamId?: string): Promise<BackendUser[]> {
        return listUsers(tx, this.access, this.backendId, actor, teamId);
    }

    // --- Organizations & memberships ---

    ensurePersonalOrganization(tx: BackendTransaction, userId: string): Promise<string> {
        return ensurePersonalOrganization(tx, this.access, this.backendId, userId);
    }

    createTeam(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        name: string,
        adminUserId?: unknown
    ): Promise<BackendTeam> {
        return createTeamOrganization(tx, this.access, this.backendId, actor, name, adminUserId);
    }

    createClientOrganization(
        tx: BackendTransaction,
        userId: string,
        name: unknown,
        options?: { requireVerifiedEmail?: boolean; maxOwned?: number }
    ): Promise<BackendBrowserOrganization> {
        return createClientOrganization(tx, this.access, this.backendId, userId, name, options);
    }

    browserOrganization(tx: BackendTransaction, team: BackendTeam): Promise<BackendBrowserOrganization> {
        return enrichBrowserOrganization(tx, team);
    }

    renameOrganization(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: string,
        name: string
    ): Promise<BackendBrowserOrganization> {
        return renameOrganization(tx, this.access, this.backendId, actor, teamId, name);
    }

    organizationIcon(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: string
    ): Promise<{ bytes: Uint8Array; mediaType: string; updatedAt: number } | null> {
        return readOrganizationIcon(tx, this.access, this.backendId, actor, teamId);
    }

    setOrganizationIcon(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: string,
        input: { bytes: Uint8Array; mediaType: string | null | undefined }
    ): Promise<{ iconUpdatedAt: number }> {
        return writeOrganizationIcon(tx, this.access, this.backendId, actor, teamId, input);
    }

    clearOrganizationIcon(tx: BackendTransaction, actor: BackendPrincipal, teamId: string): Promise<void> {
        return deleteOrganizationIcon(tx, this.access, this.backendId, actor, teamId);
    }

    setMembership(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: string,
        userId: string,
        input: MembershipChange | BackendRole
    ): Promise<void> {
        return setTeamMembership(tx, this.access, this.backendId, actor, teamId, userId, input, this.resourceAccess);
    }

    teams(tx: BackendTransaction, actor: BackendPrincipal): Promise<BackendTeam[]> {
        return listTeams(tx, this.backendId, actor);
    }

    memberships(tx: BackendTransaction, actor: BackendPrincipal, teamId: string): Promise<BackendMembership[]> {
        return listMemberships(tx, this.access, this.backendId, actor, teamId);
    }

    // --- Spaces & icons ---

    spaceFor(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string
    ): Promise<{ space: BackendSpace; machine?: { id: string; ownerUserId: string } }> {
        return resolveSpaceFor(tx, this.access, this.backendId, actor, spaceId);
    }

    spaces(tx: BackendTransaction, actor: BackendPrincipal): Promise<BackendSpace[]> {
        return listAccessibleSpaces(tx, this.access, this.backendId, actor);
    }

    /** The person's own order of their Spaces, the same on every device. Answers the Spaces in it. */
    saveSpaceOrder(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        input: BackendSpaceOrderInput
    ): Promise<BackendSpace[]> {
        return saveSpaceOrder(tx, this.access, this.backendId, actor, input);
    }

    createSpace(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: string,
        name: string,
        options?: { personal?: boolean; transferSource?: BackendScope }
    ): Promise<BackendSpace> {
        return createSpaceRecord(tx, this.access, this.backendId, actor, teamId, name, options);
    }

    assertSpaceExists(tx: BackendTransaction, spaceId: string): Promise<void> {
        return assertSpaceExists(tx, spaceId);
    }

    /** Erases a Space for everyone. Run the answer once the write committed: it removes the files of the attachments. */
    async deleteSpace(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string
    ): Promise<() => Promise<{ spaceId: string }>> {
        const { attachmentIds } = await deleteSpaceRecord(
            tx,
            this.access,
            this.attachmentQuota,
            this.backendId,
            actor,
            spaceId,
            this.resourceAccess
        );
        return async () => {
            if (attachmentIds.length) {
                // They are queued, so what fails here is tried again later.
                const failed = await this.db
                    .write(after => this.attachmentQuota.cleanupRemoved(after, attachmentIds))
                    .then(
                        result => result.failed,
                        () => attachmentIds.length
                    );
                if (failed) console.warn('Could not remove some task attachments', failed);
            }
            return { spaceId };
        };
    }

    updateSpace(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: string,
        spaceId: string,
        changes: Record<string, unknown>
    ): Promise<BackendSpace> {
        return updateSpaceRecord(
            tx,
            this.access,
            this.attachmentQuota,
            this.backendId,
            actor,
            teamId,
            spaceId,
            changes,
            this.resourceAccess
        );
    }

    spaceIcon(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string
    ): Promise<{ bytes: Uint8Array; mediaType: string; updatedAt: number } | null> {
        return readSpaceIcon(tx, this.access, this.backendId, actor, spaceId);
    }

    setSpaceIcon(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        input: { bytes: Uint8Array; mediaType: string | null | undefined }
    ): Promise<{ iconUpdatedAt: number }> {
        return writeSpaceIcon(tx, this.access, this.backendId, actor, spaceId, input);
    }

    clearSpaceIcon(tx: BackendTransaction, actor: BackendPrincipal, spaceId: string): Promise<void> {
        return deleteSpaceIcon(tx, this.access, this.backendId, actor, spaceId);
    }

    space(tx: BackendTransaction, actor: BackendPrincipal, spaceId: string): Promise<BackendSpace> {
        return readSpace(tx, this.access, this.backendId, actor, spaceId);
    }

    // --- Audit ---

    audit(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        action: BackendAuditAction,
        teamId: string | null,
        userId: string | null,
        detail: Record<string, unknown> = {}
    ): Promise<void> {
        return recordAuditEvent(tx, actor, action, teamId, userId, detail);
    }

    auditEvents(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        options: { teamId?: string | null; after?: string | null; limit?: string | null }
    ): Promise<{ events: BackendAuditEvent[]; nextAfter: number | null }> {
        return queryAuditEvents(tx, this.access, this.backendId, actor, options);
    }
}
