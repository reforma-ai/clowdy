import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendClientTrust } from '../src/backend/clientTrust';
import { digest } from '../src/backend/crypto';
import { MACHINE_SCHEMA } from '../src/backend/machineSchema';
import { BackendMachines } from '../src/backend/machines';
import { SQLITE_SCHEMA, TABLES } from '../src/backend/postgres/sqliteSchema';
import { SCHEMA_VERSION } from '../src/backend/sqlite';
import { BackendStore } from '../src/backend/store';
import { TASK_SCHEMA } from '../src/backend/taskSchema';
import { BackendTasks } from '../src/backend/tasks';

const V9_CHAT_SCHEMA = `
    CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), machineId TEXT NOT NULL REFERENCES machines(id),
        visibility TEXT NOT NULL CHECK(visibility IN ('private','team')), creatorUserId TEXT NOT NULL REFERENCES users(id),
        title TEXT NOT NULL, folderId TEXT REFERENCES space_folders(id), workspace TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending','ready','failed')), error TEXT, runStatus TEXT,
        seq INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS chat_tasks (chatId TEXT NOT NULL REFERENCES chats(id), taskId TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(chatId, taskId));
`;

import type { BackendPrincipal } from '@clowdy/protocol';

const cleanup: (() => unknown)[] = [];
const DROP_ACCOUNT_CLIENT_TRUST = `
    DROP TABLE client_trust_requests;
    DROP TABLE client_trust;
    DROP TABLE client_trust_anchors;
    DROP TABLE session_metadata;
`;
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

/** Historical schema preparation and migration-internal inspection use a separate short-lived connection. */
function withSqlite<T>(store: BackendStore, work: (db: Database) => T): T {
    const db = new Database(join(store.directory, 'backend.sqlite'));
    try {
        return work(db);
    } finally {
        db.close();
    }
}

/** The identity tables exactly as backend v9 made them; the machine, task and chat tables are unchanged since. */
const V9_CORE = `
    CREATE TABLE identity (id TEXT PRIMARY KEY);
    CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE memberships (teamId TEXT REFERENCES teams(id), userId TEXT REFERENCES users(id), role TEXT NOT NULL CHECK(role IN ('admin','member')), PRIMARY KEY(teamId,userId));
    CREATE TABLE spaces (id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id), name TEXT NOT NULL);
    CREATE TABLE credentials (hash TEXT PRIMARY KEY, principal TEXT NOT NULL);
`;

/** The task tables before v55, when a task had one person and no list. */
const SINGLE_ASSIGNEE_TASKS = `${TASK_SCHEMA} DROP TABLE task_assignees;`;

/** A populated, disposable v9 database: two members of one Organization, a Space with a task and a private chat. */
function v9Fixture(prepare?: (db: Database) => void) {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-v9-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const db = new Database(join(directory, 'backend.sqlite'), { create: true });
    db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;');
    db.exec(V9_CORE + MACHINE_SCHEMA + SINGLE_ASSIGNEE_TASKS + V9_CHAT_SCHEMA);
    db.exec(
        'CREATE TABLE scoped_settings (scope TEXT NOT NULL, subjectId TEXT NOT NULL, value TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(scope, subjectId))'
    );
    const backendId = 'bk_v9';
    db.run('INSERT INTO identity VALUES (?)', [backendId]);
    db.run("INSERT INTO users VALUES ('usr_ada','Ada'),('usr_bob','Bob')");
    db.run("INSERT INTO teams VALUES ('team_acme','Acme')");
    db.run("INSERT INTO memberships VALUES ('team_acme','usr_ada','admin'),('team_acme','usr_bob','member')");
    db.run("INSERT INTO spaces VALUES ('space_web','team_acme','Web')");
    const credential = (token: string, principal: BackendPrincipal) =>
        db.run('INSERT INTO credentials VALUES (?,?)', [digest(token), JSON.stringify(principal)]);
    credential('ada-token', { backendId, kind: 'client', userId: 'usr_ada' });
    credential('bob-token', { backendId, kind: 'client', userId: 'usr_bob' });
    credential('admin-token', { backendId, kind: 'admin' });
    db.run("INSERT INTO task_spaces VALUES ('space_web','WEB',2,5)");
    db.run("INSERT INTO task_statuses VALUES ('sts_todo','space_web','To do','todo',0)");
    db.run(
        `INSERT INTO tasks VALUES ('tsk_1','space_web',1,'Launch','Old task','sts_todo',NULL,'usr_bob',?,1,1,NULL,3)`,
        [JSON.stringify({ kind: 'user', userId: 'usr_ada' })]
    );
    db.run(
        `INSERT INTO machines (id, machineKey, name, ownerUserId, platform, arch, createdAt) VALUES ('mch_bob','key','Box','usr_bob','linux','x64',0)`
    );
    db.run(
        `INSERT INTO chats (id, spaceId, machineId, visibility, creatorUserId, title, workspace, state, createdAt, updatedAt)
        VALUES ('chat_bob','space_web','mch_bob','private','usr_bob','Mine','{"mode":"root"}','ready',0,0)`
    );
    prepare?.(db);
    db.exec('DROP TABLE IF EXISTS organization_routes');
    db.exec('PRAGMA user_version=9');
    db.close();
    return { directory, backendId };
}
const backupsIn = (directory: string) =>
    readdirSync(directory).filter(name => /^backend\.v9-\d+-[0-9a-f]{8}\.sqlite$/.test(name));
const versionOf = (path: string) => {
    const db = new Database(path, { readonly: true });
    try {
        return (db.query('PRAGMA user_version').get() as { user_version: number }).user_version;
    } finally {
        db.close();
    }
};

test('v34 keeps an issued legacy confirmation code through the number matching upgrade', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-match-upgrade-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    let store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    const { client, user } = (await store.db.write(tx => store.bootstrap(tx)))!;
    const credentialId = await store.db.read(tx => store.credentialId(tx, client.token));
    const trust = new BackendClientTrust(store);
    const machines = new BackendMachines(store);
    const issued = await store.db.write(async tx => {
        const pairing = await machines.createPairing(tx, client.principal);
        const paired = await machines.pair(tx, {
            code: pairing.code,
            machineKey: crypto.randomUUID(),
            name: 'Anchor',
            platform: 'linux',
            arch: 'arm64',
        });
        const request = await trust.request(tx, user.id, credentialId);
        const { code } = await trust.physicalCode(tx, paired.credential.token, request.id);
        return { request, code };
    });
    await store.close();
    const path = join(directory, 'backend.sqlite');
    const raw = new Database(path);
    raw.exec(`
        ALTER TABLE client_trust_requests DROP COLUMN "matchNumber";
        ALTER TABLE client_trust_requests DROP COLUMN "matchAttempts";
        ALTER TABLE client_trust_requests DROP COLUMN "codeRevision";
        PRAGMA user_version=34;
    `);
    raw.close();
    store = await BackendStore.openSqlite(directory);
    const migratedTrust = new BackendClientTrust(store);
    expect(versionOf(store.upgradeBackup!)).toBe(34);
    expect(versionOf(path)).toBe(SCHEMA_VERSION);
    expect((await store.db.read(tx => migratedTrust.status(tx, user.id, credentialId))).requests).toEqual([
        issued.request,
    ]);
    expect(
        await store.db.write(tx => migratedTrust.confirm(tx, user.id, credentialId, issued.request.id, issued.code))
    ).toBe(true);
});

