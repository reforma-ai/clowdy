import { Database } from 'bun:sqlite';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';

import {
    ACCOUNT_EMAIL_SCHEMA,
    AUTH_SCHEMA,
    ORGANIZATION_ICON_SCHEMA,
    PERSONAL_ORGANIZATION_SCHEMA,
    PERSONAL_SPACE_SCHEMA,
    SIGNUP_SCHEMA,
    SOCIAL_SCHEMA,
    SPACE_ICON_SCHEMA,
} from './authSchema';
import { AUTOMATION_DEVICE_CHECKS_SCHEMA } from './automationDevices/schema';
import { AUTOMATIONS_SCHEMA } from './automations/schema';
import { CLIENT_CODE_REVISION_SCHEMA, CLIENT_NUMBER_MATCH_SCHEMA, CLIENT_TRUST_SCHEMA } from './clientTrustSchema';
import { IDEMPOTENCY_SCHEMA } from './idempotencySchema';
import { INTEGRATIONS_SCHEMA } from './integrations/schema';
import {
    INVITATION_SCHEMA,
    INVITATION_TARGET_IF_NOT_EXISTS_SCHEMA,
    INVITATION_TARGET_SCHEMA,
} from './invitationsSchema';
import {
    MACHINE_CONTROLLER_SCHEMA,
    MACHINE_SCHEMA,
    MACHINE_WORKSPACE_EPOCH_SCHEMA,
    MACHINE_WORKSPACE_SCHEMA,
    ORGANIZATION_RESOURCE_ACCESS_SCHEMA,
    USER_MACHINE_PREFERENCES_SCHEMA,
} from './machineSchema';
import {
    MCP_SCHEMA,
    ORGANIZATION_RESOURCE_ACCESS_V45_SCHEMA,
    ORGANIZATION_RESOURCE_ACCESS_V52_SCHEMA,
    ORGANIZATION_SERVICE_USERS_SCHEMA,
} from './mcpSchema';
import { MEMORY_SCHEMA } from './memorySchema';
import { PUSH_DELIVERIES_SCHEMA, PUSH_SCHEMA, PUSH_STATUS_SCHEMA, WEB_PUSH_SCHEMA } from './push/schema';
import {
    ATTACHMENT_DELETION_SCHEMA,
    FOLDER_ADDRESSES_SCHEMA,
    TASK_ASSIGNEES_SCHEMA,
    TASK_EVENTS_SCHEMA,
    TASK_INDEX_SCHEMA,
    TASK_REFERENCES_SCHEMA,
    TASK_SCHEMA,
} from './taskSchema';
import { USAGE_SCHEMA } from './usageSchema';

export const SCHEMA_VERSION = 58;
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

/** v44: optional desktop identity metadata and explicit enrollment links. */
function addDesktopSessionMetadata(db: Database): void {
    for (const [table, additions] of [
        ['session_metadata', ['platform', 'machineId']],
        ['desktop_authorizations', ['deviceName', 'platform']],
        ['pairings', ['linkCredentialId']],
    ] as const) {
        const columns = db.query(`PRAGMA table_info(${table})`).all() as { name: string }[];
        for (const name of additions)
            if (!columns.some(column => column.name === name))
                db.exec(`ALTER TABLE ${table} ADD COLUMN "${name}" TEXT`);
    }
    db.exec('CREATE INDEX IF NOT EXISTS session_metadata_machine ON session_metadata("machineId")');
}

