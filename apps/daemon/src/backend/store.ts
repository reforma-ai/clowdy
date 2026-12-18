import { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';

import { ACTIVITY_JOURNAL_SCHEMA } from '../db/activity';
import { BackendAccess, spaceAccessSql } from './access';
import {
    ACCOUNT_EMAIL_SCHEMA,
    AUTH_SCHEMA,
    PERSONAL_ORGANIZATION_SCHEMA,
    SIGNUP_SCHEMA,
    SOCIAL_SCHEMA,
} from './authSchema';
import { INVITATION_SCHEMA } from './invitationsSchema';
import {
    MACHINE_CONTROLLER_SCHEMA,
    MACHINE_SCHEMA,
    MACHINE_WORKSPACE_EPOCH_SCHEMA,
    MACHINE_WORKSPACE_SCHEMA,
} from './machineSchema';
import { TASK_SCHEMA } from './taskSchema';

import type {
    BackendAuditAction,
    BackendAuditActor,
    BackendAuditEvent,
    BackendBrowserOrganization,
    BackendCredential,
    BackendMembership,
    BackendPrincipal,
    BackendRole,
    BackendSpace,
    BackendSpaceAccess,
    BackendTeam,
    BackendUser,
    MessageDescriptor,
} from '@clowdy/protocol';
import type { MailLocale } from './locale';

/** Versioned upgrades from v9 onward preserve private recoverable copies; unknown versions are refused. */
export const SCHEMA_VERSION = 29;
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

export const nameOf = (name: string) => {
    if (typeof name !== 'string' || !name.trim() || name.length > 200) throw new BackendError('invalid');
    return name.trim();
};

const PROFILE_SCHEMA = `CREATE TABLE user_profiles (userId TEXT PRIMARY KEY REFERENCES users(id), avatar TEXT NOT NULL)`;

/** Identity, Organization and access tables at v10. `teams` are Organizations; their IDs stay stable across the rename. */
const CORE_SCHEMA = `
    CREATE TABLE IF NOT EXISTS identity (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, disabledAt INTEGER);
    CREATE TABLE IF NOT EXISTS teams (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS memberships (teamId TEXT REFERENCES teams(id), userId TEXT REFERENCES users(id), role TEXT NOT NULL CHECK(role IN ('admin','member')), spaceAccess TEXT NOT NULL DEFAULT 'all' CHECK(spaceAccess IN ('all','selected')), PRIMARY KEY(teamId,userId));
    CREATE TABLE IF NOT EXISTS spaces (id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id), name TEXT NOT NULL, archivedAt INTEGER);
    CREATE TABLE IF NOT EXISTS credentials (hash TEXT PRIMARY KEY, principal TEXT NOT NULL);
`;
const ORGANIZATION_ROUTE_SCHEMA = `
    CREATE TABLE organization_routes (
        teamId TEXT PRIMARY KEY REFERENCES teams(id),
        shortId TEXT NOT NULL UNIQUE CHECK(length(shortId)=6 AND shortId NOT GLOB '*[^a-z0-9]*')
    );
`;

/** The unique index arbitrates collisions; rejection sampling keeps all 36 characters equally likely. */
export function allocateOrganizationRoute(db: Database, teamId: string): void {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
    for (let attempt = 0; attempt < 100; attempt++) {
        let shortId = '';
        while (shortId.length < 6) {
            for (const byte of randomBytes(12)) {
                if (byte < 252) shortId += alphabet[byte % 36];
                if (shortId.length === 6) break;
            }
        }
        const result = db.run(
            'INSERT INTO organization_routes (teamId,shortId) VALUES (?,?) ON CONFLICT(shortId) DO NOTHING',
            [teamId, shortId]
        );
        if (result.changes === 1) return;
    }
    throw new Error('Could not allocate a unique organization route');
}

/** Tables v10 added; the v9 upgrade creates them without IF NOT EXISTS, so a clash fails the upgrade instead of mixing layouts. */
const V10_TABLES = `
    CREATE TABLE membership_spaces (teamId TEXT NOT NULL, userId TEXT NOT NULL, spaceId TEXT NOT NULL REFERENCES spaces(id), PRIMARY KEY(teamId,userId,spaceId), FOREIGN KEY(teamId,userId) REFERENCES memberships(teamId,userId) ON DELETE CASCADE);
    CREATE TABLE audit_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, teamId TEXT, userId TEXT, detail TEXT NOT NULL);
`;

/**
 * Upgrades a v9 database in place. A copy of the v9 file is written first (`backend.v9-<time>.sqlite`, 0600, readable by a v9
 * binary); the change is one transaction, so a failure leaves the v9 database as it was. Existing memberships keep All Spaces.
 */
function upgradeFromV9(db: Database, directory: string): string | undefined {
    const backup = join(directory, `backend.v9-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
    db.run('VACUUM INTO ?', [backup]);
    chmodSync(backup, 0o600);
    const upgraded = db
        .transaction(() => {
            // Another process may have upgraded meanwhile; the write lock makes this check final.
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 9) return false;
            db.exec(`
            ALTER TABLE users ADD COLUMN disabledAt INTEGER;
            ALTER TABLE memberships ADD COLUMN spaceAccess TEXT NOT NULL DEFAULT 'all' CHECK(spaceAccess IN ('all','selected'));
            ${V10_TABLES}
        `);
            db.run('INSERT INTO audit_events (at, actor, action, teamId, userId, detail) VALUES (?,?,?,NULL,NULL,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 9, to: 10, backup: basename(backup) }),
            ]);
            db.exec(`PRAGMA user_version=10`);
            return true;
        })
        .immediate();
    if (upgraded) return backup;
    // Another process upgraded first and keeps its own backup; this copy is not needed.
    rmSync(backup, { force: true });
    return undefined;
}

/** Why a full-workspace grant ended, as its audit row records it. */
export type WorkspaceRevocationReason =
    | 'owner'
    | 'unshared'
    | 'access-removed'
    | 'membership-removed'
    | 'account-disabled'
    | 'machine-removed';

type MembershipChange = { role: BackendRole; spaceAccess?: BackendSpaceAccess; spaceIds?: string[] } | null;

/** Existing accounts and in-flight signups can start without a saved language. */
function addAccountLocales(db: Database): void {
    for (const table of ['users', 'pending_signups']) {
        const columns = db.query(`PRAGMA table_info(${table})`).all() as { name: string }[];
        if (!columns.some(column => column.name === 'preferred_locale'))
            db.exec(
                `ALTER TABLE ${table} ADD COLUMN preferred_locale TEXT CHECK(preferred_locale IN ('en','es','ru'))`
            );
    }
}

/** A new database, deliberately unrelated to the execution daemon's database. */
export class BackendStore {
    readonly directory: string;
    readonly db: Database;
    readonly backendId: string;
    readonly access: BackendAccess;
    readonly journalActivity: boolean;
    /** The backup of the original database layout, if an upgrade ran at this start. */
    readonly upgradeBackup?: string;
    /** Does not repair membership: a revoked membership must stay revoked. Safe inside signup transactions. */
    ensurePersonalOrganization(userId: string): string {
        return this.db
            .transaction(() => {
                const existing = this.db
                    .query('SELECT teamId FROM personal_organizations WHERE userId=?')
                    .get(userId) as { teamId: string } | null;
                if (existing) return existing.teamId;
                const teamId = id();
                this.db.run('INSERT INTO teams VALUES (?,?)', [teamId, 'Personal']);
                allocateOrganizationRoute(this.db, teamId);
                this.db.run('INSERT INTO personal_organizations VALUES (?,?)', [userId, teamId]);
                const actor = { kind: 'client' as const, backendId: this.backendId, userId };
                this.audit(actor, 'organization.created', teamId, null, { name: 'Personal' });
                this.setMembership({ kind: 'admin', backendId: this.backendId }, teamId, userId, { role: 'admin' });
                return teamId;
            })
            .immediate();
    }

    constructor(directory: string, { journalActivity = false }: { journalActivity?: boolean } = {}) {
        this.directory = directory;
        this.journalActivity = journalActivity;
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        chmodSync(directory, 0o700);
        this.db = new Database(join(directory, 'backend.sqlite'), { create: true });
        this.db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
        const version = (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version;
        const existing = this.db.query("SELECT 1 FROM sqlite_master WHERE name='identity'").get();
        if (existing && version === 9) this.upgradeBackup = upgradeFromV9(this.db, directory);
        if (existing && (version === 9 || version === 10)) {
            const backup = join(directory, `backend.v10-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
            this.db.run('VACUUM INTO ?', [backup]);
            chmodSync(backup, 0o600);
            this.db
                .transaction(() => {
                    const current = (this.db.query('PRAGMA user_version').get() as { user_version: number })
                        .user_version;
                    if (current === 10) {
                        this.db.exec(AUTH_SCHEMA);
                        this.db.exec(
                            "INSERT INTO credential_lifecycle SELECT hash, lower(hex(randomblob(16))), json_extract(principal,'$.userId'), NULL FROM credentials WHERE json_extract(principal,'$.kind')='client'"
                        );
                        this.db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                            Date.now(),
                            JSON.stringify({ kind: 'system' }),
                            'backend.upgraded',
                            JSON.stringify({ from: 10, to: 11, backup: basename(backup) }),
                        ]);
                        this.db.exec('PRAGMA user_version=11');
                    }
                })
                .immediate();
            this.upgradeBackup ??= backup;
        } else if (existing && version > SCHEMA_VERSION)
            throw new Error('The backend database was made by a newer version; run that version or restore its backup');
        else if (
            existing &&
            version !== SCHEMA_VERSION &&
            version !== 28 &&
            version !== 27 &&
            version !== 26 &&
            version !== 25 &&
            version !== 24 &&
            version !== 23 &&
            version !== 22 &&
            version !== 21 &&
            version !== 20 &&
            version !== 19 &&
            version !== 18 &&
            version !== 11 &&
            version !== 12 &&
            version !== 13 &&
            version !== 14 &&
            version !== 15 &&
            version !== 16 &&
            version !== 17
        )
            throw new Error(
                'The backend database was made by an earlier version; start the backend on an empty directory'
            );
        if (existing && (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 11) {
            const backup = join(directory, `backend.v11-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
            this.db.run('VACUUM INTO ?', [backup]);
            chmodSync(backup, 0o600);
            this.db
                .transaction(() => {
                    if ((this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 11)
                        return;
                    this.db.exec(INVITATION_SCHEMA);
                    this.db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                        Date.now(),
                        JSON.stringify({ kind: 'system' }),
                        'backend.upgraded',
                        JSON.stringify({ from: 11, to: 12, backup: basename(backup) }),
                    ]);
                    this.db.exec('PRAGMA user_version=12');
                })
                .immediate();
            this.upgradeBackup ??= backup;
        }
        if (existing && (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 12) {
            const backup = join(directory, `backend.v12-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
            this.db.run('VACUUM INTO ?', [backup]);
            chmodSync(backup, 0o600);
            this.db
                .transaction(() => {
                    if ((this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 12)
                        return;
                    this.db.exec('ALTER TABLE spaces ADD COLUMN archivedAt INTEGER');
                    this.db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                        Date.now(),
                        JSON.stringify({ kind: 'system' }),
                        'backend.upgraded',
                        JSON.stringify({ from: 12, to: 13, backup: basename(backup) }),
                    ]);
                    this.db.exec('PRAGMA user_version=13');
                })
                .immediate();
            this.upgradeBackup ??= backup;
        }
        if (existing && (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 13) {
            const backup = join(directory, `backend.v13-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
            this.db.run('VACUUM INTO ?', [backup]);
            chmodSync(backup, 0o600);
            this.db
                .transaction(() => {
                    if ((this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 13)
                        return;
                    if (
                        !(this.db.query('PRAGMA table_info(invitations)').all() as { name: string }[]).some(
                            column => column.name === 'issuer'
                        )
                    )
                        this.db.exec('ALTER TABLE invitations ADD COLUMN issuer TEXT');
                    // Recover issuing authority from the transactional audit; unknown provenance stays unusable.
                    this.db.exec(`UPDATE invitations SET issuer=(SELECT actor FROM audit_events
                    WHERE action='invitation.issued' AND teamId=invitations.teamId
                    AND json_extract(detail,'$.id')=invitations.id ORDER BY seq LIMIT 1)`);
                    this.db.exec('PRAGMA user_version=14');
                })
                .immediate();
            this.upgradeBackup ??= backup;
        }
        if (existing && (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 14) {
            const backup = join(directory, `backend.v14-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
            this.db.run('VACUUM INTO ?', [backup]);
            chmodSync(backup, 0o600);
            this.db
                .transaction(() => {
                    if ((this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 14)
                        return;
                    // Existing accounts keep their usernames and IDs; none has a verified email yet.
                    this.db.exec(ACCOUNT_EMAIL_SCHEMA);
                    this.db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                        Date.now(),
                        JSON.stringify({ kind: 'system' }),
                        'backend.upgraded',
                        JSON.stringify({ from: 14, to: 15, backup: basename(backup) }),
                    ]);
                    this.db.exec('PRAGMA user_version=15');
                })
                .immediate();
            this.upgradeBackup ??= backup;
        }
        if (existing && (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 15) {
            const backup = join(directory, `backend.v15-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
            this.db.run('VACUUM INTO ?', [backup]);
            chmodSync(backup, 0o600);
            this.db
                .transaction(() => {
                    if ((this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 15)
                        return;
                    // Only new tables: no existing account gets a provider identity without connecting one itself.
                    this.db.exec(SOCIAL_SCHEMA);
                    this.db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                        Date.now(),
                        JSON.stringify({ kind: 'system' }),
                        'backend.upgraded',
                        JSON.stringify({ from: 15, to: 16, backup: basename(backup) }),
                    ]);
                    this.db.exec('PRAGMA user_version=16');
                })
                .immediate();
            this.upgradeBackup ??= backup;
        }
        if (existing && (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 16) {
            const backup = join(directory, `backend.v16-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
            this.db.run('VACUUM INTO ?', [backup]);
            chmodSync(backup, 0o600);
            this.db
                .transaction(() => {
                    this.db.exec(SIGNUP_SCHEMA);
                    this.db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                        Date.now(),
                        JSON.stringify({ kind: 'system' }),
                        'backend.upgraded',
                        JSON.stringify({ from: 16, to: 17, backup: basename(backup) }),
                    ]);
                    this.db.exec('PRAGMA user_version=17');
                })
                .immediate();
            this.upgradeBackup ??= backup;
        }
        if (existing && (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 17) {
            const backup = join(directory, `backend.v17-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
            this.db.run('VACUUM INTO ?', [backup]);
            chmodSync(backup, 0o600);
            this.db
                .transaction(() => {
                    this.db.exec(PERSONAL_ORGANIZATION_SCHEMA);
                    this.db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                        Date.now(),
                        JSON.stringify({ kind: 'system' }),
                        'backend.upgraded',
                        JSON.stringify({ from: 17, to: 18, backup: basename(backup) }),
                    ]);
                    this.db.exec('PRAGMA user_version=18');
                })
                .immediate();
            this.upgradeBackup ??= backup;
        }
        if (existing && (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 18) {
            const backup = join(directory, `backend.v18-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
            this.db.run('VACUUM INTO ?', [backup]);
            chmodSync(backup, 0o600);
            this.db
                .transaction(() => {
                    this.db.exec(PROFILE_SCHEMA);
                    this.db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                        Date.now(),
                        JSON.stringify({ kind: 'system' }),
                        'backend.upgraded',
                        JSON.stringify({ from: 18, to: 19, backup: basename(backup) }),
                    ]);
                    this.db.exec('PRAGMA user_version=19');
                })
                .immediate();
            this.upgradeBackup ??= backup;
        }
        if (existing && (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 19) {
            const backup = join(directory, `backend.v19-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
            this.db.run('VACUUM INTO ?', [backup]);
            chmodSync(backup, 0o600);
            this.db
                .transaction(() => {
                    if ((this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 19)
                        return;
                    this.db.exec(ORGANIZATION_ROUTE_SCHEMA);
                    for (const team of this.db.query('SELECT id FROM teams').all() as { id: string }[])
                        allocateOrganizationRoute(this.db, team.id);
                    this.db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                        Date.now(),
                        JSON.stringify({ kind: 'system' }),
                        'backend.upgraded',
                        JSON.stringify({ from: 19, to: 20, backup: basename(backup) }),
                    ]);
                    this.db.exec('PRAGMA user_version=20');
                })
                .immediate();
            this.upgradeBackup ??= backup;
        }
        if (existing && (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 20) {
            const backup = join(directory, `backend.v20-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
            this.db.run('VACUUM INTO ?', [backup]);
            chmodSync(backup, 0o600);
            this.db
                .transaction(() => {
                    if ((this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 20)
                        return;
                    // Only a new, empty table: existing shares, restrictions and Space grants keep their scoped meaning, and
                    // nobody gains full workspace access. Earlier binaries refuse v21, so none of them can bypass its revocations.
                    this.db.exec(MACHINE_SCHEMA);
                    this.db.exec(MACHINE_WORKSPACE_SCHEMA);
                    this.db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                        Date.now(),
                        JSON.stringify({ kind: 'system' }),
                        'backend.upgraded',
                        JSON.stringify({ from: 20, to: 21, backup: basename(backup) }),
                    ]);
                    this.db.exec('PRAGMA user_version=21');
                })
                .immediate();
            this.upgradeBackup ??= backup;
        }
        if (existing && (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 21) {
            const backup = join(directory, `backend.v21-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
            this.db.run('VACUUM INTO ?', [backup]);
            chmodSync(backup, 0o600);
            this.db
                .transaction(() => {
                    if ((this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 21)
                        return;
                    this.db.exec(MACHINE_WORKSPACE_EPOCH_SCHEMA);
                    this.db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                        Date.now(),
                        JSON.stringify({ kind: 'system' }),
                        'backend.upgraded',
                        JSON.stringify({ from: 21, to: 22, backup: basename(backup) }),
                    ]);
                    this.db.exec('PRAGMA user_version=22');
                })
                .immediate();
            this.upgradeBackup ??= backup;
        }
        if (existing && (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 22) {
            const backup = join(directory, `backend.v22-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
            this.db.run('VACUUM INTO ?', [backup]);
            chmodSync(backup, 0o600);
            this.db
                .transaction(() => {
                    if ((this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 22)
                        return;
                    this.db.exec(`
                        CREATE TABLE IF NOT EXISTS worktree_removal_operations (
                            id TEXT PRIMARY KEY, backendId TEXT NOT NULL, machineId TEXT NOT NULL REFERENCES machines(id),
                            actorUserId TEXT NOT NULL REFERENCES users(id), disposition TEXT NOT NULL CHECK(disposition IN ('archive','delete')),
                            state TEXT NOT NULL CHECK(state IN ('reserved','started','finalized','refused')), participants TEXT NOT NULL,
                            fingerprint TEXT NOT NULL, scope TEXT NOT NULL, outcome TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
                        CREATE TABLE IF NOT EXISTS worktree_removal_reservations (
                            chatId TEXT PRIMARY KEY REFERENCES chats(id), operationId TEXT NOT NULL REFERENCES worktree_removal_operations(id));
                        CREATE TABLE IF NOT EXISTS backend_chat_dispositions (
                            chatId TEXT PRIMARY KEY REFERENCES chats(id), operationId TEXT NOT NULL REFERENCES worktree_removal_operations(id),
                            archivedAt INTEGER, deletedAt INTEGER, CHECK((archivedAt IS NOT NULL) != (deletedAt IS NOT NULL)));
                    `);
                    this.db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                        Date.now(),
                        JSON.stringify({ kind: 'system' }),
                        'backend.upgraded',
                        JSON.stringify({ from: 22, to: 23, backup: basename(backup) }),
                    ]);
                    this.db.exec('PRAGMA user_version=23');
                })
                .immediate();
            this.upgradeBackup ??= backup;
        }
        if (existing && (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 23) {
            const backup = join(directory, `backend.v23-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
            this.db.run('VACUUM INTO ?', [backup]);
            chmodSync(backup, 0o600);
            this.db
                .transaction(() => {
                    if ((this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 23)
                        return;
                    this.db.exec(TASK_SCHEMA);
                    backfillMachineChats(this.db);
                    this.db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                        Date.now(),
                        JSON.stringify({ kind: 'system' }),
                        'backend.upgraded',
                        JSON.stringify({ from: 23, to: 24, backup: basename(backup) }),
                    ]);
                    this.db.exec('PRAGMA user_version=24');
                })
                .immediate();
            this.upgradeBackup ??= backup;
        }
        if (existing && (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 24) {
            const backup = join(directory, `backend.v24-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
            this.db.run('VACUUM INTO ?', [backup]);
            chmodSync(backup, 0o600);
            this.db
                .transaction(() => {
                    if ((this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 24)
                        return;
                    this.db.exec(TASK_SCHEMA);
                    backfillMachineChats(this.db);
                    for (const table of [
                        'backend_chat_dispositions',
                        'worktree_removal_reservations',
                        'worktree_removal_operations',
                        'chat_fork_senders',
                        'chat_items',
                        'chat_commands',
                        'chat_tasks',
                        'chats',
                    ])
                        this.db.exec(`DROP TABLE IF EXISTS ${table}`);
                    this.db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                        Date.now(),
                        JSON.stringify({ kind: 'system' }),
                        'backend.upgraded',
                        JSON.stringify({ from: 24, to: 25, backup: basename(backup) }),
                    ]);
                    this.db.exec('PRAGMA user_version=25');
                })
                .immediate();
            this.upgradeBackup ??= backup;
        }
        if (existing && (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 25) {
            const backup = join(directory, `backend.v25-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
            this.db.run('VACUUM INTO ?', [backup]);
            chmodSync(backup, 0o600);
            this.db
                .transaction(() => {
                    if ((this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 25)
                        return;
                    const machineColumns = this.db.query('PRAGMA table_info(machines)').all() as { name: string }[];
                    if (!machineColumns.some(column => column.name === 'controllerRequired'))
                        this.db.exec('ALTER TABLE machines ADD COLUMN controllerRequired INTEGER NOT NULL DEFAULT 0');
                    this.db.exec(MACHINE_CONTROLLER_SCHEMA);
                    this.db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                        Date.now(),
                        JSON.stringify({ kind: 'system' }),
                        'backend.upgraded',
                        JSON.stringify({ from: 25, to: 26, backup: basename(backup) }),
                    ]);
                    this.db.exec('PRAGMA user_version=26');
                })
                .immediate();
            this.upgradeBackup ??= backup;
        }
        if (existing && (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 26) {
            const backup = join(directory, `backend.v26-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
            this.db.run('VACUUM INTO ?', [backup]);
            chmodSync(backup, 0o600);
            this.db
                .transaction(() => {
                    if ((this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 26)
                        return;
                    const authColumns = this.db.query('PRAGMA table_info(desktop_authorizations)').all() as {
                        name: string;
                    }[];
                    if (!authColumns.some(column => column.name === 'grantHash'))
                        this.db.exec('ALTER TABLE desktop_authorizations ADD COLUMN grantHash TEXT');
                    if (!authColumns.some(column => column.name === 'grantUserId'))
                        this.db.exec(
                            'ALTER TABLE desktop_authorizations ADD COLUMN grantUserId TEXT REFERENCES users(id)'
                        );
                    this.db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                        Date.now(),
                        JSON.stringify({ kind: 'system' }),
                        'backend.upgraded',
                        JSON.stringify({ from: 26, to: 27, backup: basename(backup) }),
                    ]);
                    this.db.exec('PRAGMA user_version=27');
                })
                .immediate();
            this.upgradeBackup ??= backup;
        }
        if (existing && (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 27) {
            const backup = join(directory, `backend.v27-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
            this.db.run('VACUUM INTO ?', [backup]);
            chmodSync(backup, 0o600);
            this.db
                .transaction(() => {
                    if ((this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 27)
                        return;
                    addAccountLocales(this.db);
                    this.db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                        Date.now(),
                        JSON.stringify({ kind: 'system' }),
                        'backend.upgraded',
                        JSON.stringify({ from: 27, to: 28, backup: basename(backup) }),
                    ]);
                    this.db.exec('PRAGMA user_version=28');
                })
                .immediate();
            this.upgradeBackup ??= backup;
        }
        if (existing && (this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 28) {
            const backup = join(directory, `backend.v28-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
            this.db.run('VACUUM INTO ?', [backup]);
            chmodSync(backup, 0o600);
            this.db
                .transaction(() => {
                    if ((this.db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 28)
                        return;
                    this.db.exec(TASK_SCHEMA);
                    this.db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                        Date.now(),
                        JSON.stringify({ kind: 'system' }),
                        'backend.upgraded',
                        JSON.stringify({ from: 28, to: 29, backup: basename(backup) }),
                    ]);
                    this.db.exec('PRAGMA user_version=29');
                })
                .immediate();
            this.upgradeBackup ??= backup;
        }
        this.db.exec(CORE_SCHEMA);
        if (!existing) {
            this.db.exec(V10_TABLES);
            this.db.exec(ORGANIZATION_ROUTE_SCHEMA);
            this.db.exec(AUTH_SCHEMA);
            this.db.exec(INVITATION_SCHEMA);
            this.db.exec(ACCOUNT_EMAIL_SCHEMA);
            this.db.exec(SOCIAL_SCHEMA);
            this.db.exec(SIGNUP_SCHEMA);
            this.db.exec(PERSONAL_ORGANIZATION_SCHEMA);
            this.db.exec(PROFILE_SCHEMA);
            addAccountLocales(this.db);
        }
        this.db.exec(MACHINE_SCHEMA);
        if (!existing) {
            this.db.exec(MACHINE_WORKSPACE_SCHEMA);
            this.db.exec(MACHINE_WORKSPACE_EPOCH_SCHEMA);
            this.db.exec(MACHINE_CONTROLLER_SCHEMA);
        }
        this.db.exec(TASK_SCHEMA);
        const taskColumns = this.db.query('PRAGMA table_info(tasks)').all() as { name: string }[];
        if (!taskColumns.some(column => column.name === 'priority'))
            this.db.exec(
                "ALTER TABLE tasks ADD COLUMN priority TEXT CHECK(priority IN ('urgent','high','medium','low'))"
            );
        if (!taskColumns.some(column => column.name === 'estimate'))
            this.db.exec("ALTER TABLE tasks ADD COLUMN estimate TEXT CHECK(estimate IN ('xs','s','m','l','xl'))");
        this.db.exec(
            'CREATE TABLE IF NOT EXISTS scoped_settings (scope TEXT NOT NULL, subjectId TEXT NOT NULL, value TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(scope, subjectId))'
        );
        this.db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
        this.access = new BackendAccess(this.db);
        this.backendId = this.db
            .transaction(() => {
                const existing = this.db.query('SELECT id FROM identity').get() as { id: string } | null;
                if (existing) return existing.id;
                const backendId = id();
                this.db.run('INSERT INTO identity VALUES (?)', [backendId]);
                return backendId;
            })
            .immediate();
        if (journalActivity) this.db.exec(ACTIVITY_JOURNAL_SCHEMA);
    }
    preferredLocale(userId: string): MailLocale | undefined {
        const row = this.db.query('SELECT preferred_locale FROM users WHERE id=?').get(userId) as {
            preferred_locale: MailLocale | null;
        } | null;
        return row?.preferred_locale ?? undefined;
    }
    bootstrap(persist?: (bootstrap: BackendBootstrap) => void): BackendBootstrap | null {
        return this.db
            .transaction(() => {
                if (this.db.query('SELECT id FROM users LIMIT 1').get()) return null;
                const admin = this.issue({ backendId: this.backendId, kind: 'admin' });
                const user = this.createUser(admin.principal, 'Local user');
                const team = this.createTeam(admin.principal, 'Personal', user.user.id);
                const bootstrap = { admin, client: user.credential, user: user.user, team };
                // Persist the local bearer credentials before committing identities. A failed write
                // rolls back bootstrap, so startup can retry without losing administrative access.
                persist?.(bootstrap);
                return bootstrap;
            })
            .immediate();
    }
    issue(principal: BackendPrincipal): BackendCredential {
        const token = randomBytes(32).toString('base64url');
        this.db.run('INSERT INTO credentials VALUES (?,?)', [digest(token), JSON.stringify(principal)]);
        if (principal.kind === 'client')
            this.db.run('INSERT INTO credential_lifecycle VALUES (?,?,?,NULL)', [
                digest(token),
                id(),
                principal.userId,
            ]);
        return { token, principal };
    }
    /** A disabled account's member credentials stop working at once; enabling the account restores them. */
    authenticate(token: string): BackendPrincipal {
        const row = this.db.query('SELECT principal FROM credentials WHERE hash=?').get(digest(token)) as {
            principal: string;
        } | null;
        if (!row) throw new BackendError('unauthorized');
        const lifetime = this.db
            .query('SELECT expiresAt FROM credential_lifecycle WHERE hash=?')
            .get(digest(token)) as { expiresAt: number | null } | null;
        if (lifetime?.expiresAt && lifetime.expiresAt <= Date.now()) throw new BackendError('unauthorized');
        const principal = JSON.parse(row.principal) as BackendPrincipal;
        if (principal.kind === 'client' && !this.isActiveUser(principal.userId)) throw new BackendError('unauthorized');
        // A machine acts for its owner, so a disabled owner's worker credential stops too (and works again on enabling).
        if (
            principal.kind === 'worker' &&
            this.db
                .query(
                    'SELECT 1 FROM machines JOIN users ON users.id=machines.ownerUserId WHERE machines.id=? AND users.disabledAt IS NOT NULL'
                )
                .get(principal.machineId)
        )
            throw new BackendError('unauthorized');
        return principal;
    }
    /** Stable credential identifier (`credential_lifecycle.id`) for a client bearer token, if present. */
    credentialId(token: string): string | null {
        const row = this.db.query('SELECT id FROM credential_lifecycle WHERE hash=?').get(digest(token)) as {
            id: string;
        } | null;
        return row?.id ?? null;
    }
    isActiveUser(userId: string): boolean {
        return !!this.db.query('SELECT 1 FROM users WHERE id=? AND disabledAt IS NULL').get(userId);
    }
    assertAdmin(actor: BackendPrincipal): void {
        if (actor.backendId !== this.backendId || actor.kind !== 'admin') throw new BackendError('forbidden');
    }
    /** The server's administrative credential, or an active administrator of the Organization. */
    assertTeamAdmin(actor: BackendPrincipal, teamId: string): void {
        if (actor.backendId === this.backendId && actor.kind === 'admin') return;
        if (actor.backendId !== this.backendId || actor.kind !== 'client' || !this.access.isAdmin(teamId, actor.userId))
            throw new BackendError('forbidden');
    }
    audit(
        actor: BackendPrincipal,
        action: BackendAuditAction,
        teamId: string | null,
        userId: string | null,
        detail: Record<string, unknown> = {}
    ): void {
        const who: BackendAuditActor =
            actor.kind === 'client' ? { kind: 'user', userId: actor.userId } : { kind: 'admin' };
        this.db.run('INSERT INTO audit_events (at, actor, action, teamId, userId, detail) VALUES (?,?,?,?,?,?)', [
            Date.now(),
            JSON.stringify(who),
            action,
            teamId,
            userId,
            JSON.stringify(detail),
        ]);
    }
    createUser(actor: BackendPrincipal, name: string): { user: BackendUser; credential: BackendCredential } {
        this.assertAdmin(actor);
        return this.db.transaction(() => {
            const user = { id: id(), name: nameOf(name) };
            this.db.run('INSERT INTO users (id, name) VALUES (?,?)', [user.id, user.name]);
            this.audit(actor, 'user.created', null, user.id);
            return { user, credential: this.issue({ backendId: this.backendId, kind: 'client', userId: user.id }) };
        })();
    }
    /** Provisions an Organization; with `adminUserId` its first administrator is added in the same write. */
    createTeam(actor: BackendPrincipal, name: string, adminUserId?: unknown): BackendTeam {
        this.assertAdmin(actor);
        if (adminUserId !== undefined && typeof adminUserId !== 'string') throw new BackendError('invalid');
        return this.db
            .transaction(() => {
                const team = { id: id(), name: nameOf(name) };
                this.db.run('INSERT INTO teams VALUES (?,?)', [team.id, team.name]);
                allocateOrganizationRoute(this.db, team.id);
                this.audit(actor, 'organization.created', team.id, null, { name: team.name });
                if (adminUserId !== undefined) this.setMembership(actor, team.id, adminUserId, { role: 'admin' });
                return team;
            })
            .immediate();
    }
    /** Enriches an already authorized team for browser routing; never resolves authorization IDs. */
    browserOrganization(team: BackendTeam): BackendBrowserOrganization {
        const route = this.db.query('SELECT shortId FROM organization_routes WHERE teamId=?').get(team.id) as {
            shortId: string;
        } | null;
        if (!route) throw new Error('Organization route is missing');
        return { ...team, shortId: route.shortId };
    }

    private userRow(userId: string): { id: string; name: string; disabledAt: number | null } {
        const row = this.db.query('SELECT id, name, disabledAt FROM users WHERE id=?').get(userId) as {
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
    setMembership(
        actor: BackendPrincipal,
        teamId: string,
        userId: string,
        input: MembershipChange | BackendRole
    ): void {
        this.assertTeamAdmin(actor, teamId);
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
        this.db
            .transaction(() => {
                if (!this.db.query('SELECT id FROM teams WHERE id=?').get(teamId)) throw new BackendError('not_found');
                const current = this.db
                    .query('SELECT role, spaceAccess FROM memberships WHERE teamId=? AND userId=?')
                    .get(teamId, userId) as { role: BackendRole; spaceAccess: BackendSpaceAccess } | null;
                if (!current && actor.kind !== 'admin')
                    throw new BackendError('forbidden', 'Only the server administrator adds people for now', {
                        key: 'daemon_dcc89f5c24e1',
                    });
                // Check the scoped target first: Organization administrators cannot probe unrelated account IDs.
                this.userRow(userId);
                if (!current && change === null) return;
                const before = this.access.spaceIdsIn(teamId, userId);
                const losesAdmin = current?.role === 'admin' && change?.role !== 'admin';
                if (losesAdmin && this.access.isAdmin(teamId, userId) && this.access.activeAdmins(teamId) <= 1)
                    throw new BackendError('conflict', 'An Organization keeps at least one administrator', {
                        key: 'daemon_4015ed59f45b',
                    });
                if (change === null) {
                    // Full trust in this Organization ends both ways: grants the user held, and grants on the user's machines.
                    this.revokeWorkspaceGrants(
                        actor,
                        'membership-removed',
                        'g.teamId=? AND (g.userId=? OR m.ownerUserId=?)',
                        [teamId, userId, userId]
                    );
                    this.db.run('DELETE FROM memberships WHERE teamId=? AND userId=?', [teamId, userId]);
                    // The user's machines stop being shared with the Organization, and the user loses its machines.
                    this.db.run('UPDATE machines SET teamId=NULL, restricted=0 WHERE ownerUserId=? AND teamId=?', [
                        userId,
                        teamId,
                    ]);
                    this.db.run(
                        'DELETE FROM machine_users WHERE userId=? AND machineId IN (SELECT id FROM machines WHERE teamId=?)',
                        [userId, teamId]
                    );
                    this.audit(actor, 'membership.removed', teamId, userId, { role: current!.role });
                } else {
                    const spaceAccess =
                        change.role === 'admin' ? 'all' : (change.spaceAccess ?? current?.spaceAccess ?? 'all');
                    this.db.run(
                        'INSERT INTO memberships (teamId, userId, role, spaceAccess) VALUES (?,?,?,?) ON CONFLICT(teamId,userId) DO UPDATE SET role=excluded.role, spaceAccess=excluded.spaceAccess',
                        [teamId, userId, change.role, spaceAccess]
                    );
                    if (spaceAccess === 'all' || change.spaceIds !== undefined)
                        this.db.run('DELETE FROM membership_spaces WHERE teamId=? AND userId=?', [teamId, userId]);
                    for (const spaceId of spaceAccess === 'selected' ? new Set(change.spaceIds ?? []) : []) {
                        if (!this.db.query('SELECT 1 FROM spaces WHERE id=? AND teamId=?').get(spaceId, teamId))
                            throw new BackendError('invalid', 'Every selected Space belongs to the Organization', {
                                key: 'daemon_e7f28c02db42',
                            });
                        this.db.run('INSERT INTO membership_spaces VALUES (?,?,?)', [teamId, userId, spaceId]);
                    }
                    this.audit(actor, 'membership.set', teamId, userId, {
                        role: change.role,
                        spaceAccess,
                        ...(spaceAccess === 'selected' && {
                            spaceIds: (
                                this.db
                                    .query(
                                        'SELECT spaceId FROM membership_spaces WHERE teamId=? AND userId=? ORDER BY spaceId'
                                    )
                                    .all(teamId, userId) as { spaceId: string }[]
                            ).map(row => row.spaceId),
                        }),
                        ...(current && { previous: current }),
                    });
                }
                const after = this.access.spaceIdsIn(teamId, userId);
                this.revokeSpaces(
                    userId,
                    [...before].filter(spaceId => !after.has(spaceId))
                );
                // Clients re-read boards and assignee lists when the revision moves.
                this.db.run(
                    'UPDATE task_spaces SET revision=revision+1 WHERE spaceId IN (SELECT id FROM spaces WHERE teamId=?)',
                    [teamId]
                );
            })
            .immediate();
    }
    /**
     * Deletes the full-workspace grants that `where` selects (an internal SQL condition over `machine_workspace_grants g` joined
     * with `machines m`), with one audit row each. A deleted grant is gone for good: restoring the access that ended it restores no
     * grant. Returns the affected machine IDs, so live workspace sessions there can be closed once they exist.
     */
    revokeWorkspaceGrants(
        actor: BackendPrincipal,
        reason: WorkspaceRevocationReason,
        where: string,
        params: string[]
    ): string[] {
        const grants = this.db
            .query(
                `SELECT g.machineId, g.userId, g.teamId FROM machine_workspace_grants g JOIN machines m ON m.id=g.machineId
                WHERE ${where} ORDER BY g.machineId, g.userId`
            )
            .all(...params) as { machineId: string; userId: string; teamId: string }[];
        for (const grant of grants) {
            this.db.run('DELETE FROM machine_workspace_grants WHERE machineId=? AND userId=?', [
                grant.machineId,
                grant.userId,
            ]);
            this.audit(actor, 'machine.workspace-revoked', grant.teamId, grant.userId, {
                machineId: grant.machineId,
                reason,
            });
        }
        return [...new Set(grants.map(grant => grant.machineId))];
    }
    /** The user's machines stop acting in Spaces the user no longer reaches: live claims are released, grants removed. */
    private revokeSpaces(userId: string, spaceIds: string[], keepGrants = false): void {
        for (const spaceId of spaceIds) {
            this.db.run(
                `UPDATE task_claims SET state='released', reason='Machine access revoked', updatedAt=? WHERE state IN ('pending','accepted')
                AND machineId IN (SELECT id FROM machines WHERE ownerUserId=?)
                AND taskId IN (SELECT id FROM tasks WHERE spaceId=?)`,
                [Date.now(), userId, spaceId]
            );
            if (!keepGrants)
                this.db.run(
                    'DELETE FROM machine_grants WHERE spaceId=? AND machineId IN (SELECT id FROM machines WHERE ownerUserId=?)',
                    [spaceId, userId]
                );
            this.db.run('UPDATE task_spaces SET revision=revision+1 WHERE spaceId=?', [spaceId]);
        }
    }
    /**
     * Server administrator: disables an account (its member credentials stop at once and it reaches no Organization; history and
     * memberships stay) or enables it again. Machine Space grants are kept for a re-enabled account; live claims are released.
     * Full-workspace grants the account held, and those on its machines, are deleted and not restored by enabling it.
     */
    setUserDisabled(actor: BackendPrincipal, userId: string, disabled: unknown): BackendUser {
        this.assertAdmin(actor);
        if (typeof disabled !== 'boolean') throw new BackendError('invalid');
        return this.db
            .transaction(() => {
                const row = this.userRow(userId);
                if ((row.disabledAt !== null) === disabled) return this.userView(row);
                if (disabled) {
                    const teams = this.db
                        .query("SELECT teamId FROM memberships WHERE userId=? AND role='admin'")
                        .all(userId) as { teamId: string }[];
                    if (teams.some(({ teamId }) => this.access.activeAdmins(teamId) <= 1))
                        throw new BackendError('conflict', 'An Organization keeps at least one administrator', {
                            key: 'daemon_4015ed59f45b',
                        });
                    const spaces = this.access.spacesOf(userId).map(space => space.id);
                    this.db.run('UPDATE users SET disabledAt=? WHERE id=?', [Date.now(), userId]);
                    this.revokeSpaces(userId, spaces, true);
                    // Unlike scoped grants, full workspace trust does not wait for the account to come back.
                    this.revokeWorkspaceGrants(actor, 'account-disabled', 'g.userId=? OR m.ownerUserId=?', [
                        userId,
                        userId,
                    ]);
                } else {
                    this.db.run('UPDATE users SET disabledAt=NULL WHERE id=?', [userId]);
                    this.db.run(
                        'UPDATE task_spaces SET revision=revision+1 WHERE spaceId IN (SELECT spaces.id FROM spaces JOIN memberships ON memberships.teamId=spaces.teamId WHERE memberships.userId=?)',
                        [userId]
                    );
                }
                this.audit(actor, disabled ? 'user.disabled' : 'user.enabled', null, userId, this.teamsOf(userId));
                return this.userView(this.userRow(userId));
            })
            .immediate();
    }
    /** Server administrator, for recovery: every member credential of the account is revoked and a new one returned once. */
    resetCredential(actor: BackendPrincipal, userId: string): { credential: BackendCredential } {
        this.assertAdmin(actor);
        return this.db
            .transaction(() => {
                this.userRow(userId);
                this.db.run(
                    "DELETE FROM credentials WHERE json_extract(principal,'$.kind')='client' AND json_extract(principal,'$.userId')=?",
                    [userId]
                );
                this.db.run('DELETE FROM browser_sessions WHERE userId=?', [userId]);
                this.db.run('DELETE FROM desktop_authorizations WHERE userId=? OR grantUserId=?', [userId, userId]);
                this.audit(actor, 'credential.reset', null, userId, this.teamsOf(userId));
                return { credential: this.issue({ backendId: this.backendId, kind: 'client', userId }) };
            })
            .immediate();
    }
    /** Account-level audit rows name the account's Organizations, so their administrators see them too. */
    private teamsOf(userId: string): { teamIds: string[] } {
        return {
            teamIds: (
                this.db.query('SELECT teamId FROM memberships WHERE userId=? ORDER BY teamId').all(userId) as {
                    teamId: string;
                }[]
            ).map(row => row.teamId),
        };
    }
    private userView(row: { id: string; name: string; disabledAt: number | null }): BackendUser {
        return { id: row.id, name: row.name, ...(row.disabledAt !== null && { disabled: true }) };
    }
    /** Organization-level membership: a precondition of Space access, not Space access itself (see `access`). */
    isMember(teamId: string, userId: string): boolean {
        return this.access.isMember(teamId, userId);
    }
    assertTeam(actor: BackendPrincipal, teamId: string): void {
        if (
            actor.backendId !== this.backendId ||
            actor.kind !== 'client' ||
            !this.access.isMember(teamId, actor.userId)
        )
            throw new BackendError('forbidden');
    }
    users(actor: BackendPrincipal, teamId?: string): BackendUser[] {
        if (teamId) {
            this.assertTeam(actor, teamId);
            const userId = (actor as { userId: string }).userId;
            // An administrator sees every active member. Anyone else sees themself and the people who share at least one Space
            // they reach, so a Selected Spaces member learns nothing of the rest of the Organization.
            if (this.access.isAdmin(teamId, userId))
                return this.db
                    .query(
                        'SELECT users.id, users.name FROM users JOIN memberships ON users.id=memberships.userId WHERE teamId=? AND users.disabledAt IS NULL ORDER BY users.id'
                    )
                    .all(teamId) as BackendUser[];
            return this.db
                .query(
                    `SELECT users.id, users.name FROM users JOIN memberships ON users.id=memberships.userId
                    WHERE memberships.teamId=?1 AND users.disabledAt IS NULL AND (users.id=?2 OR EXISTS (
                        SELECT 1 FROM spaces WHERE spaces.teamId=?1
                        AND ${spaceAccessSql('?2', 'spaces.id', 'spaces.teamId')}
                        AND ${spaceAccessSql('users.id', 'spaces.id', 'spaces.teamId')}))
                    ORDER BY users.id`
                )
                .all(teamId, userId) as BackendUser[];
        }
        this.assertAdmin(actor);
        return (
            this.db.query('SELECT id, name, disabledAt FROM users ORDER BY id').all() as {
                id: string;
                name: string;
                disabledAt: number | null;
            }[]
        ).map(row => this.userView(row));
    }
    teams(actor: BackendPrincipal): BackendTeam[] {
        if (actor.backendId !== this.backendId) throw new BackendError('forbidden');
        if (actor.kind === 'admin') return this.db.query('SELECT * FROM teams ORDER BY id').all() as BackendTeam[];
        if (actor.kind !== 'client') throw new BackendError('forbidden');
        return this.db
            .query(
                'SELECT teams.id, teams.name, memberships.role FROM teams JOIN memberships ON memberships.teamId=teams.id WHERE memberships.userId=? ORDER BY teams.id'
            )
            .all(actor.userId) as BackendTeam[];
    }
    memberships(actor: BackendPrincipal, teamId: string): BackendMembership[] {
        this.assertTeamAdmin(actor, teamId);
        const grants = this.db
            .query('SELECT userId, spaceId FROM membership_spaces WHERE teamId=? ORDER BY spaceId')
            .all(teamId) as { userId: string; spaceId: string }[];
        return (
            this.db
                .query('SELECT teamId, userId, role, spaceAccess FROM memberships WHERE teamId=? ORDER BY userId')
                .all(teamId) as BackendMembership[]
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
    auditEvents(
        actor: BackendPrincipal,
        options: { teamId?: string | null; after?: string | null; limit?: string | null }
    ): { events: BackendAuditEvent[]; nextAfter: number | null } {
        if (options.teamId) this.assertTeamAdmin(actor, options.teamId);
        else this.assertAdmin(actor);
        const after = options.after ? Number(options.after) : 0;
        const limit = options.limit ? Number(options.limit) : 100;
        if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500)
            throw new BackendError('invalid');
        const rows = this.db
            .query(
                // An Organization's events, and account events that name it among the account's Organizations.
                `SELECT * FROM audit_events WHERE seq>?1 ${options.teamId ? "AND (teamId=?3 OR EXISTS (SELECT 1 FROM json_each(audit_events.detail,'$.teamIds') WHERE value=?3))" : ''} ORDER BY seq LIMIT ?2`
            )
            .all(...(options.teamId ? [after, limit, options.teamId] : [after, limit])) as {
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
    spaceFor(
        actor: BackendPrincipal,
        spaceId: string
    ): { space: BackendSpace; machine?: { id: string; ownerUserId: string } } {
        const space = this.db
            .query('SELECT id, teamId, name, archivedAt FROM spaces WHERE id=?')
            .get(spaceId) as BackendSpace | null;
        if (!space) throw new BackendError('not_found');
        if (actor.backendId !== this.backendId) throw new BackendError('forbidden');
        if (actor.kind === 'client') {
            if (!this.access.canUseSpace(spaceId, actor.userId)) throw new BackendError('forbidden');
            return { space };
        }
        if (actor.kind !== 'worker') throw new BackendError('forbidden');
        const machine = this.db
            .query(
                `SELECT machines.id, machines.ownerUserId FROM machines
                JOIN machine_grants ON machine_grants.machineId=machines.id AND machine_grants.spaceId=?
                WHERE machines.id=? AND machines.revokedAt IS NULL`
            )
            .get(spaceId, actor.machineId) as { id: string; ownerUserId: string } | null;
        if (!machine || !this.access.canUseSpace(spaceId, machine.ownerUserId)) throw new BackendError('forbidden');
        return { space, machine };
    }
    /** The Spaces the client reaches, in every Organization. */
    spaces(actor: BackendPrincipal, includeArchived = false): BackendSpace[] {
        if (actor.backendId !== this.backendId || actor.kind !== 'client') throw new BackendError('forbidden');
        return this.access.spacesOf(actor.userId).filter(space => includeArchived || !space.archivedAt);
    }
    /** Organization administrators make shared Spaces; members with All Spaces reach them at once. */
    createSpace(actor: BackendPrincipal, teamId: string, name: string): BackendSpace {
        return this.db
            .transaction(() => {
                if (actor.backendId !== this.backendId || actor.kind !== 'client') throw new BackendError('forbidden');
                this.assertTeamAdmin(actor, teamId);
                const space = { id: id(), teamId, name: nameOf(name), archivedAt: null };
                this.db.run('INSERT INTO spaces (id,teamId,name) VALUES (?,?,?)', [space.id, teamId, space.name]);
                this.audit(actor, 'space.created', teamId, null, { spaceId: space.id });
                return space;
            })
            .immediate();
    }

    /** Archive freezes new work, retaining records and validated tails of work already dispatched. */
    assertSpaceWritable(spaceId: string): void {
        const row = this.db.query('SELECT archivedAt FROM spaces WHERE id=?').get(spaceId) as {
            archivedAt: number | null;
        } | null;
        if (!row) throw new BackendError('not_found');
        if (row.archivedAt !== null)
            throw new BackendError('conflict', 'Restore this Space before making changes', {
                key: 'daemon_ccb646c87b14',
            });
    }
    updateSpace(
        actor: BackendPrincipal,
        teamId: string,
        spaceId: string,
        changes: Record<string, unknown>
    ): BackendSpace {
        return this.db
            .transaction(() => {
                this.assertTeamAdmin(actor, teamId);
                const space = this.space(actor, spaceId);
                if (space.teamId !== teamId) throw new BackendError('forbidden');
                if (
                    Object.keys(changes).some(key => !['name', 'archived'].includes(key)) ||
                    !Object.keys(changes).length
                )
                    throw new BackendError('invalid');
                if (changes.archived !== undefined && typeof changes.archived !== 'boolean')
                    throw new BackendError('invalid');
                const name = changes.name === undefined ? space.name : nameOf(changes.name as string);
                const archivedAt =
                    changes.archived === undefined
                        ? (space.archivedAt ?? null)
                        : changes.archived
                          ? (space.archivedAt ?? Date.now())
                          : null;
                this.db.run('UPDATE spaces SET name=?, archivedAt=? WHERE id=?', [name, archivedAt, spaceId]);
                this.audit(actor, 'space.updated', teamId, null, { spaceId, name, archivedAt });
                return this.space(actor, spaceId);
            })
            .immediate();
    }
    space(actor: BackendPrincipal, spaceId: string): BackendSpace {
        if (actor.kind !== 'client') throw new BackendError('forbidden');
        return this.spaceFor(actor, spaceId).space;
    }
    close(): void {
        this.db.close();
    }
}

function backfillMachineChats(db: Database): void {
    const hasLegacyChats = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chats'").get();
    if (hasLegacyChats) {
        db.run(`
            INSERT OR IGNORE INTO machine_chats (id, spaceId, machineId, projectId, ownerUserId, runStatus, createdAt, updatedAt)
            SELECT c.id, c.spaceId, c.machineId, '', c.creatorUserId, c.runStatus, c.createdAt, c.updatedAt
            FROM chats c
            WHERE NOT EXISTS (SELECT 1 FROM backend_chat_dispositions d WHERE d.chatId = c.id AND d.deletedAt IS NOT NULL)
        `);
        db.run(`
            INSERT OR IGNORE INTO machine_chat_tasks (chatId, taskId)
            SELECT ct.chatId, ct.taskId FROM chat_tasks ct JOIN machine_chats mc ON mc.id = ct.chatId
        `);
    }
    db.run(`
        INSERT OR IGNORE INTO machine_chats (id, spaceId, machineId, projectId, ownerUserId, runStatus, createdAt, updatedAt)
        SELECT l.localChatId, l.spaceId, l.machineId, '', l.ownerUserId, l.runStatus, l.createdAt, l.updatedAt
        FROM task_local_chats l
    `);
    db.run(`
        INSERT OR IGNORE INTO machine_chat_tasks (chatId, taskId)
        SELECT l.localChatId, l.taskId FROM task_local_chats l JOIN machine_chats mc ON mc.id = l.localChatId
    `);
    db.run('DELETE FROM task_local_chats');
}