test('a populated v9 database upgrades with a backup and keeps identities, data and All Spaces access', async () => {
    const { directory, backendId } = v9Fixture();
    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    expect(store.backendId).toBe(backendId);
    expect(versionOf(join(directory, 'backend.sqlite'))).toBe(SCHEMA_VERSION);
    // The backup is a readable v9 database, private to the owner, with the original rows.
    const [backup] = backupsIn(directory);
    expect(store.upgradeBackup).toBe(join(directory, backup!));
    expect(statSync(join(directory, backup!)).mode & 0o777).toBe(0o600);
    expect(versionOf(join(directory, backup!))).toBe(9);
    const old = new Database(join(directory, backup!), { readonly: true });
    expect(old.query('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({ n: 1 });
    old.close();

    const ada = await store.db.read(tx => store.authenticate(tx, 'ada-token'));
    const bob = await store.db.read(tx => store.authenticate(tx, 'bob-token'));
    const admin = await store.db.read(tx => store.authenticate(tx, 'admin-token'));
    expect(await store.db.read(tx => store.memberships(tx, admin, 'team_acme'))).toEqual([
        { teamId: 'team_acme', userId: 'usr_ada', role: 'admin', spaceAccess: 'all' },
        { teamId: 'team_acme', userId: 'usr_bob', role: 'member', spaceAccess: 'all' },
    ]);
    expect((await store.db.read(tx => store.spaces(tx, bob))).map(space => space.id)).toEqual(['space_web']);
    const tasks = new BackendTasks(store);
    const board = await store.db.read(tx => tasks.board(tx, bob, 'space_web'));
    expect(board.tasks.map(task => [task.key, task.title, task.assigneeUserId])).toEqual([
        ['WEB-1', 'Launch', 'usr_bob'],
    ]);
    expect((await store.db.write(tx => tasks.create(tx, ada, 'space_web', { title: 'Next' }))).key).toBe('WEB-2');
    expect(
        withSqlite(store, db =>
            db.query("SELECT id, spaceId, machineId, ownerUserId FROM machine_chats WHERE spaceId='space_web'").all()
        )
    ).toEqual([{ id: 'chat_bob', spaceId: 'space_web', machineId: 'mch_bob', ownerUserId: 'usr_bob' }]);
    expect((await store.db.read(tx => store.auditEvents(tx, admin, {}))).events).toEqual([
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 9, to: 10, backup },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 10, to: 11, backup: expect.stringMatching(/^backend\.v10-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 11, to: 12, backup: expect.stringMatching(/^backend\.v11-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 12, to: 13, backup: expect.stringMatching(/^backend\.v12-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 14, to: 15, backup: expect.stringMatching(/^backend\.v14-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 15, to: 16, backup: expect.stringMatching(/^backend\.v15-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 16, to: 17, backup: expect.stringMatching(/^backend\.v16-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 17, to: 18, backup: expect.stringMatching(/^backend\.v17-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 18, to: 19, backup: expect.stringMatching(/^backend\.v18-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 19, to: 20, backup: expect.stringMatching(/^backend\.v19-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 20, to: 21, backup: expect.stringMatching(/^backend\.v20-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 21, to: 22, backup: expect.stringMatching(/^backend\.v21-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 22, to: 23, backup: expect.stringMatching(/^backend\.v22-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 23, to: 24, backup: expect.stringMatching(/^backend\.v23-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 24, to: 25, backup: expect.stringMatching(/^backend\.v24-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 25, to: 26, backup: expect.stringMatching(/^backend\.v25-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 26, to: 27, backup: expect.stringMatching(/^backend\.v26-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 27, to: 28, backup: expect.stringMatching(/^backend\.v27-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 28, to: 29, backup: expect.stringMatching(/^backend\.v28-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 29, to: 30, backup: expect.stringMatching(/^backend\.v29-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 30, to: 31, backup: expect.stringMatching(/^backend\.v30-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            detail: { from: 31, to: 32, backup: expect.stringMatching(/^backend\.v31-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 32, to: 33, backup: expect.stringMatching(/^backend\.v32-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 33, to: 34, backup: expect.stringMatching(/^backend\.v33-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 34, to: 35, backup: expect.stringMatching(/^backend\.v34-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 35, to: 36, backup: expect.stringMatching(/^backend\.v35-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 36, to: 37, backup: expect.stringMatching(/^backend\.v36-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 37, to: 38, backup: expect.stringMatching(/^backend\.v37-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 38, to: 39, backup: expect.stringMatching(/^backend\.v38-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 39, to: 40, backup: expect.stringMatching(/^backend\.v39-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 40, to: 41, backup: expect.stringMatching(/^backend\.v40-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 41, to: 42, backup: expect.stringMatching(/^backend\.v41-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 42, to: 43, backup: expect.stringMatching(/^backend\.v42-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 43, to: 44, backup: expect.stringMatching(/^backend\.v43-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 44, to: 45, backup: expect.stringMatching(/^backend\.v44-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 45, to: 46, backup: expect.stringMatching(/^backend\.v45-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 46, to: 47, backup: expect.stringMatching(/^backend\.v46-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 47, to: 48, backup: expect.stringMatching(/^backend\.v47-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 48, to: 49, backup: expect.stringMatching(/^backend\.v48-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 49, to: 50, backup: expect.stringMatching(/^backend\.v49-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 50, to: 51, backup: expect.stringMatching(/^backend\.v50-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 51, to: 52, backup: expect.stringMatching(/^backend\.v51-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 52, to: 53, backup: expect.stringMatching(/^backend\.v52-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 53, to: 54, backup: expect.stringMatching(/^backend\.v53-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 54, to: 55, backup: expect.stringMatching(/^backend\.v54-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 55, to: 56, backup: expect.stringMatching(/^backend\.v55-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 56, to: 57, backup: expect.stringMatching(/^backend\.v56-/) },
        }),
        expect.objectContaining({
            action: 'backend.upgraded',
            actor: { kind: 'system' },
            detail: { from: 57, to: 58, backup: expect.stringMatching(/^backend\.v57-/) },
        }),
    ]);

    // A second start opens cleanly: no second backup.
    await store.close();
    cleanup.pop();
    const again = await BackendStore.openSqlite(directory);
    cleanup.push(() => again.close());
    expect(again.upgradeBackup).toBeUndefined();
    expect(backupsIn(directory)).toEqual([backup!]);
});

test('a failed upgrade leaves the v9 database untouched beside its backup', async () => {
    // An object already named like a v10 table makes the upgrade fail midway.
    const { directory } = v9Fixture(db => db.exec('CREATE TABLE audit_events (x)'));
    await expect(BackendStore.openSqlite(directory)).rejects.toThrow();
    expect(versionOf(join(directory, 'backend.sqlite'))).toBe(9);
    const db = new Database(join(directory, 'backend.sqlite'), { readonly: true });
    try {
        const columns = (table: string) =>
            (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(column => column.name);
        expect(columns('users')).toEqual(['id', 'name']);
        expect(columns('memberships')).toEqual(['teamId', 'userId', 'role']);
        expect(db.query("SELECT 1 FROM sqlite_master WHERE name='membership_spaces'").get()).toBeNull();
        expect(db.query('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({ n: 1 });
    } finally {
        db.close();
    }
    expect(backupsIn(directory)).toHaveLength(1);
});

test('databases of other versions are refused, and upgraded versions are refused by earlier binaries', async () => {
    for (const version of [8, SCHEMA_VERSION + 1]) {
        const { directory } = v9Fixture();
        const db = new Database(join(directory, 'backend.sqlite'));
        db.exec(`PRAGMA user_version=${version}`);
        db.close();
        await expect(BackendStore.openSqlite(directory)).rejects.toThrow(
            version > SCHEMA_VERSION ? /newer version/ : /earlier version/
        );
        expect(backupsIn(directory)).toEqual([]);
    }
    const { directory } = v9Fixture();
    await (await BackendStore.openSqlite(directory)).close();
    expect(versionOf(join(directory, 'backend.sqlite'))).toBe(SCHEMA_VERSION);
});

test('populated v10 upgrades through v16 with a recoverable v10 copy and legacy credential revocation metadata', async () => {
    const { directory, backendId } = v9Fixture();
    const current = await BackendStore.openSqlite(directory);
    await current.close();
    const previous = new Database(join(directory, 'backend.sqlite'));
    previous.exec(
        `${DROP_ACCOUNT_CLIENT_TRUST} DROP TRIGGER workspace_user_disabled; DROP TABLE workspace_user_epochs; DROP TABLE workspace_grant_epochs; DROP TABLE machine_workspace_grants; DROP TABLE organization_routes; DROP TABLE user_profiles; DROP TABLE personal_organizations; DROP TABLE pending_signups; DROP TABLE social_handoffs; DROP TABLE social_flows; DROP TABLE account_identities; DROP TABLE organization_creators; DROP TABLE email_links; DROP TABLE account_emails; ALTER TABLE spaces DROP COLUMN archivedAt; DROP TABLE invitations; DROP TABLE account_passwords; DROP TABLE account_links; DROP TABLE browser_sessions; DROP TABLE desktop_authorizations; DROP TABLE credential_lifecycle; DROP TABLE login_attempts; PRAGMA user_version=10`
    );
    await previous.close();
    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    expect(store.backendId).toBe(backendId);
    expect(versionOf(join(directory, 'backend.sqlite'))).toBe(SCHEMA_VERSION);
    expect(versionOf(store.upgradeBackup!)).toBe(10);
    expect((await store.db.read(tx => store.authenticate(tx, 'ada-token'))).kind).toBe('client');
    const backup = new Database(store.upgradeBackup!, { readonly: true });
    expect(backup.query('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({ n: 1 });
    backup.close();
});

test('populated v11 upgrades transactionally with a private recoverable backup and unchanged account identities', async () => {
    const { directory, backendId } = v9Fixture();
    await (await BackendStore.openSqlite(directory)).close();
    const previous = new Database(join(directory, 'backend.sqlite'));
    previous.exec(
        `${DROP_ACCOUNT_CLIENT_TRUST} DROP TRIGGER workspace_user_disabled; DROP TABLE workspace_user_epochs; DROP TABLE workspace_grant_epochs; DROP TABLE machine_workspace_grants; DROP TABLE organization_routes; DROP TABLE user_profiles; DROP TABLE personal_organizations; DROP TABLE pending_signups; DROP TABLE social_handoffs; DROP TABLE social_flows; DROP TABLE account_identities; DROP TABLE organization_creators; DROP TABLE email_links; DROP TABLE account_emails; ALTER TABLE spaces DROP COLUMN archivedAt; DROP TABLE invitations; PRAGMA user_version=11`
    );
    previous.run("INSERT INTO account_passwords VALUES ('usr_ada','ada','synthetic-password-hash')");
    await previous.close();
    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    expect(store.backendId).toBe(backendId);
    expect(versionOf(join(directory, 'backend.sqlite'))).toBe(SCHEMA_VERSION);
    expect(versionOf(store.upgradeBackup!)).toBe(11);
    expect(statSync(store.upgradeBackup!).mode & 0o777).toBe(0o600);
    expect(await store.db.read(tx => store.authenticate(tx, 'ada-token'))).toMatchObject({ userId: 'usr_ada' });
    const backup = new Database(store.upgradeBackup!, { readonly: true });
    expect(backup.query('SELECT userId,login FROM account_passwords').all()).toEqual([
        { userId: 'usr_ada', login: 'ada' },
    ]);
    expect(backup.query('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({ n: 1 });
    backup.close();
    expect(withSqlite(store, db => db.query('SELECT userId,login FROM account_passwords').all())).toEqual([
        { userId: 'usr_ada', login: 'ada' },
    ]);
});

test('populated v12 preserves Space identity history profiles and settings with a recoverable private copy', async () => {
    const { directory, backendId } = v9Fixture();
    const current = await BackendStore.openSqlite(directory);
    withSqlite(current, db =>
        db.run("INSERT INTO scoped_settings VALUES ('space','space_web',?,3)", [
            JSON.stringify({ branchPrefix: 'preserved' }),
        ])
    );
    await current.close();
    const previous = new Database(join(directory, 'backend.sqlite'));
    previous.exec(
        `${DROP_ACCOUNT_CLIENT_TRUST} DROP TRIGGER workspace_user_disabled; DROP TABLE workspace_user_epochs; DROP TABLE workspace_grant_epochs; DROP TABLE machine_workspace_grants; DROP TABLE organization_routes; DROP TABLE user_profiles; DROP TABLE personal_organizations; DROP TABLE pending_signups; DROP TABLE social_handoffs; DROP TABLE social_flows; DROP TABLE account_identities; DROP TABLE organization_creators; DROP TABLE email_links; DROP TABLE account_emails; ALTER TABLE spaces DROP COLUMN archivedAt; PRAGMA user_version=12`
    );
    await previous.close();
    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    expect(store.backendId).toBe(backendId);
    expect(versionOf(join(directory, 'backend.sqlite'))).toBe(SCHEMA_VERSION);
    expect(versionOf(store.upgradeBackup!)).toBe(12);
    expect(statSync(store.upgradeBackup!).mode & 0o777).toBe(0o600);
    const ada = await store.db.read(tx => store.authenticate(tx, 'ada-token'));
    expect(await store.db.read(tx => store.space(tx, ada, 'space_web'))).toMatchObject({
        id: 'space_web',
        teamId: 'team_acme',
    });
    const tasks = new BackendTasks(store);
    expect((await store.db.read(tx => tasks.board(tx, ada, 'space_web'))).tasks.map(task => task.title)).toEqual([
        'Launch',
    ]);
    expect(
        withSqlite(store, db =>
            db.query("SELECT value,revision FROM scoped_settings WHERE scope='space' AND subjectId='space_web'").get()
        )
    ).toEqual({ value: JSON.stringify({ branchPrefix: 'preserved' }), revision: 3 });
    const backup = new Database(store.upgradeBackup!, { readonly: true });
    expect(backup.query("SELECT name FROM spaces WHERE id='space_web'").get()).toEqual({ name: 'Web' });
    backup.close();
});

test('populated v14 gains verified emails with a recoverable private copy and keeps usernames and memberships', async () => {
    const { directory, backendId } = v9Fixture();
    const current = await BackendStore.openSqlite(directory);
    withSqlite(current, db =>
        db.run("INSERT INTO account_passwords VALUES ('usr_ada','ada','synthetic-password-hash')")
    );
    await current.close();
    const previous = new Database(join(directory, 'backend.sqlite'));
    previous.exec(
        `${DROP_ACCOUNT_CLIENT_TRUST} DROP TRIGGER workspace_user_disabled; DROP TABLE workspace_user_epochs; DROP TABLE workspace_grant_epochs; DROP TABLE machine_workspace_grants; DROP TABLE organization_routes; DROP TABLE user_profiles; DROP TABLE personal_organizations; DROP TABLE pending_signups; DROP TABLE social_handoffs; DROP TABLE social_flows; DROP TABLE account_identities; DROP TABLE organization_creators; DROP TABLE email_links; DROP TABLE account_emails; PRAGMA user_version=14`
    );
    await previous.close();
    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    expect(store.backendId).toBe(backendId);
    expect(versionOf(join(directory, 'backend.sqlite'))).toBe(SCHEMA_VERSION);
    expect(versionOf(store.upgradeBackup!)).toBe(14);
    expect(statSync(store.upgradeBackup!).mode & 0o777).toBe(0o600);
    expect(withSqlite(store, db => db.query('SELECT userId,login FROM account_passwords').all())).toEqual([
        { userId: 'usr_ada', login: 'ada' },
    ]);
    expect(withSqlite(store, db => db.query('SELECT COUNT(*) AS n FROM account_emails').get())).toEqual({ n: 0 });
    expect((await store.db.read(tx => store.access.membership(tx, 'team_acme', 'usr_ada')))?.role).toBe('admin');
    expect(
        withSqlite(store, db =>
            db.query("SELECT detail FROM audit_events WHERE action='backend.upgraded' ORDER BY seq DESC LIMIT 1").get()
        )
    ).toMatchObject({ detail: expect.stringContaining(`"from":${SCHEMA_VERSION - 1},"to":${SCHEMA_VERSION}`) });
});

test('populated v15 gains social identities with a recoverable private copy and links no account', async () => {
    const { directory, backendId } = v9Fixture();
    const current = await BackendStore.openSqlite(directory);
    withSqlite(current, db =>
        db.run("INSERT INTO account_passwords VALUES ('usr_ada','ada@example.com','synthetic-password-hash')")
    );
    withSqlite(current, db => db.run("INSERT INTO account_emails VALUES ('usr_ada','ada@example.com',1)"));
    await current.close();
    const previous = new Database(join(directory, 'backend.sqlite'));
    previous.exec(
        `${DROP_ACCOUNT_CLIENT_TRUST} DROP TRIGGER workspace_user_disabled; DROP TABLE workspace_user_epochs; DROP TABLE workspace_grant_epochs; DROP TABLE machine_workspace_grants; DROP TABLE organization_routes; DROP TABLE user_profiles; DROP TABLE personal_organizations; DROP TABLE pending_signups; DROP TABLE social_handoffs; DROP TABLE social_flows; DROP TABLE account_identities; PRAGMA user_version=15`
    );
    await previous.close();
    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    expect(store.backendId).toBe(backendId);
    expect(versionOf(join(directory, 'backend.sqlite'))).toBe(SCHEMA_VERSION);
    expect(versionOf(store.upgradeBackup!)).toBe(15);
    expect(statSync(store.upgradeBackup!).mode & 0o777).toBe(0o600);
    expect(withSqlite(store, db => db.query('SELECT userId,email FROM account_emails').all())).toEqual([
        { userId: 'usr_ada', email: 'ada@example.com' },
    ]);
    expect(withSqlite(store, db => db.query('SELECT COUNT(*) AS n FROM account_identities').get())).toEqual({ n: 0 });
    expect(
        withSqlite(store, db =>
            db.query("SELECT detail FROM audit_events WHERE action='backend.upgraded' ORDER BY seq DESC LIMIT 1").get()
        )
    ).toMatchObject({ detail: expect.stringContaining(`"from":${SCHEMA_VERSION - 1},"to":${SCHEMA_VERSION}`) });
});

test('v17 upgrade keeps a private recoverable copy and Personal identity survives reopening', async () => {
    const { directory, backendId } = v9Fixture();
    const current = await BackendStore.openSqlite(directory);
    withSqlite(current, db => db.run("INSERT INTO account_emails VALUES ('usr_ada','ada@example.com',1)"));
    await current.close();
    const previous = new Database(join(directory, 'backend.sqlite'));
    previous.exec(
        `${DROP_ACCOUNT_CLIENT_TRUST} DROP TRIGGER workspace_user_disabled; DROP TABLE workspace_user_epochs; DROP TABLE workspace_grant_epochs; DROP TABLE machine_workspace_grants; DROP TABLE organization_routes; DROP TABLE user_profiles; DROP TABLE personal_organizations; PRAGMA user_version=17`
    );
    await previous.close();

    const upgraded = await BackendStore.openSqlite(directory);
    const backup = upgraded.upgradeBackup!;
    expect(versionOf(backup)).toBe(17);
    expect(statSync(backup).mode & 0o777).toBe(0o600);
    const recoverable = new Database(backup, { readonly: true });
    expect(recoverable.query('SELECT userId,email FROM account_emails').all()).toEqual([
        { userId: 'usr_ada', email: 'ada@example.com' },
    ]);
    recoverable.close();
    expect(withSqlite(upgraded, db => db.query('SELECT * FROM personal_organizations').all())).toEqual([]);
    const personal = await upgraded.db.write(tx => upgraded.ensurePersonalOrganization(tx, 'usr_ada'));
    const actor = { kind: 'client' as const, backendId, userId: 'usr_ada' };
    expect(await upgraded.db.read(tx => upgraded.teams(tx, actor))).toEqual(
        expect.arrayContaining([
            { id: 'team_acme', name: 'Acme', role: 'admin' },
            { id: personal, name: 'Personal', role: 'admin' },
        ])
    );
    await upgraded.close();

    const reopened = await BackendStore.openSqlite(directory);
    cleanup.push(() => reopened.close());
    expect(reopened.upgradeBackup).toBeUndefined();
    expect(await reopened.db.write(tx => reopened.ensurePersonalOrganization(tx, 'usr_ada'))).toBe(personal);
    expect(await reopened.db.read(tx => reopened.access.membership(tx, personal, 'usr_ada'))).toMatchObject({
        role: 'admin',
    });
    expect(await reopened.db.read(tx => reopened.access.membership(tx, personal, 'usr_bob'))).toBeNull();
    expect(withSqlite(reopened, db => db.query('SELECT * FROM organization_creators').all())).toEqual([]);
});

test('v18 profile migration has a private recoverable backup and profile updates survive reopening', async () => {
    const { directory } = v9Fixture();
    const initial = await BackendStore.openSqlite(directory);
    await initial.close();
    const previous = new Database(join(directory, 'backend.sqlite'));
    previous.exec(
        `${DROP_ACCOUNT_CLIENT_TRUST} DROP TRIGGER workspace_user_disabled; DROP TABLE workspace_user_epochs; DROP TABLE workspace_grant_epochs; DROP TABLE machine_workspace_grants; DROP TABLE organization_routes; DROP TABLE user_profiles; PRAGMA user_version=18`
    );
    await previous.close();
    const store = await BackendStore.openSqlite(directory);
    expect(versionOf(store.upgradeBackup!)).toBe(18);
    expect(statSync(store.upgradeBackup!).mode & 0o777).toBe(0o600);
    withSqlite(store, db =>
        db.run('INSERT INTO user_profiles VALUES (?,?)', ['usr_ada', JSON.stringify({ kind: 'gaze' })])
    );
    withSqlite(store, db => db.run('UPDATE users SET name=? WHERE id=?', ['Persisted profile', 'usr_ada']));
    await store.close();
    const again = await BackendStore.openSqlite(directory);
    cleanup.push(() => again.close());
    expect(again.upgradeBackup).toBeUndefined();
    expect(withSqlite(again, db => db.query('SELECT avatar FROM user_profiles WHERE userId=?').get('usr_ada'))).toEqual(
        {
            avatar: '{"kind":"gaze"}',
        }
    );
    expect(withSqlite(again, db => db.query('SELECT name FROM users WHERE id=?').get('usr_ada'))).toEqual({
        name: 'Persisted profile',
    });
});

test('v19 assigns unique stable browser routes and preserves a private recoverable database', async () => {
    const { directory } = v9Fixture();
    const current = await BackendStore.openSqlite(directory);
    const admin = { kind: 'admin' as const, backendId: current.backendId };
    const second = await current.db.write(tx => current.createTeam(tx, admin, 'Second'));
    withSqlite(current, db =>
        db.exec(
            `${DROP_ACCOUNT_CLIENT_TRUST} DROP TRIGGER workspace_user_disabled; DROP TABLE workspace_user_epochs; DROP TABLE workspace_grant_epochs; DROP TABLE machine_workspace_grants; DROP TABLE organization_routes; PRAGMA user_version=19`
        )
    );
    await current.close();

    const upgraded = await BackendStore.openSqlite(directory);
    const teams = await upgraded.db.read(async tx =>
        Promise.all((await upgraded.teams(tx, admin)).map(team => upgraded.browserOrganization(tx, team)))
    );
    expect(teams).toHaveLength(2);
    expect(teams.map(team => team.shortId)).toEqual([
        expect.stringMatching(/^[a-z0-9]{6}$/),
        expect.stringMatching(/^[a-z0-9]{6}$/),
    ]);
    expect(new Set(teams.map(team => team.shortId)).size).toBe(2);
    expect(teams.map(team => team.id)).toContain(second.id);
    const backup = upgraded.upgradeBackup!;
    expect(versionOf(backup)).toBe(19);
    expect(statSync(backup).mode & 0o777).toBe(0o600);
    const recoverable = new Database(backup, { readonly: true });
    expect(recoverable.query('SELECT count(*) AS n FROM teams').get()).toEqual({ n: 2 });
    expect(recoverable.query("SELECT name FROM sqlite_master WHERE name='organization_routes'").get()).toBeNull();
    recoverable.close();
    withSqlite(upgraded, db => db.run('INSERT INTO teams VALUES (?,?)', ['route-conflict', 'Conflict']));
    expect(() =>
        withSqlite(upgraded, db =>
            db.run('INSERT INTO organization_routes VALUES (?,?)', ['route-conflict', teams[0]!.shortId])
        )
    ).toThrow(/UNIQUE constraint failed: organization_routes.shortId/);
    withSqlite(upgraded, db => db.run('DELETE FROM teams WHERE id=?', ['route-conflict']));
    const third = await upgraded.db.write(tx => upgraded.createTeam(tx, admin, 'Third'));
    const thirdRoute = await upgraded.db.read(tx => upgraded.browserOrganization(tx, third));
    expect(thirdRoute.shortId).toMatch(/^[a-z0-9]{6}$/);
    expect(teams.map(team => team.shortId)).not.toContain(thirdRoute.shortId);
    await upgraded.close();

    const reopened = await BackendStore.openSqlite(directory);
    cleanup.push(() => reopened.close());
    expect(reopened.upgradeBackup).toBeUndefined();
    expect(
        await reopened.db.read(async tx =>
            Promise.all((await reopened.teams(tx, admin)).map(team => reopened.browserOrganization(tx, team)))
        )
    ).toEqual([...teams, thirdRoute].sort((a, b) => a.id.localeCompare(b.id)));
});

test('failed v20 migration rolls back route assignments and leaves a recoverable v19 backup', async () => {
    const { directory } = v9Fixture();
    const current = await BackendStore.openSqlite(directory);
    withSqlite(current, db =>
        db.exec(`
        ${DROP_ACCOUNT_CLIENT_TRUST}
        DROP TRIGGER workspace_user_disabled; DROP TABLE workspace_user_epochs; DROP TABLE workspace_grant_epochs; DROP TABLE machine_workspace_grants; DROP TABLE organization_routes;
        PRAGMA user_version=19;
        CREATE TRIGGER reject_upgrade BEFORE INSERT ON audit_events
        WHEN NEW.action='backend.upgraded' BEGIN SELECT RAISE(ABORT, 'injected failure'); END;
    `)
    );
    await current.close();
    await expect(BackendStore.openSqlite(directory)).rejects.toThrow('injected failure');
    const unchanged = new Database(join(directory, 'backend.sqlite'));
    expect(unchanged.query('PRAGMA user_version').get()).toEqual({ user_version: 19 });
    expect(unchanged.query("SELECT name FROM sqlite_master WHERE name='organization_routes'").get()).toBeNull();
    unchanged.close();
    const backup = readdirSync(directory).find(name => name.startsWith('backend.v19-'))!;
    expect(versionOf(join(directory, backup))).toBe(19);
    expect(statSync(join(directory, backup)).mode & 0o777).toBe(0o600);
});

test('v20 gains empty workspace grants with a private recoverable copy; legacy shares confer no non-owner access', async () => {
    const { directory, backendId } = v9Fixture(db => {
        db.run("UPDATE machines SET teamId='team_acme', restricted=1 WHERE id='mch_bob'");
        db.run("INSERT INTO machine_users VALUES ('mch_bob','usr_ada')");
        db.run("INSERT INTO machine_grants VALUES ('mch_bob','space_web')");
    });
    await (await BackendStore.openSqlite(directory)).close();
    const previous = new Database(join(directory, 'backend.sqlite'));
    previous.exec(
        `${DROP_ACCOUNT_CLIENT_TRUST} DROP TRIGGER workspace_user_disabled; DROP TABLE workspace_user_epochs; DROP TABLE workspace_grant_epochs; DROP TABLE machine_workspace_grants; PRAGMA user_version=20`
    );
    await previous.close();

    const store = await BackendStore.openSqlite(directory);
    expect(versionOf(join(directory, 'backend.sqlite'))).toBe(SCHEMA_VERSION);
    const backup = store.upgradeBackup!;
    expect(backup).toMatch(/backend\.v20-\d+-[0-9a-f]{8}\.sqlite$/);
    expect(versionOf(backup)).toBe(20);
    expect(statSync(backup).mode & 0o777).toBe(0o600);
    expect(withSqlite(store, db => db.query('SELECT COUNT(*) AS n FROM machine_workspace_grants').get())).toEqual({
        n: 0,
    });
    const machines = new BackendMachines(store);
    const ada: BackendPrincipal = { backendId, kind: 'client', userId: 'usr_ada' };
    const bob: BackendPrincipal = { backendId, kind: 'client', userId: 'usr_bob' };
    const view = await store.db.write(tx => machines.get(tx, bob, 'mch_bob', false));
    expect(view).toMatchObject({
        id: 'mch_bob',
        ownerUserId: 'usr_bob',
        workspace: { access: 'owner' },
    });
    expect(view).not.toHaveProperty('teamId');
    expect(view).not.toHaveProperty('restricted');
    expect(view).not.toHaveProperty('allowedUserIds');
    expect(view).not.toHaveProperty('spaceIds');
    expect(view.workspace).toEqual({ access: 'owner' });
    // Legacy sharing rows confer no access to non-owners: Ada receives not_found.
    await expect(store.db.write(tx => machines.get(tx, ada, 'mch_bob', false))).rejects.toMatchObject({
        code: 'not_found',
    });
    await expect(store.db.write(tx => machines.authorizeWorkspace(tx, ada, 'mch_bob'))).rejects.toMatchObject({
        code: 'not_found',
    });
    expect(await store.db.write(tx => machines.authorizeWorkspace(tx, bob, 'mch_bob'))).toMatchObject({
        access: 'owner',
    });
    await store.close();
    const reopened = await BackendStore.openSqlite(directory);
    cleanup.push(() => reopened.close());
    expect(reopened.upgradeBackup).toBeUndefined();
});

test('a failed v21 migration leaves the v20 database untouched beside its backup', async () => {
    const { directory } = v9Fixture();
    const current = await BackendStore.openSqlite(directory);
    withSqlite(current, db =>
        db.exec(`
        ${DROP_ACCOUNT_CLIENT_TRUST}
        DROP TRIGGER workspace_user_disabled; DROP TABLE workspace_user_epochs; DROP TABLE workspace_grant_epochs; DROP TABLE machine_workspace_grants;
        PRAGMA user_version=20;
        CREATE TRIGGER reject_upgrade BEFORE INSERT ON audit_events
        WHEN NEW.action='backend.upgraded' BEGIN SELECT RAISE(ABORT, 'injected failure'); END;
    `)
    );
    await current.close();
    await expect(BackendStore.openSqlite(directory)).rejects.toThrow('injected failure');
    const unchanged = new Database(join(directory, 'backend.sqlite'));
    expect(unchanged.query('PRAGMA user_version').get()).toEqual({ user_version: 20 });
    expect(unchanged.query("SELECT name FROM sqlite_master WHERE name='machine_workspace_grants'").get()).toBeNull();
    unchanged.close();
    const backup = readdirSync(directory).find(name => name.startsWith('backend.v20-'))!;
    expect(versionOf(join(directory, backup))).toBe(20);
    expect(statSync(join(directory, backup)).mode & 0o777).toBe(0o600);
});

test('v21 upgrades workspace invalidation state with a private backup', async () => {
    const { directory } = v9Fixture();
    const previous = await BackendStore.openSqlite(directory);
    withSqlite(previous, db =>
        db.exec(
            `${DROP_ACCOUNT_CLIENT_TRUST} DROP TRIGGER workspace_user_disabled; DROP TRIGGER workspace_grant_deleted; DROP TABLE workspace_user_epochs; DROP TABLE workspace_grant_epochs; PRAGMA user_version=21`
        )
    );
    await previous.close();
    const upgraded = await BackendStore.openSqlite(directory);
    expect(versionOf(join(directory, 'backend.sqlite'))).toBe(SCHEMA_VERSION);
    expect(versionOf(upgraded.upgradeBackup!)).toBe(21);
    expect(statSync(upgraded.upgradeBackup!).mode & 0o777).toBe(0o600);
    expect(withSqlite(upgraded, db => db.query('SELECT COUNT(*) AS n FROM workspace_user_epochs').get())).toEqual({
        n: 0,
    });
    await upgraded.close();
});

test('v22 migration failure leaves v21 intact', async () => {
    const { directory } = v9Fixture();
    const previous = await BackendStore.openSqlite(directory);
    withSqlite(previous, db =>
        db.exec(
            `${DROP_ACCOUNT_CLIENT_TRUST} DROP TRIGGER workspace_user_disabled; DROP TRIGGER workspace_grant_deleted; DROP TABLE workspace_user_epochs; DROP TABLE workspace_grant_epochs; CREATE TABLE workspace_user_epochs (unexpected TEXT); PRAGMA user_version=21`
        )
    );
    await previous.close();
    await expect(BackendStore.openSqlite(directory)).rejects.toThrow();
    const unchanged = new Database(join(directory, 'backend.sqlite'));
    expect(unchanged.query('PRAGMA user_version').get()).toEqual({ user_version: 21 });
    expect(unchanged.query("SELECT name FROM sqlite_master WHERE name='workspace_grant_epochs'").get()).toBeNull();
    unchanged.close();
});

test('v36 upgrades cleanly through v37 with persistent idempotency_keys table and matches SQLITE_SCHEMA', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-v37-upgrade-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const initial = await BackendStore.openSqlite(directory);
    withSqlite(initial, db => db.exec('DROP TABLE idempotency_keys; PRAGMA user_version=36;'));
    await initial.close();

    const upgraded = await BackendStore.openSqlite(directory);
    cleanup.push(() => upgraded.close());
    expect(versionOf(join(directory, 'backend.sqlite'))).toBe(SCHEMA_VERSION);
    expect(versionOf(upgraded.upgradeBackup!)).toBe(36);
    expect(statSync(upgraded.upgradeBackup!).mode & 0o777).toBe(0o600);
    expect(
        withSqlite(upgraded, db =>
            db.query("SELECT detail FROM audit_events WHERE action='backend.upgraded' ORDER BY seq").all()
        )
    ).toMatchObject([
        { detail: expect.stringContaining('"from":36,"to":37') },
        { detail: expect.stringContaining('"from":37,"to":38') },
        { detail: expect.stringContaining('"from":38,"to":39') },
        { detail: expect.stringContaining('"from":39,"to":40') },
        { detail: expect.stringContaining('"from":40,"to":41') },
        { detail: expect.stringContaining('"from":41,"to":42') },
        { detail: expect.stringContaining('"from":42,"to":43') },
        { detail: expect.stringContaining('"from":43,"to":44') },
        { detail: expect.stringContaining('"from":44,"to":45') },
        { detail: expect.stringContaining('"from":45,"to":46') },
        { detail: expect.stringContaining('"from":46,"to":47') },
        { detail: expect.stringContaining('"from":47,"to":48') },
        { detail: expect.stringContaining('"from":48,"to":49') },
        { detail: expect.stringContaining('"from":49,"to":50') },
        { detail: expect.stringContaining('"from":50,"to":51') },
        { detail: expect.stringContaining('"from":51,"to":52') },
        { detail: expect.stringContaining('"from":52,"to":53') },
        { detail: expect.stringContaining('"from":53,"to":54') },
        { detail: expect.stringContaining('"from":54,"to":55') },
        { detail: expect.stringContaining('"from":55,"to":56') },
        { detail: expect.stringContaining('"from":56,"to":57') },
        { detail: expect.stringContaining('"from":57,"to":58') },
    ]);

    const actual = withSqlite(
        upgraded,
        db =>
            db
                .query("SELECT type,name,tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
                .all() as { type: string; name: string; tbl_name: string }[]
    );
    const expected = [...SQLITE_SCHEMA]
        .map(({ type, name, tbl_name }) => ({ type, name, tbl_name }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    expect(actual).toEqual(expected);
});

test('v37 gains an empty task history and keeps its tasks', async () => {
    const { directory } = v9Fixture();
    const current = await BackendStore.openSqlite(directory);
    withSqlite(current, db => db.exec('DROP TABLE task_events; PRAGMA user_version=37;'));
    await current.close();

    const upgraded = await BackendStore.openSqlite(directory);
    cleanup.push(() => upgraded.close());
    expect(versionOf(join(directory, 'backend.sqlite'))).toBe(SCHEMA_VERSION);
    expect(versionOf(upgraded.upgradeBackup!)).toBe(37);
    const ada = await upgraded.db.read(tx => upgraded.authenticate(tx, 'ada-token'));
    const tasks = new BackendTasks(upgraded);
    const [task] = (await upgraded.db.read(tx => tasks.board(tx, ada, 'space_web'))).tasks;
    expect((await upgraded.db.read(tx => tasks.detail(tx, ada, 'space_web', task!.id))).events).toEqual([]);
    await upgraded.db.write(tx => tasks.update(tx, ada, 'space_web', task!.id, { priority: 'high' }));
    expect((await upgraded.db.read(tx => tasks.detail(tx, ada, 'space_web', task!.id))).events).toMatchObject([
        { kind: 'edited', field: 'priority', to: 'high', actor: { kind: 'user', userId: 'usr_ada' } },
    ]);
});

test('v38 preserves ordered file outputs and accepts URL outputs after reopening', async () => {
    const { directory } = v9Fixture();
    const current = await BackendStore.openSqlite(directory);
    withSqlite(current, db =>
        db.exec(`
        DROP TABLE task_references;
        CREATE TABLE task_references (taskId TEXT NOT NULL REFERENCES tasks(id), position INTEGER NOT NULL,
            folderId TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY(taskId, position));
        INSERT INTO task_references VALUES ('tsk_1',0,'app','src/'), ('tsk_1',1,'app','README.md');
        PRAGMA user_version=38;
    `)
    );
    await current.close();
    const upgraded = await BackendStore.openSqlite(directory);
    expect(versionOf(upgraded.upgradeBackup!)).toBe(38);
    const ada = await upgraded.db.read(tx => upgraded.authenticate(tx, 'ada-token'));
    const tasks = new BackendTasks(upgraded);
    const before = await upgraded.db.read(tx => tasks.detail(tx, ada, 'space_web', 'tsk_1'));
    expect(before.task.references).toEqual([
        { folderId: 'app', path: 'src/' },
        { folderId: 'app', path: 'README.md' },
    ]);
    await upgraded.db.write(tx =>
        tasks.update(tx, ada, 'space_web', 'tsk_1', {
            references: [...before.task.references, { kind: 'url', url: 'https://example.com/build', title: 'Build' }],
        })
    );
    await upgraded.close();
    const reopened = await BackendStore.openSqlite(directory);
    cleanup.push(() => reopened.close());
    expect(
        (await reopened.db.read(tx => new BackendTasks(reopened).detail(tx, ada, 'space_web', 'tsk_1'))).task.references
    ).toEqual([
        { folderId: 'app', path: 'src/' },
        { folderId: 'app', path: 'README.md' },
        { kind: 'url', url: 'https://example.com/build', title: 'Build' },
    ]);
});

test('populated v39 drops AI member tables while preserving human task assignments', async () => {
    const { directory } = v9Fixture();
    const current = await BackendStore.openSqlite(directory);
    await current.close();
    const path = join(directory, 'backend.sqlite');
    withSqlite(current, db =>
        db.exec(`
        CREATE TABLE space_ai_members (spaceId TEXT NOT NULL REFERENCES spaces(id), id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, instructions TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(spaceId,id));
        CREATE TABLE task_ai_assignees (taskId TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, spaceId TEXT NOT NULL, memberId TEXT NOT NULL, FOREIGN KEY(spaceId,memberId) REFERENCES space_ai_members(spaceId,id));
        INSERT INTO space_ai_members VALUES ('space_web','ai_1','Writer','Marketing','Write',0);
        INSERT INTO task_ai_assignees VALUES ('tsk_1','space_web','ai_1');
        PRAGMA user_version=39;
    `)
    );
    const upgraded = await BackendStore.openSqlite(directory);
    cleanup.push(() => upgraded.close());
    expect(versionOf(upgraded.upgradeBackup!)).toBe(39);
    expect(versionOf(path)).toBe(SCHEMA_VERSION);
    expect(
        withSqlite(upgraded, db =>
            db
                .query(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('space_ai_members','task_ai_assignees')"
                )
                .all()
        )
    ).toEqual([]);
    const ada = await upgraded.db.read(tx => upgraded.authenticate(tx, 'ada-token'));
    expect(
        (await upgraded.db.read(tx => new BackendTasks(upgraded).detail(tx, ada, 'space_web', 'tsk_1'))).task
            .assigneeUserId
    ).toBe('usr_bob');
});

test('v43 upgrades to v45 with preserved sessions, desktop metadata, icons and exact schema parity', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-v43-upgrade-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const initial = await BackendStore.openSqlite(directory);
    const local = (await initial.db.write(tx => initial.bootstrap(tx)))!;
    await initial.close();
    const path = join(directory, 'backend.sqlite');
    const legacy = new Database(path);
    legacy.exec(`
        DROP TABLE user_mcp_preferences;
        DROP TABLE organization_mcp_servers;
        DROP TABLE organization_icons;
        DROP INDEX session_metadata_machine;
        ALTER TABLE session_metadata DROP COLUMN platform;
        ALTER TABLE session_metadata DROP COLUMN machineId;
        ALTER TABLE desktop_authorizations DROP COLUMN deviceName;
        ALTER TABLE desktop_authorizations DROP COLUMN platform;
        ALTER TABLE pairings DROP COLUMN linkCredentialId;
        INSERT INTO session_metadata (id,"userAgent",name,"updatedAt") VALUES ('desktop-existing','Clowdy','Existing laptop',123);
        PRAGMA user_version=43;
    `);
    legacy.close();
    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    expect(SCHEMA_VERSION).toBe(58);
    expect(versionOf(path)).toBe(58);
    expect(versionOf(store.upgradeBackup!)).toBe(43);
    expect(statSync(store.upgradeBackup!).mode & 0o777).toBe(0o600);
    expect(withSqlite(store, db => db.query('SELECT * FROM session_metadata').all())).toEqual([
        {
            id: 'desktop-existing',
            userAgent: 'Clowdy',
            name: 'Existing laptop',
            updatedAt: 123,
            platform: null,
            machineId: null,
        },
    ]);
    expect(
        withSqlite(store, db =>
            db.query("SELECT name FROM sqlite_master WHERE type='index' AND name='session_metadata_machine'").get()
        )
    ).toEqual({ name: 'session_metadata_machine' });
    withSqlite(store, db => {
        db.run('UPDATE session_metadata SET platform=?, "machineId"=? WHERE id=?', [
            'darwin',
            'machine-desktop',
            'desktop-existing',
        ]);
        db.run(
            'INSERT INTO desktop_authorizations (id,hash,state,"expiresAt",code,"deviceName",platform) VALUES (?,?,?,?,?,?,?)',
            ['authorization-existing', 'authorization-hash', 'state', 999, '123456', 'Laptop', 'darwin']
        );
    });
    expect(
        withSqlite(store, db =>
            db
                .query('SELECT "deviceName",platform FROM desktop_authorizations WHERE id=?')
                .get('authorization-existing')
        )
    ).toEqual({ deviceName: 'Laptop', platform: 'darwin' });
    expect(await store.db.read(tx => store.teams(tx, local.client.principal))).toContainEqual({
        ...local.team,
        role: 'admin',
    });
    const bytes = new Uint8Array([0, 128, 255]);
    const uploaded = await store.db.write(tx =>
        store.setOrganizationIcon(tx, local.client.principal, local.team.id, { bytes, mediaType: 'image/png' })
    );
    expect(await store.db.read(tx => store.organizationIcon(tx, local.client.principal, local.team.id))).toEqual({
        bytes: Buffer.from(bytes),
        mediaType: 'image/png',
        updatedAt: uploaded.iconUpdatedAt,
    });
    const normalize = (sql: string) =>
        sql
            .replace(/IF NOT EXISTS/gi, '')
            .replace(/\s+/g, ' ')
            .replace(/\s*([(),])\s*/g, '$1')
            .replace(/;$/, '')
            .trim();
    const actual = withSqlite(store, db =>
        db.query("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()
    ) as { type: string; name: string; tbl_name: string; sql: string }[];
    expect(actual.map(row => ({ ...row, sql: normalize(row.sql) }))).toEqual(
        [...SQLITE_SCHEMA]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(row => ({ ...row, sql: normalize(row.sql) }))
    );
    for (const table of TABLES) {
        const columns = withSqlite(store, db => db.query(`PRAGMA table_info("${table.name}")`).all()) as {
            name: string;
            type: string;
            pk: number;
        }[];
        expect(columns.map(({ name, type, pk }) => ({ name, type, pk }))).toEqual(table.columns);
    }
    await store.close();
    cleanup.pop();
    const reopened = await BackendStore.openSqlite(directory);
    cleanup.push(() => reopened.close());
    expect(reopened.upgradeBackup).toBeUndefined();
    expect(await reopened.db.read(tx => reopened.organizationIcon(tx, local.client.principal, local.team.id))).toEqual({
        bytes: Buffer.from(bytes),
        mediaType: 'image/png',
        updatedAt: uploaded.iconUpdatedAt,
    });
});

test('v44 upgrades to v45 preserving existing machine resource access rows and enabling mcp resources', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-v44-upgrade-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const initial = await BackendStore.openSqlite(directory);
    const machines = new BackendMachines(initial);
    const fixture = await initial.db.write(async tx => {
        const { admin } = (await initial.bootstrap(tx))!;
        const alice = await initial.createUser(tx, admin.principal, 'Alice');
        const bob = await initial.createUser(tx, admin.principal, 'Bob');
        const team = await initial.createTeam(tx, admin.principal, 'Acme', alice.user.id);
        await initial.setMembership(tx, admin.principal, team.id, bob.user.id, { role: 'member' });
        const pairing = await machines.createPairing(tx, alice.credential.principal);
        const paired = await machines.pair(tx, {
            code: pairing.code,
            machineKey: crypto.randomUUID(),
            name: 'Alice Mac',
            platform: 'darwin',
            arch: 'arm64',
        });
        await initial.resourceAccess.setAccess(tx, alice.credential.principal, team.id, 'machine', paired.machine.id, {
            mode: 'selected',
            userIds: [bob.user.id],
        });
        return { alice, bob, team, machine: paired.machine };
    });
    await initial.close();

    const dbPath = join(directory, 'backend.sqlite');
    const legacy = new Database(dbPath);
    legacy.exec(`
        PRAGMA foreign_keys=ON;
        DROP TABLE user_mcp_preferences;
        DROP TABLE organization_mcp_servers;
        DROP TABLE organization_service_users;
        DROP INDEX organization_resource_access_resource;
        DROP INDEX organization_resource_members_user;
        ALTER TABLE organization_resource_members RENAME TO orm_bak;
        ALTER TABLE organization_resource_access RENAME TO ora_bak;
        ALTER TABLE organization_resource_epochs RENAME TO ore_bak;
        CREATE TABLE organization_resource_access (
            teamId TEXT NOT NULL REFERENCES teams(id),
            resourceType TEXT NOT NULL CHECK(resourceType IN ('machine')),
            resourceId TEXT NOT NULL,
            mode TEXT NOT NULL CHECK(mode IN ('owner','admins','all','selected')),
            updatedAt INTEGER NOT NULL,
            PRIMARY KEY(teamId, resourceType, resourceId)
        );
        CREATE INDEX organization_resource_access_resource ON organization_resource_access(resourceType, resourceId);
        CREATE TABLE organization_resource_members (
            teamId TEXT NOT NULL,
            resourceType TEXT NOT NULL CHECK(resourceType IN ('machine')),
            resourceId TEXT NOT NULL,
            userId TEXT NOT NULL REFERENCES users(id),
            PRIMARY KEY(teamId, resourceType, resourceId, userId),
            FOREIGN KEY(teamId, resourceType, resourceId) REFERENCES organization_resource_access(teamId, resourceType, resourceId) ON DELETE CASCADE
        );
        CREATE INDEX organization_resource_members_user ON organization_resource_members(teamId, userId);
        CREATE TABLE organization_resource_epochs (
            teamId TEXT NOT NULL,
            resourceType TEXT NOT NULL CHECK(resourceType IN ('machine')),
            resourceId TEXT NOT NULL,
            epoch INTEGER NOT NULL,
            PRIMARY KEY(teamId, resourceType, resourceId)
        );
        INSERT INTO organization_resource_access SELECT * FROM ora_bak;
        INSERT INTO organization_resource_members SELECT * FROM orm_bak;
        INSERT INTO organization_resource_epochs SELECT * FROM ore_bak;
        DROP TABLE orm_bak;
        DROP TABLE ora_bak;
        DROP TABLE ore_bak;
        PRAGMA user_version=44;
    `);
    legacy.close();

    const upgraded = await BackendStore.openSqlite(directory);
    cleanup.push(() => upgraded.close());
    expect(versionOf(dbPath)).toBe(58);
    expect(versionOf(upgraded.upgradeBackup!)).toBe(44);
    expect(statSync(upgraded.upgradeBackup!).mode & 0o777).toBe(0o600);

    // Existing machine access policy and epoch survive intact.
    expect(
        await upgraded.db.read(tx =>
            upgraded.resourceAccess.getAccess(
                tx,
                fixture.alice.credential.principal,
                fixture.team.id,
                'machine',
                fixture.machine.id
            )
        )
    ).toMatchObject({ mode: 'selected', userIds: [fixture.bob.user.id] });
    expect(
        await upgraded.db.read(tx => upgraded.resourceAccess.resourceEpochsFor(tx, 'machine', fixture.machine.id))
    ).toEqual([{ teamId: fixture.team.id, epoch: 1 }]);

    // Foreign key integrity check and normalized schema parity pass cleanly.
    expect(withSqlite(upgraded, db => db.query('PRAGMA foreign_key_check').all())).toEqual([]);
    const normalize = (sql: string) =>
        sql
            .replace(/IF NOT EXISTS/gi, '')
            .replace(/\s+/g, ' ')
            .replace(/\s*([(),])\s*/g, '$1')
            .replace(/;$/, '')
            .trim();
    const actual = withSqlite(upgraded, db =>
        db.query("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()
    ) as { type: string; name: string; tbl_name: string; sql: string }[];
    expect(actual.map(row => ({ ...row, sql: normalize(row.sql) }))).toEqual(
        [...SQLITE_SCHEMA]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(row => ({ ...row, sql: normalize(row.sql) }))
    );
});

test('v45 upgrades to v46 by backfilling Backlog first on existing Spaces without duplicating it', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-v45-upgrade-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const initial = await BackendStore.openSqlite(directory);
    const local = (await initial.db.write(tx => initial.bootstrap(tx)))!;
    const tasks = new BackendTasks(initial);
    const legacySpace = await initial.db.write(tx =>
        initial.createSpace(tx, local.client.principal, local.team.id, 'Legacy Space')
    );
    const spaceWithBacklog = await initial.db.write(tx =>
        initial.createSpace(tx, local.client.principal, local.team.id, 'Already Backlog')
    );
    const uninitializedSpace = await initial.db.write(tx =>
        initial.createSpace(tx, local.client.principal, local.team.id, 'Fresh Later')
    );
    // Initialize both active Spaces; then simulate a v45 database where legacySpace has only the 5 legacy statuses.
    const existingTask = await initial.db.write(tx =>
        tasks.create(tx, local.client.principal, legacySpace.id, { title: 'Keep my To do status' })
    );
    await initial.db.write(tx => tasks.board(tx, local.client.principal, spaceWithBacklog.id));
    await initial.close();

    const path = join(directory, 'backend.sqlite');
    const legacy = new Database(path);
    legacy.run("DELETE FROM task_statuses WHERE spaceId = ? AND category = 'backlog'", [legacySpace.id]);
    legacy.run('UPDATE task_statuses SET position = position - 1 WHERE spaceId = ?', [legacySpace.id]);
    const revBeforeLegacy = (
        legacy.query('SELECT revision FROM task_spaces WHERE spaceId = ?').get(legacySpace.id) as { revision: number }
    ).revision;
    const revBeforeAlready = (
        legacy.query('SELECT revision FROM task_spaces WHERE spaceId = ?').get(spaceWithBacklog.id) as {
            revision: number;
        }
    ).revision;
    legacy.exec('PRAGMA user_version=45');
    legacy.close();

    const upgraded = await BackendStore.openSqlite(directory);
    cleanup.push(() => upgraded.close());
    expect(versionOf(path)).toBe(58);
    expect(versionOf(upgraded.upgradeBackup!)).toBe(45);
    expect(statSync(upgraded.upgradeBackup!).mode & 0o777).toBe(0o600);

    const upgradedTasks = new BackendTasks(upgraded);
    const legacyBoard = await upgraded.db.read(tx => upgradedTasks.board(tx, local.client.principal, legacySpace.id));
    expect(legacyBoard.statuses.map(status => [status.name, status.category])).toEqual([
        ['Backlog', 'backlog'],
        ['To do', 'todo'],
        ['In progress', 'active'],
        ['Review', 'review'],
        ['Done', 'done'],
        ['Canceled', 'canceled'],
    ]);
    expect(legacyBoard.revision).toBe(revBeforeLegacy + 1);
    expect(legacyBoard.tasks.find(task => task.id === existingTask.id)?.statusId).toBe(existingTask.statusId);
    expect(
        withSqlite(upgraded, db =>
            db
                .query('SELECT category, position FROM task_statuses WHERE spaceId = ? ORDER BY position')
                .all(legacySpace.id)
        )
    ).toEqual([
        { category: 'backlog', position: 0 },
        { category: 'todo', position: 1 },
        { category: 'active', position: 2 },
        { category: 'review', position: 3 },
        { category: 'done', position: 4 },
        { category: 'canceled', position: 5 },
    ]);

    const alreadyBoard = await upgraded.db.read(tx =>
        upgradedTasks.board(tx, local.client.principal, spaceWithBacklog.id)
    );
    expect(alreadyBoard.statuses.filter(status => status.category === 'backlog')).toHaveLength(1);
    expect(alreadyBoard.revision).toBe(revBeforeAlready);

    // Uninitialized Space stays absent until first access, when it gets all 6 default statuses.
    expect(
        withSqlite(upgraded, db => db.query('SELECT 1 FROM task_spaces WHERE spaceId = ?').get(uninitializedSpace.id))
    ).toBeNull();
    const freshBoard = await upgraded.db.write(tx =>
        upgradedTasks.board(tx, local.client.principal, uninitializedSpace.id)
    );
    expect(freshBoard.statuses.map(status => status.category)).toEqual([
        'backlog',
        'todo',
        'active',
        'review',
        'done',
        'canceled',
    ]);
});

test('v48 phones retain plain pushes until they register status drawing', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-upgrade-status-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const initial = await BackendStore.openSqlite(directory);
    await initial.close();
    const path = join(directory, 'backend.sqlite');
    const old = new Database(path);
    old.exec(`
        DROP TABLE IF EXISTS push_deliveries;
        DROP TABLE IF EXISTS push_sync_state;
        ALTER TABLE push_registrations DROP COLUMN drawsStatus;
        INSERT INTO users (id,name) VALUES ('ada','Ada');
        INSERT INTO credentials VALUES ('hash','{}');
        INSERT INTO credential_lifecycle VALUES ('hash','phone','ada',NULL);
        INSERT INTO push_registrations VALUES ('phone','android','app','token','en','chats',0,1,1,5);
        PRAGMA user_version=48;
    `);
    old.close();

    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    expect(versionOf(path)).toBe(58);
    expect(
        withSqlite(store, db =>
            db
                .query(
                    "SELECT name FROM sqlite_master WHERE name IN ('push_deliveries','push_sync_state') ORDER BY name"
                )
                .all()
        )
    ).toEqual([{ name: 'push_deliveries' }, { name: 'push_sync_state' }]);
    expect(versionOf(store.upgradeBackup!)).toBe(48);
    expect(statSync(store.upgradeBackup!).mode & 0o777).toBe(0o600);
    expect(withSqlite(store, db => db.query('SELECT token,drawsStatus FROM push_registrations').all())).toEqual([
        { token: 'token', drawsStatus: 0 },
    ]);
    withSqlite(store, db => db.run('UPDATE push_registrations SET drawsStatus=1'));
    await store.close();
    cleanup.pop();
    const again = await BackendStore.openSqlite(directory);
    cleanup.push(() => again.close());
    expect(again.upgradeBackup).toBeUndefined();
    expect(withSqlite(again, db => db.query('SELECT drawsStatus FROM push_registrations').all())).toEqual([
        { drawsStatus: 1 },
    ]);
});

test('v49 without push delivery tables upgrades cleanly to the current schema', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-upgrade-v49-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const initial = await BackendStore.openSqlite(directory);
    await initial.close();
    const path = join(directory, 'backend.sqlite');
    const old = new Database(path);
    old.exec(`
        DROP TABLE IF EXISTS push_deliveries;
        DROP TABLE IF EXISTS push_sync_state;
        INSERT INTO users (id,name) VALUES ('ada','Ada');
        INSERT INTO credentials VALUES ('hash','{}');
        INSERT INTO credential_lifecycle VALUES ('hash','phone','ada',NULL);
        INSERT INTO push_registrations VALUES ('phone','android','app','token','en','chats',0,1,1,5,1);
        PRAGMA user_version=49;
    `);
    old.close();

    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    expect(versionOf(path)).toBe(58);
    expect(versionOf(store.upgradeBackup!)).toBe(49);
    expect(statSync(store.upgradeBackup!).mode & 0o777).toBe(0o600);
    expect(
        withSqlite(store, db =>
            db
                .query(
                    "SELECT name FROM sqlite_master WHERE name IN ('push_deliveries','push_sync_state') ORDER BY name"
                )
                .all()
        )
    ).toEqual([{ name: 'push_deliveries' }, { name: 'push_sync_state' }]);
    expect(withSqlite(store, db => db.query('SELECT token,drawsStatus FROM push_registrations').all())).toEqual([
        { token: 'token', drawsStatus: 1 },
    ]);
    await store.close();
    cleanup.pop();
    const again = await BackendStore.openSqlite(directory);
    cleanup.push(() => again.close());
    expect(again.upgradeBackup).toBeUndefined();
});

test('v50 upgrades Web Push tables and ties subscriptions to browser sessions', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-upgrade-v50-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const initial = await BackendStore.openSqlite(directory);
    await initial.close();
    const path = join(directory, 'backend.sqlite');
    const old = new Database(path);
    old.exec(`DROP TABLE web_push_registrations; DROP TABLE web_push_keys; PRAGMA user_version=50;`);
    old.close();

    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    expect(versionOf(path)).toBe(58);
    expect(versionOf(store.upgradeBackup!)).toBe(50);
    expect(statSync(store.upgradeBackup!).mode & 0o777).toBe(0o600);
    await store.db.write(async tx => {
        await tx.execute("INSERT INTO users (id,name) VALUES ('ada','Ada')");
        await tx.execute(
            "INSERT INTO browser_sessions VALUES ('session','hash','proof','csrf','ada','https://clowdy.app',100)"
        );
        await tx.execute("INSERT INTO web_push_keys VALUES (1,'public','private','mailto:test@example.com',1)");
        await tx.execute(
            "INSERT INTO web_push_registrations VALUES ('session','https://push.example.com/token','p256dh','auth','en','chats',0,1,1,1)"
        );
        await tx.execute("DELETE FROM browser_sessions WHERE id='session'");
        expect(await tx.all('SELECT * FROM web_push_registrations')).toEqual([]);
        expect(await tx.all('SELECT id FROM web_push_keys')).toEqual([{ id: 1n }]);
    });
    await expect(
        store.db.write(async tx => {
            await tx.execute("INSERT INTO web_push_keys VALUES (2,'public','private','mailto:test@example.com',1)");
        })
    ).rejects.toThrow();
    expect(withSqlite(store, db => db.query('PRAGMA foreign_key_check').all())).toEqual([]);
});

test('v51 upgrades resource access modes and backfills organization Automations service users', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-upgrade-v51-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const initial = await BackendStore.openSqlite(directory);
    const machines = new BackendMachines(initial);
    const setup = await initial.db.write(async tx => {
        const { admin } = (await initial.bootstrap(tx))!;
        const alice = await initial.createUser(tx, admin.principal, 'Alice');
        const bob = await initial.createUser(tx, admin.principal, 'Bob');
        const org = await initial.createTeam(tx, admin.principal, 'Acme', alice.user.id);
        await initial.setMembership(tx, admin.principal, org.id, bob.user.id, { role: 'member' });
        const personalTeam = await initial.ensurePersonalOrganization(tx, alice.user.id);
        const pairing = await machines.createPairing(tx, alice.credential.principal);
        const paired = await machines.pair(tx, {
            code: pairing.code,
            machineKey: crypto.randomUUID(),
            name: 'Alice Mac',
            platform: 'darwin',
            arch: 'arm64',
        });
        const secondPairing = await machines.createPairing(tx, alice.credential.principal);
        const secondPaired = await machines.pair(tx, {
            code: secondPairing.code,
            machineKey: crypto.randomUUID(),
            name: 'Admin Box',
            platform: 'linux',
            arch: 'x64',
        });
        await tx.execute(
            `INSERT INTO organization_mcp_servers (
                id, "teamId", "spaceId", "scopeKey", name, "nameLower", transport, enabled, url, "createdByUserId", "createdAt", "updatedAt"
            ) VALUES ($1,$2,NULL,'','AdminTool','admintool','http',1,'https://admin.example.com',$3,100,100)`,
            ['mcp_admin_tool', org.id, alice.user.id]
        );
        return { alice, bob, org, personalTeam, machine: paired.machine, adminMachine: secondPaired.machine };
    });
    await initial.close();

    const path = join(directory, 'backend.sqlite');
    const old = new Database(path);
    const serviceUserIds = (
        old.query('SELECT userId FROM organization_service_users').all() as { userId: string }[]
    ).map(row => row.userId);
    old.exec(`
        PRAGMA foreign_keys=ON;
        DROP TABLE organization_service_users;
        DROP INDEX organization_resource_access_resource;
        DROP INDEX organization_resource_members_user;
        DROP TABLE organization_resource_members;
        DROP TABLE organization_resource_access;
        DROP TABLE organization_resource_epochs;
        CREATE TABLE organization_resource_access (
            teamId TEXT NOT NULL REFERENCES teams(id),
            resourceType TEXT NOT NULL CHECK(resourceType IN ('machine','mcp')),
            resourceId TEXT NOT NULL,
            mode TEXT NOT NULL CHECK(mode IN ('owner','admins','all','selected')),
            updatedAt INTEGER NOT NULL,
            PRIMARY KEY(teamId, resourceType, resourceId)
        );
        CREATE INDEX organization_resource_access_resource ON organization_resource_access(resourceType, resourceId);
        CREATE TABLE organization_resource_members (
            teamId TEXT NOT NULL,
            resourceType TEXT NOT NULL CHECK(resourceType IN ('machine','mcp')),
            resourceId TEXT NOT NULL,
            userId TEXT NOT NULL REFERENCES users(id),
            PRIMARY KEY(teamId, resourceType, resourceId, userId),
            FOREIGN KEY(teamId, resourceType, resourceId) REFERENCES organization_resource_access(teamId, resourceType, resourceId) ON DELETE CASCADE
        );
        CREATE INDEX organization_resource_members_user ON organization_resource_members(teamId, userId);
        CREATE TABLE organization_resource_epochs (
            teamId TEXT NOT NULL,
            resourceType TEXT NOT NULL CHECK(resourceType IN ('machine','mcp')),
            resourceId TEXT NOT NULL,
            epoch INTEGER NOT NULL,
            PRIMARY KEY(teamId, resourceType, resourceId)
        );
        INSERT INTO organization_resource_access VALUES ('${setup.org.id}', 'machine', '${setup.machine.id}', 'owner', 100);
        INSERT INTO organization_resource_access VALUES ('${setup.org.id}', 'machine', '${setup.adminMachine.id}', 'admins', 100);
        INSERT INTO organization_resource_access VALUES ('${setup.org.id}', 'mcp', 'mcp_admin_tool', 'admins', 100);
        PRAGMA user_version=51;
    `);
    for (const userId of serviceUserIds) {
        old.run('DELETE FROM memberships WHERE userId=?', [userId]);
        old.run('DELETE FROM users WHERE id=?', [userId]);
    }
    old.close();

    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    expect(versionOf(path)).toBe(58);
    expect(versionOf(store.upgradeBackup!)).toBe(51);
    const ownerShare = await store.db.read(tx =>
        store.resourceAccess.getAccess(tx, setup.alice.credential.principal, setup.org.id, 'machine', setup.machine.id)
    );
    expect(ownerShare.mode).toBe('automations');
    const adminMachineShare = await store.db.read(tx =>
        store.resourceAccess.getAccess(
            tx,
            setup.alice.credential.principal,
            setup.org.id,
            'machine',
            setup.adminMachine.id
        )
    );
    expect(adminMachineShare).toMatchObject({ mode: 'selected', userIds: [setup.alice.user.id] });
    const adminMcpShare = await store.db.read(tx =>
        store.resourceAccess.getAccess(tx, setup.alice.credential.principal, setup.org.id, 'mcp', 'mcp_admin_tool')
    );
    expect(adminMcpShare).toMatchObject({ mode: 'selected', userIds: [setup.alice.user.id] });
    expect(
        await store.db.read(async tx => ({
            bobMachine: await store.resourceAccess.canUseResource(
                tx,
                setup.org.id,
                'machine',
                setup.adminMachine.id,
                setup.bob.user.id
            ),
            bobMcp: await store.resourceAccess.canUseResource(
                tx,
                setup.org.id,
                'mcp',
                'mcp_admin_tool',
                setup.bob.user.id
            ),
            aliceMcp: await store.resourceAccess.canUseResource(
                tx,
                setup.org.id,
                'mcp',
                'mcp_admin_tool',
                setup.alice.user.id
            ),
        }))
    ).toEqual({ bobMachine: false, bobMcp: false, aliceMcp: true });
    const serviceRows = withSqlite(store, db =>
        db.query('SELECT teamId, serviceKind FROM organization_service_users ORDER BY teamId').all()
    ) as { teamId: string; serviceKind: string }[];
    expect(serviceRows.some(row => row.teamId === setup.org.id && row.serviceKind === 'automations')).toBe(true);
    expect(serviceRows.some(row => row.teamId === setup.personalTeam)).toBe(false);
    expect(withSqlite(store, db => db.query('PRAGMA foreign_key_check').all())).toEqual([]);
});

test('v52 upgrades with a place for what devices say about automations, and keeps the rest', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-upgrade-v52-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const initial = await BackendStore.openSqlite(directory);
    const local = (await initial.db.write(tx => initial.bootstrap(tx)))!;
    await initial.close();
    const path = join(directory, 'backend.sqlite');
    const old = new Database(path);
    old.exec('DROP TABLE automation_device_checks; PRAGMA user_version=52;');
    old.close();

    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    expect(versionOf(path)).toBe(SCHEMA_VERSION);
    expect(versionOf(store.upgradeBackup!)).toBe(52);
    expect(withSqlite(store, db => db.query('SELECT * FROM automation_device_checks').all())).toEqual([]);
    expect(withSqlite(store, db => db.query('SELECT id FROM users WHERE id=?').all(local.user.id))).toHaveLength(1);
});

const AUTOMATION_TABLES = [
    'automation_stops',
    'automation_answers',
    'automation_calls',
    'automation_chats',
    'automation_task_triggers',
    'automation_runs',
    'automation_schedules',
    'automation_versions',
    'automations',
    'automation_spaces',
];

test('v53 upgrades with a place for automations and their runs, and keeps the rest', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-upgrade-v53-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const initial = await BackendStore.openSqlite(directory);
    const local = (await initial.db.write(tx => initial.bootstrap(tx)))!;
    await initial.close();
    const path = join(directory, 'backend.sqlite');
    const old = new Database(path);
    old.exec(`${AUTOMATION_TABLES.map(table => `DROP TABLE ${table};`).join('')} PRAGMA user_version=53;`);
    old.close();

    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    expect(versionOf(path)).toBe(SCHEMA_VERSION);
    expect(versionOf(store.upgradeBackup!)).toBe(53);
    for (const table of AUTOMATION_TABLES)
        expect(withSqlite(store, db => db.query(`SELECT * FROM ${table}`).all())).toEqual([]);
    expect(withSqlite(store, db => db.query('SELECT id FROM users WHERE id=?').all(local.user.id))).toHaveLength(1);
});

test('v54 turns the one person of a task into its list, and keeps every task, its history and its links', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-upgrade-v54-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const initial = await BackendStore.openSqlite(directory);
    const local = (await initial.db.write(tx => initial.bootstrap(tx)))!;
    const principal = local.client.principal;
    const before = new BackendTasks(initial);
    const space = await initial.db.write(async tx => {
        const team = await initial.createTeam(tx, local.admin.principal, 'Acme', local.user.id);
        return initial.createSpace(tx, principal, team.id, 'Billing');
    });
    const make = (title: string, extra = {}) =>
        initial.db.write(tx => before.create(tx, principal, space.id, { title, ...extra }));
    const epic = await make('Move billing to the new API', { priority: 'high', labels: ['billing'] });
    const mine = await make('Write the importer', { parent: epic.key, estimate: 'm' });
    const left = await make('Check the invoices', { dependsOn: [mine.key], status: 'review' });
    const archived = await make('Old spike', { status: 'done' });
    await initial.db.write(tx => before.archive(tx, principal, space.id, archived.id));
    await initial.close();
    const path = join(directory, 'backend.sqlite');
    const old = new Database(path);
    old.exec(`
        DROP TABLE task_assignees;
        INSERT INTO users (id, name) VALUES ('usr_left', 'Dana, who left');
        PRAGMA user_version=54;
    `);
    const assign = (taskId: string, userId: string) =>
        old.run('UPDATE tasks SET assigneeUserId=? WHERE id=?', [userId, taskId]);
    assign(mine.id, local.user.id);
    assign(archived.id, local.user.id);
    assign(left.id, 'usr_left');
    const kept =
        'SELECT id, number, title, statusId, parentId, priority, estimate, updatedAt, revision FROM tasks ORDER BY id';
    const rows = old.query(kept).all();
    old.close();

    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    expect(versionOf(path)).toBe(SCHEMA_VERSION);
    expect(versionOf(store.upgradeBackup!)).toBe(54);
    expect(withSqlite(store, db => db.query(kept).all())).toEqual(rows);
    expect(withSqlite(store, db => db.query('PRAGMA foreign_key_check').all())).toEqual([]);
    // The upgrade destroys nothing: the old column says what it said, so the way back stays open.
    expect(
        withSqlite(store, db => db.query('SELECT id, assigneeUserId FROM tasks WHERE assigneeUserId IS NOT NULL').all())
    ).toEqual(
        expect.arrayContaining([
            { id: mine.id, assigneeUserId: local.user.id },
            { id: archived.id, assigneeUserId: local.user.id },
            { id: left.id, assigneeUserId: 'usr_left' },
        ])
    );
    const tasks = new BackendTasks(store);
    const of = async (id: string) =>
        (await store.db.read(tx => tasks.detail(tx, principal, space.id, id))).task.assignees;
    const me = { kind: 'user' as const, id: local.user.id, name: local.user.name };
    expect(await of(epic.id)).toEqual([]);
    expect(await of(mine.id)).toEqual([me]);
    expect(await of(archived.id)).toEqual([me]);
    expect(await of(left.id)).toEqual([{ kind: 'user', id: 'usr_left', name: 'Dana, who left' }]);
});

test('v55 lets a task start automations, keeps the runs there are and ends with the same schema', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-upgrade-v55-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const initial = await BackendStore.openSqlite(directory);
    await initial.close();
    const path = join(directory, 'backend.sqlite');
    const old = new Database(path);
    const schemaOf = (db: Database) =>
        (
            db.query("SELECT name, sql FROM sqlite_master WHERE name LIKE 'automation%' ORDER BY name").all() as {
                name: string;
                sql: string;
            }[]
        ).map(({ name, sql }) => `${name}: ${sql.replace(/\s+/g, '')}`);
    const fresh = schemaOf(old);
    old.exec(`
        PRAGMA foreign_keys=OFF;
        DROP TABLE automation_chats;
        DROP TABLE automation_task_triggers;
        DROP TABLE automation_run_links;
        DROP TABLE automation_event_triggers;
        DROP INDEX automation_runs_task;
        DROP INDEX automation_runs_subject;
        DROP TABLE automation_calls;
        CREATE TABLE automation_calls (
            "runId" TEXT NOT NULL REFERENCES automation_runs(id),
            "userId" TEXT NOT NULL REFERENCES users(id),
            since INTEGER,
            failed INTEGER NOT NULL,
            failures INTEGER NOT NULL,
            "pushAt" INTEGER,
            "pushedKey" TEXT,
            "shownAt" INTEGER,
            "dismissedKey" TEXT,
            PRIMARY KEY("runId", "userId")
        );
        INSERT INTO automation_calls ("runId","userId",since,failed,failures) VALUES ('run','user',1,1,3);
        ${['triggerWhen', 'taskId', 'taskKey', 'taskTitle', 'depth', 'causedBy', 'subjectKey', 'event', 'outsider', 'checkout'].map(name => `ALTER TABLE automation_runs DROP COLUMN "${name}";`).join('')}
        INSERT INTO automation_runs (id,"spaceId","automationId",position,name,version,"machineId",state,"triggerType","plannedAt","stepsTotal","deviceSeq","createdAt",revision)
            VALUES ('run','space','automation',1,'Nightly',1,'machine','succeeded','schedule',1,1,1,1,1);
        PRAGMA user_version=55;
    `);
    old.close();

    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    expect(versionOf(path)).toBe(SCHEMA_VERSION);
    expect(versionOf(store.upgradeBackup!)).toBe(55);
    expect(withSqlite(store, db => db.query('SELECT id, depth, taskId FROM automation_runs').all())).toEqual([
        { id: 'run', depth: 1, taskId: null },
    ]);
    expect(withSqlite(store, db => db.query('SELECT userId, since FROM automation_calls').all())).toEqual([
        { userId: 'user', since: 1 },
    ]);
    expect(withSqlite(store, schemaOf)).toEqual(fresh);
});

test('v56 gains connected services, and the runs there are keep their task as what they are about', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-upgrade-v56-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    await (await BackendStore.openSqlite(directory)).close();
    const path = join(directory, 'backend.sqlite');
    const old = new Database(path);
    old.exec(`
        DROP TABLE integration_events;
        DROP TABLE integration_connections;
        DROP TABLE automation_run_links;
        DROP TABLE automation_event_triggers;
        DROP INDEX automation_runs_subject;
        ALTER TABLE automation_runs DROP COLUMN "subjectKey";
        ALTER TABLE automation_runs DROP COLUMN event;
        ALTER TABLE automation_runs DROP COLUMN outsider;
        ALTER TABLE automation_runs DROP COLUMN checkout;
        INSERT INTO teams VALUES ('team','Team');
        INSERT INTO users (id,name) VALUES ('ada','Ada');
        INSERT INTO spaces (id,teamId,name) VALUES ('space','team','Project');
        INSERT INTO machines (id,machineKey,name,ownerUserId,platform,arch,createdAt) VALUES ('machine','key','Computer','ada','linux','x64',1);
        INSERT INTO automations (id,"spaceId",name,"nameKey",enabled,version,"createdAt","updatedAt","updatedBy") VALUES ('automation','space','Fix','fix',1,1,1,1,'{}');
        INSERT INTO automation_runs (id,"spaceId","automationId",position,name,version,"machineId",state,"triggerType","plannedAt","stepsTotal","deviceSeq","createdAt",revision,"taskId","taskKey","taskTitle") VALUES
            ('about','space','automation',1,'Fix',1,'machine','failed','task',1,1,1,1,1,'task','PRO-1','A bug'),
            ('alone','space','automation',2,'Fix',1,'machine','succeeded','schedule',1,1,1,1,2,NULL,NULL,NULL);
        PRAGMA user_version=56;
    `);
    old.close();

    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    expect(versionOf(path)).toBe(58);
    expect(versionOf(store.upgradeBackup!)).toBe(56);
    expect(
        withSqlite(store, db =>
            db.query('SELECT id, "subjectKey", event, outsider FROM automation_runs ORDER BY id').all()
        )
    ).toEqual([
        { id: 'about', subjectKey: 'task', event: null, outsider: 0 },
        { id: 'alone', subjectKey: null, event: null, outsider: 0 },
    ]);
    const plain = (sql: string) => sql.replace(/\s+/g, ' ').replace(/ ?([(),]) ?/g, '$1');
    const made = withSqlite(
        store,
        db =>
            db.query("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all() as {
                name: string;
                sql: string;
            }[]
    );
    const expected = new Map(SQLITE_SCHEMA.map(({ name, sql }) => [name, plain(sql)]));
    for (const { name, sql } of made)
        if (/^(automation_|integration_)/.test(name)) expect(plain(sql)).toBe(expected.get(name)!);
    expect(made.map(({ name }) => name).sort()).toEqual([...expected.keys()].sort());
});

test('v57 gains the account of a shared address and the commit of a run, and keeps its connections', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-upgrade-v57-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    await (await BackendStore.openSqlite(directory)).close();
    const path = join(directory, 'backend.sqlite');
    const old = new Database(path);
    old.exec(`
        DROP INDEX integration_connections_account;
        ALTER TABLE integration_connections DROP COLUMN "accountKey";
        ALTER TABLE automation_runs DROP COLUMN checkout;
        INSERT INTO teams VALUES ('team','Team');
        INSERT INTO integration_connections VALUES ('int_1','team','courier','North','north','North','https://cloud.test/1','sealed',1,2);
        PRAGMA user_version=57;
    `);
    old.close();

    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    expect(versionOf(path)).toBe(58);
    expect(versionOf(store.upgradeBackup!)).toBe(57);
    expect(
        withSqlite(store, db => db.query('SELECT id, "lastEventAt", "accountKey" FROM integration_connections').all())
    ).toEqual([{ id: 'int_1', lastEventAt: 2, accountKey: null }]);
    const plain = (sql: string) => sql.replace(/\s+/g, ' ').replace(/ ?([(),]) ?/g, '$1');
    const made = withSqlite(
        store,
        db =>
            db.query("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all() as {
                name: string;
                sql: string;
            }[]
    );
    expect(new Map(made.map(({ name, sql }) => [name, plain(sql)]))).toEqual(
        new Map(SQLITE_SCHEMA.map(({ name, sql }) => [name, plain(sql)]))
    );
});