export function openBackendSqlite(directory: string): { db: Database; upgradeBackup?: string } {
    let upgradeBackup: string | undefined;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const db = new Database(join(directory, 'backend.sqlite'), { create: true });
    db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
    const version = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version;
    const existing = db.query("SELECT 1 FROM sqlite_master WHERE name='identity'").get();
    if (existing && version === 9) upgradeBackup = upgradeFromV9(db, directory);
    if (existing && (version === 9 || version === 10)) {
        const backup = join(directory, `backend.v10-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            const current = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version;
            if (current === 10) {
                db.exec(AUTH_SCHEMA);
                db.exec(
                    "INSERT INTO credential_lifecycle SELECT hash, lower(hex(randomblob(16))), json_extract(principal,'$.userId'), NULL FROM credentials WHERE json_extract(principal,'$.kind')='client'"
                );
                db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                    Date.now(),
                    JSON.stringify({ kind: 'system' }),
                    'backend.upgraded',
                    JSON.stringify({ from: 10, to: 11, backup: basename(backup) }),
                ]);
                db.exec('PRAGMA user_version=11');
            }
        }).immediate();
        upgradeBackup ??= backup;
    } else if (existing && version > SCHEMA_VERSION)
        throw new Error('The backend database was made by a newer version; run that version or restore its backup');
    else if (existing && version < 11)
        throw new Error('The backend database was made by an earlier version; start the backend on an empty directory');
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 11) {
        const backup = join(directory, `backend.v11-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 11) return;
            db.exec(INVITATION_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 11, to: 12, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=12');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 12) {
        const backup = join(directory, `backend.v12-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 12) return;
            db.exec('ALTER TABLE spaces ADD COLUMN archivedAt INTEGER');
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 12, to: 13, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=13');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 13) {
        const backup = join(directory, `backend.v13-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 13) return;
            if (
                !(db.query('PRAGMA table_info(invitations)').all() as { name: string }[]).some(
                    column => column.name === 'issuer'
                )
            )
                db.exec('ALTER TABLE invitations ADD COLUMN issuer TEXT');
            // Recover issuing authority from the transactional audit; unknown provenance stays unusable.
            db.exec(`UPDATE invitations SET issuer=(SELECT actor FROM audit_events
                    WHERE action='invitation.issued' AND teamId=invitations.teamId
                    AND json_extract(detail,'$.id')=invitations.id ORDER BY seq LIMIT 1)`);
            db.exec('PRAGMA user_version=14');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 14) {
        const backup = join(directory, `backend.v14-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 14) return;
            // Existing accounts keep their usernames and IDs; none has a verified email yet.
            db.exec(ACCOUNT_EMAIL_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 14, to: 15, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=15');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 15) {
        const backup = join(directory, `backend.v15-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 15) return;
            // Only new tables: no existing account gets a provider identity without connecting one itself.
            db.exec(SOCIAL_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 15, to: 16, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=16');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 16) {
        const backup = join(directory, `backend.v16-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            db.exec(SIGNUP_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 16, to: 17, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=17');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 17) {
        const backup = join(directory, `backend.v17-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            db.exec(PERSONAL_ORGANIZATION_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 17, to: 18, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=18');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 18) {
        const backup = join(directory, `backend.v18-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            db.exec(PROFILE_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 18, to: 19, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=19');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 19) {
        const backup = join(directory, `backend.v19-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 19) return;
            db.exec(ORGANIZATION_ROUTE_SCHEMA);
            for (const team of db.query('SELECT id FROM teams').all() as { id: string }[])
                allocateOrganizationRoute(db, team.id);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 19, to: 20, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=20');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 20) {
        const backup = join(directory, `backend.v20-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 20) return;
            // Only a new, empty table: existing shares, restrictions and Space grants keep their scoped meaning, and
            // nobody gains full workspace access. Earlier binaries refuse v21, so none of them can bypass its revocations.
            db.exec(MACHINE_SCHEMA);
            db.exec(MACHINE_WORKSPACE_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 20, to: 21, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=21');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 21) {
        const backup = join(directory, `backend.v21-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 21) return;
            db.exec(MACHINE_WORKSPACE_EPOCH_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 21, to: 22, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=22');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 22) {
        const backup = join(directory, `backend.v22-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 22) return;
            db.exec(`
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
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 22, to: 23, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=23');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 23) {
        const backup = join(directory, `backend.v23-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 23) return;
            db.exec(TASK_SCHEMA);
            backfillMachineChats(db);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 23, to: 24, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=24');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 24) {
        const backup = join(directory, `backend.v24-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 24) return;
            db.exec(TASK_SCHEMA);
            backfillMachineChats(db);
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
                db.exec(`DROP TABLE IF EXISTS ${table}`);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 24, to: 25, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=25');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 25) {
        const backup = join(directory, `backend.v25-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 25) return;
            const machineColumns = db.query('PRAGMA table_info(machines)').all() as { name: string }[];
            if (!machineColumns.some(column => column.name === 'controllerRequired'))
                db.exec('ALTER TABLE machines ADD COLUMN controllerRequired INTEGER NOT NULL DEFAULT 0');
            db.exec(MACHINE_CONTROLLER_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 25, to: 26, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=26');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 26) {
        const backup = join(directory, `backend.v26-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 26) return;
            const authColumns = db.query('PRAGMA table_info(desktop_authorizations)').all() as {
                name: string;
            }[];
            if (!authColumns.some(column => column.name === 'grantHash'))
                db.exec('ALTER TABLE desktop_authorizations ADD COLUMN grantHash TEXT');
            if (!authColumns.some(column => column.name === 'grantUserId'))
                db.exec('ALTER TABLE desktop_authorizations ADD COLUMN grantUserId TEXT REFERENCES users(id)');
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 26, to: 27, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=27');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 27) {
        const backup = join(directory, `backend.v27-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 27) return;
            addAccountLocales(db);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 27, to: 28, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=28');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 28) {
        const backup = join(directory, `backend.v28-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 28) return;
            db.exec(TASK_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 28, to: 29, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=29');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 29) {
        const backup = join(directory, `backend.v29-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 29) return;
            db.exec(PERSONAL_SPACE_SCHEMA);
            db.exec(SPACE_ICON_SCHEMA);
            db.run(`
                INSERT OR IGNORE INTO personal_spaces (userId, spaceId)
                SELECT po.userId, s.id
                FROM personal_organizations po
                JOIN spaces s ON s.teamId = po.teamId AND s.name = 'Personal' AND s.archivedAt IS NULL
                WHERE s.rowid = (
                    SELECT s2.rowid FROM spaces s2
                    WHERE s2.teamId = po.teamId AND s2.name = 'Personal' AND s2.archivedAt IS NULL
                    ORDER BY s2.rowid LIMIT 1
                )
            `);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 29, to: 30, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=30');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 30) {
        const backup = join(directory, `backend.v30-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 30) return;
            db.exec(INVITATION_TARGET_IF_NOT_EXISTS_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 30, to: 31, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=31');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 31) {
        const backup = join(directory, `backend.v31-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 31) return;
            db.exec(MEMORY_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 31, to: 32, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=32');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 32) {
        const backup = join(directory, `backend.v32-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 32) return;
            db.exec(ATTACHMENT_DELETION_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 32, to: 33, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=33');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 33) {
        const backup = join(directory, `backend.v33-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 33) return;
            db.exec(CLIENT_TRUST_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 33, to: 34, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=34');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 34) {
        const backup = join(directory, `backend.v34-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 34) return;
            db.exec(CLIENT_NUMBER_MATCH_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 34, to: 35, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=35');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 35) {
        const backup = join(directory, `backend.v35-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 35) return;
            db.exec(CLIENT_CODE_REVISION_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 35, to: 36, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=36');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 36) {
        const backup = join(directory, `backend.v36-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 36) return;
            db.exec(IDEMPOTENCY_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 36, to: 37, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=37');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 37) {
        const backup = join(directory, `backend.v37-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 37) return;
            db.exec(TASK_EVENTS_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 37, to: 38, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=38');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 38) {
        const backup = join(directory, `backend.v38-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 38) return;
            db.exec(`ALTER TABLE task_references RENAME TO task_references_v38;
                ${TASK_REFERENCES_SCHEMA}
                INSERT INTO task_references (taskId, position, folderId, path)
                    SELECT taskId, position, folderId, path FROM task_references_v38;
                DROP TABLE task_references_v38;`);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 38, to: 39, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=39');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 39) {
        const backup = join(directory, `backend.v39-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 39) return;
            db.exec(`DROP TABLE IF EXISTS task_ai_assignees;
                DROP TABLE IF EXISTS space_ai_members;`);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 39, to: 40, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=40');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 40) {
        const backup = join(directory, `backend.v40-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 40) return;
            db.exec(TASK_INDEX_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 40, to: 41, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=41');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 41) {
        const backup = join(directory, `backend.v41-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 41) return;
            db.exec(FOLDER_ADDRESSES_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 41, to: 42, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=42');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 42) {
        const backup = join(directory, `backend.v42-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 42) return;
            db.exec(ORGANIZATION_RESOURCE_ACCESS_SCHEMA);
            db.exec(USER_MACHINE_PREFERENCES_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 42, to: 43, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=43');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 43) {
        const backup = join(directory, `backend.v43-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 43) return;
            db.exec(ORGANIZATION_ICON_SCHEMA);
            addDesktopSessionMetadata(db);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 43, to: 44, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=44');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 44) {
        const backup = join(directory, `backend.v44-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 44) return;
            db.exec(`
                DROP INDEX IF EXISTS organization_resource_access_resource;
                DROP INDEX IF EXISTS organization_resource_members_user;
                ALTER TABLE organization_resource_members RENAME TO organization_resource_members_v44;
                ALTER TABLE organization_resource_access RENAME TO organization_resource_access_v44;
                ALTER TABLE organization_resource_epochs RENAME TO organization_resource_epochs_v44;
                ${ORGANIZATION_RESOURCE_ACCESS_V45_SCHEMA}
                INSERT INTO organization_resource_access (teamId, resourceType, resourceId, mode, updatedAt)
                    SELECT teamId, resourceType, resourceId, mode, updatedAt FROM organization_resource_access_v44;
                INSERT INTO organization_resource_members (teamId, resourceType, resourceId, userId)
                    SELECT teamId, resourceType, resourceId, userId FROM organization_resource_members_v44;
                INSERT INTO organization_resource_epochs (teamId, resourceType, resourceId, epoch)
                    SELECT teamId, resourceType, resourceId, epoch FROM organization_resource_epochs_v44;
                DROP TABLE organization_resource_members_v44;
                DROP TABLE organization_resource_access_v44;
                DROP TABLE organization_resource_epochs_v44;
                ${MCP_SCHEMA}
            `);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 44, to: 45, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=45');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 45) {
        const backup = join(directory, `backend.v45-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 45) return;
            backfillBacklogStatuses(db);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 45, to: 46, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=46');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 46) {
        const backup = join(directory, `backend.v46-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 46) return;
            db.exec(USAGE_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 46, to: 47, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=47');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 47) {
        const backup = join(directory, `backend.v47-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 47) return;
            db.exec(PUSH_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 47, to: 48, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=48');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 48) {
        const backup = join(directory, `backend.v48-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 48) return;
            const columns = db.query('PRAGMA table_info(push_registrations)').all() as { name: string }[];
            if (!columns.some(column => column.name === 'drawsStatus')) db.exec(PUSH_STATUS_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 48, to: 49, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=49');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 49) {
        const backup = join(directory, `backend.v49-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 49) return;
            db.exec(PUSH_DELIVERIES_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 49, to: 50, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=50');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 50) {
        const backup = join(directory, `backend.v50-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 50) return;
            db.exec(WEB_PUSH_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 50, to: 51, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=51');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 51) {
        const backup = join(directory, `backend.v51-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 51) return;
            db.exec(ORGANIZATION_SERVICE_USERS_SCHEMA);
            backfillOrganizationAutomationsUsers(db);
            db.exec(`
                DROP INDEX IF EXISTS organization_resource_access_resource;
                DROP INDEX IF EXISTS organization_resource_members_user;
                ALTER TABLE organization_resource_members RENAME TO organization_resource_members_v51;
                ALTER TABLE organization_resource_access RENAME TO organization_resource_access_v51;
                ALTER TABLE organization_resource_epochs RENAME TO organization_resource_epochs_v51;
                ${ORGANIZATION_RESOURCE_ACCESS_V52_SCHEMA}
                INSERT INTO organization_resource_access (teamId, resourceType, resourceId, mode, updatedAt)
                    SELECT teamId, resourceType, resourceId,
                        CASE
                            WHEN mode = 'owner' AND resourceType = 'machine' THEN 'automations'
                            WHEN mode IN ('owner', 'admins') THEN 'selected'
                            ELSE mode
                        END,
                        updatedAt
                    FROM organization_resource_access_v51;
                INSERT INTO organization_resource_members (teamId, resourceType, resourceId, userId)
                    SELECT teamId, resourceType, resourceId, userId FROM organization_resource_members_v51;
                INSERT OR IGNORE INTO organization_resource_members (teamId, resourceType, resourceId, userId)
                    SELECT a.teamId, a.resourceType, a.resourceId, m.userId
                    FROM organization_resource_access_v51 a
                    JOIN memberships m ON m.teamId = a.teamId AND m.role = 'admin'
                    JOIN users u ON u.id = m.userId AND u.disabledAt IS NULL
                    WHERE a.mode = 'admins'
                      AND NOT EXISTS (SELECT 1 FROM organization_service_users osu WHERE osu.userId = m.userId);
                INSERT INTO organization_resource_epochs (teamId, resourceType, resourceId, epoch)
                    SELECT teamId, resourceType, resourceId, epoch FROM organization_resource_epochs_v51;
                DROP TABLE organization_resource_members_v51;
                DROP TABLE organization_resource_access_v51;
                DROP TABLE organization_resource_epochs_v51;
            `);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 51, to: 52, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=52');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 52) {
        const backup = join(directory, `backend.v52-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 52) return;
            db.exec(AUTOMATION_DEVICE_CHECKS_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 52, to: 53, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=53');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 53) {
        const backup = join(directory, `backend.v53-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 53) return;
            db.exec(AUTOMATIONS_SCHEMA);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 53, to: 54, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=54');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 54) {
        const backup = join(directory, `backend.v54-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 54) return;
            moveAssigneesToList(db);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 54, to: 55, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=55');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 55) {
        const backup = join(directory, `backend.v55-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 55) return;
            addTaskRuns(db);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 55, to: 56, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=56');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 56) {
        const backup = join(directory, `backend.v56-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 56) return;
            addEventRuns(db);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 56, to: 57, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=57');
        }).immediate();
        upgradeBackup ??= backup;
    }
    if (existing && (db.query('PRAGMA user_version').get() as { user_version: number }).user_version === 57) {
        const backup = join(directory, `backend.v57-${Date.now()}-${randomBytes(4).toString('hex')}.sqlite`);
        db.run('VACUUM INTO ?', [backup]);
        chmodSync(backup, 0o600);
        db.transaction(() => {
            if ((db.query('PRAGMA user_version').get() as { user_version: number }).user_version !== 57) return;
            addSharedAccounts(db);
            db.run('INSERT INTO audit_events (at,actor,action,detail) VALUES (?,?,?,?)', [
                Date.now(),
                JSON.stringify({ kind: 'system' }),
                'backend.upgraded',
                JSON.stringify({ from: 57, to: 58, backup: basename(backup) }),
            ]);
            db.exec('PRAGMA user_version=58');
        }).immediate();
        upgradeBackup ??= backup;
    }
    db.exec(CORE_SCHEMA);
    if (!existing) {
        db.exec(V10_TABLES);
        db.exec(ORGANIZATION_ROUTE_SCHEMA);
        db.exec(AUTH_SCHEMA);
        db.exec(INVITATION_SCHEMA);
        db.exec(INVITATION_TARGET_SCHEMA);
        db.exec(ACCOUNT_EMAIL_SCHEMA);
        db.exec(SOCIAL_SCHEMA);
        db.exec(SIGNUP_SCHEMA);
        db.exec(PERSONAL_ORGANIZATION_SCHEMA);
        db.exec(PERSONAL_SPACE_SCHEMA);
        db.exec(SPACE_ICON_SCHEMA);
        db.exec(ORGANIZATION_ICON_SCHEMA);
        db.exec(PROFILE_SCHEMA);
        addAccountLocales(db);
    }
    db.exec(MACHINE_SCHEMA);
    db.exec(ORGANIZATION_SERVICE_USERS_SCHEMA);
    db.exec(ORGANIZATION_RESOURCE_ACCESS_V52_SCHEMA);
    db.exec(USER_MACHINE_PREFERENCES_SCHEMA);
    db.exec(MCP_SCHEMA);
    db.exec(USAGE_SCHEMA);
    db.exec(PUSH_SCHEMA);
    db.exec(PUSH_DELIVERIES_SCHEMA);
    db.exec(WEB_PUSH_SCHEMA);
    db.exec(AUTOMATION_DEVICE_CHECKS_SCHEMA);
    db.exec(AUTOMATIONS_SCHEMA);
    db.exec(INTEGRATIONS_SCHEMA);
    if (!existing) {
        db.exec(PUSH_STATUS_SCHEMA);
        db.exec(MACHINE_WORKSPACE_SCHEMA);
        db.exec(MACHINE_WORKSPACE_EPOCH_SCHEMA);
        db.exec(MACHINE_CONTROLLER_SCHEMA);
        db.exec(CLIENT_TRUST_SCHEMA);
        db.exec(CLIENT_NUMBER_MATCH_SCHEMA);
        db.exec(CLIENT_CODE_REVISION_SCHEMA);
    }
    db.exec(TASK_SCHEMA);
    db.exec(FOLDER_ADDRESSES_SCHEMA);
    db.exec(TASK_INDEX_SCHEMA);
    db.exec(ATTACHMENT_DELETION_SCHEMA);
    db.exec(MEMORY_SCHEMA);
    db.exec(IDEMPOTENCY_SCHEMA);
    const taskColumns = db.query('PRAGMA table_info(tasks)').all() as { name: string }[];
    if (!taskColumns.some(column => column.name === 'priority'))
        db.exec("ALTER TABLE tasks ADD COLUMN priority TEXT CHECK(priority IN ('urgent','high','medium','low'))");
    if (!taskColumns.some(column => column.name === 'estimate'))
        db.exec("ALTER TABLE tasks ADD COLUMN estimate TEXT CHECK(estimate IN ('xs','s','m','l','xl'))");
    db.exec(
        'CREATE TABLE IF NOT EXISTS scoped_settings (scope TEXT NOT NULL, subjectId TEXT NOT NULL, value TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(scope, subjectId))'
    );
    db.exec(`
        CREATE TABLE IF NOT EXISTS github_installations (installationId INTEGER PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id));
        CREATE TABLE IF NOT EXISTS github_grants (spaceId TEXT NOT NULL REFERENCES spaces(id), repository TEXT NOT NULL, value TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(spaceId,repository));
        CREATE TABLE IF NOT EXISTS github_authorizations (hash TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
    return { db, upgradeBackup };
}

/** A run can be about a task, and a change of a task can start one. */
function addTaskRuns(db: Database): void {
    const columns = db.query('PRAGMA table_info(automation_runs)').all() as { name: string }[];
    if (!columns.some(({ name }) => name === 'taskId'))
        db.exec(`
            ALTER TABLE automation_runs ADD COLUMN "triggerWhen" TEXT;
            ALTER TABLE automation_runs ADD COLUMN "taskId" TEXT;
            ALTER TABLE automation_runs ADD COLUMN "taskKey" TEXT;
            ALTER TABLE automation_runs ADD COLUMN "taskTitle" TEXT;
            ALTER TABLE automation_runs ADD COLUMN depth INTEGER NOT NULL DEFAULT 1;
            ALTER TABLE automation_runs ADD COLUMN "causedBy" TEXT;
        `);
    const calls = db.query('PRAGMA table_info(automation_calls)').all() as { name: string }[];
    // How many failures a row stands for is counted when the list is read.
    if (calls.some(({ name }) => name === 'failures')) db.exec('ALTER TABLE automation_calls DROP COLUMN failures');
}

/** An event of a connected service can start a run, and what a run is about is a task or something in such a service. */
function addEventRuns(db: Database): void {
    const columns = db.query('PRAGMA table_info(automation_runs)').all() as { name: string }[];
    if (!columns.some(({ name }) => name === 'subjectKey'))
        db.exec(`
            ALTER TABLE automation_runs ADD COLUMN "subjectKey" TEXT;
            ALTER TABLE automation_runs ADD COLUMN event TEXT;
            ALTER TABLE automation_runs ADD COLUMN outsider INTEGER NOT NULL DEFAULT 0;
            UPDATE automation_runs SET "subjectKey"="taskId";
        `);
    db.exec(AUTOMATIONS_SCHEMA);
    db.exec(INTEGRATIONS_SCHEMA);
}

/** Accounts of a service can share one address for their events, and a run keeps the commit it is about. */
function addSharedAccounts(db: Database): void {
    const has = (table: string, column: string) =>
        (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(({ name }) => name === column);
    if (!has('integration_connections', 'accountKey'))
        db.exec('ALTER TABLE integration_connections ADD COLUMN "accountKey" TEXT');
    if (!has('automation_runs', 'checkout')) db.exec('ALTER TABLE automation_runs ADD COLUMN checkout TEXT');
    db.exec(INTEGRATIONS_SCHEMA);
}

/** The one person a task had becomes the first of its list. `tasks.assigneeUserId` stays as it was (`TASK_SCHEMA`). */
function moveAssigneesToList(db: Database): void {
    db.exec(TASK_ASSIGNEES_SCHEMA);
    db.exec(`
        INSERT OR IGNORE INTO task_assignees (taskId, position, kind, assigneeId, name)
        SELECT t.id, 0, 'user', u.id, u.name FROM tasks t JOIN users u ON u.id = t.assigneeUserId;
    `);
}

function backfillOrganizationAutomationsUsers(db: Database): void {
    const teams = db
        .query(
            `SELECT t.id
             FROM teams t
             WHERE NOT EXISTS (SELECT 1 FROM personal_organizations p WHERE p.teamId = t.id)
               AND NOT EXISTS (
                   SELECT 1 FROM organization_service_users osu
                   WHERE osu.teamId = t.id AND osu.serviceKind = 'automations'
               )
             ORDER BY t.id`
        )
        .all() as { id: string }[];
    for (const { id: teamId } of teams) {
        const userId = randomUUID();
        db.run('INSERT INTO users (id, name) VALUES (?, ?)', [userId, 'Automations']);
        db.run('INSERT INTO organization_service_users (teamId, serviceKind, userId) VALUES (?, ?, ?)', [
            teamId,
            'automations',
            userId,
        ]);
        db.run('INSERT INTO memberships (teamId, userId, role, spaceAccess) VALUES (?, ?, ?, ?)', [
            teamId,
            userId,
            'member',
            'all',
        ]);
    }
}

function backfillBacklogStatuses(db: Database): void {
    const missing = db
        .query(
            `SELECT ts.spaceId, MIN(s.position) AS minPosition
             FROM task_spaces ts
             LEFT JOIN task_statuses s ON s.spaceId = ts.spaceId
             WHERE NOT EXISTS (
                 SELECT 1 FROM task_statuses b WHERE b.spaceId = ts.spaceId AND b.category = 'backlog'
             )
             GROUP BY ts.spaceId`
        )
        .all() as { spaceId: string; minPosition: number | null }[];
    for (const { spaceId, minPosition } of missing) {
        if (minPosition !== null && minPosition <= 0) {
            db.run('UPDATE task_statuses SET position = position + ? WHERE spaceId = ?', [1 - minPosition, spaceId]);
        }
        db.run(
            "INSERT INTO task_statuses (id, spaceId, name, category, position) VALUES (?, ?, 'Backlog', 'backlog', 0)",
            [`sts_${randomUUID()}`, spaceId]
        );
        db.run('UPDATE task_spaces SET revision = revision + 1 WHERE spaceId = ?', [spaceId]);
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
