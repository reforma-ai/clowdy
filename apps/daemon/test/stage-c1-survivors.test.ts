import { Database } from 'bun:sqlite';
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKEND_WORKSPACE_CONFIRMATION } from '@clowdy/protocol';

import { LOCAL_OWNER_ACTOR, memberActor } from '../src/actor';
import { closeWorkerStore, workerStoreFor } from '../src/backend/client';
import { GitHubInstallationIssuer } from '../src/backend/githubIssuer';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { SCHEMA_VERSION } from '../src/backend/sqlite';
import { BackendStore } from '../src/backend/store';
import { WorkerChatActivity } from '../src/backend/worker/chatActivity';
import { SpaceSettingsPolicies, spaceBranchPrefix } from '../src/backend/worker/settings';
import { BackendWorker } from '../src/backend/worker/worker';
import { executeCommandAsync } from '../src/commands';
import { deleteChat } from '../src/domain/chats';
import { toolsFor } from '../src/runs/tools';
import { cleanTempDirs, makeRepo, startHarness, tempDir, waitFor } from './helpers';

import type { BackendTask, BackendTaskChatActivity } from '@clowdy/protocol';

afterAll(cleanTempDirs);
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) {
        await fn();
    }
});
function toolOf(tools: ReturnType<typeof toolsFor>, name: string) {
    const found = tools.find(tool => tool.name === name);
    if (!found) throw new Error(`Missing tool ${name}`);
    return found;
}
async function waitForBackend<T>(check: () => Promise<T | undefined | false | null>, what: string): Promise<T> {
    const deadline = Date.now() + 4000;
    for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
        await Bun.sleep(10);
    }
}
describe('Stage C1: backend chat registry survivors', () => {
    test('upgrades backend v23 database to v24 and backfills machine_chats + machine_chat_tasks', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'c1-v24-'));
        cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
        const first = await BackendStore.openSqlite(dir);
        const fixtureRaw = new Database(join(dir, 'backend.sqlite'));
        cleanup.push(() => fixtureRaw.close());
        const b = (await first.db.write(async tx => first.bootstrap(tx)))!;
        const space = await first.db.write(async tx => first.createSpace(tx, b.client.principal, b.team.id, 'Space'));
        const machines = new BackendMachines(first);
        const pair = await first.db.write(async tx =>
            machines.pair(tx, {
                code: (await machines.createPairing(tx, b.client.principal)).code,
                machineKey: crypto.randomUUID(),
                name: 'MacBook',
                platform: 'darwin',
                arch: 'arm64',
            })
        );
        await first.db.write(async tx =>
            machines.setSpaceGrant(tx, b.client.principal, pair.machine.id, space.id, true)
        );
        fixtureRaw.exec(`
            CREATE TABLE IF NOT EXISTS chats (
                id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), machineId TEXT NOT NULL REFERENCES machines(id),
                visibility TEXT NOT NULL CHECK(visibility IN ('private','team')), creatorUserId TEXT NOT NULL REFERENCES users(id),
                title TEXT NOT NULL, folderId TEXT REFERENCES space_folders(id), workspace TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('pending','ready','failed')), error TEXT, runStatus TEXT,
                seq INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
                mode TEXT NOT NULL DEFAULT 'default' CHECK(mode IN ('default','autopilot')));
            CREATE TABLE IF NOT EXISTS chat_tasks (chatId TEXT NOT NULL REFERENCES chats(id), taskId TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(chatId, taskId));
            CREATE TABLE IF NOT EXISTS worktree_removal_operations (
                id TEXT PRIMARY KEY, backendId TEXT NOT NULL, machineId TEXT NOT NULL REFERENCES machines(id),
                actorUserId TEXT NOT NULL REFERENCES users(id), disposition TEXT NOT NULL CHECK(disposition IN ('archive','delete')),
                state TEXT NOT NULL CHECK(state IN ('reserved','started','finalized','refused')), participants TEXT NOT NULL,
                fingerprint TEXT NOT NULL, scope TEXT NOT NULL, outcome TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS backend_chat_dispositions (
                chatId TEXT PRIMARY KEY REFERENCES chats(id), operationId TEXT NOT NULL REFERENCES worktree_removal_operations(id),
                archivedAt INTEGER, deletedAt INTEGER, CHECK((archivedAt IS NOT NULL) != (deletedAt IS NOT NULL)));
        `);
        fixtureRaw.run("INSERT INTO task_spaces VALUES (?, 'SP', 1, 1)", [space.id]);
        fixtureRaw.exec(`
            CREATE TABLE IF NOT EXISTS chats (
                id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), machineId TEXT NOT NULL REFERENCES machines(id),
                visibility TEXT NOT NULL CHECK(visibility IN ('private','team')), creatorUserId TEXT NOT NULL REFERENCES users(id),
                title TEXT NOT NULL, folderId TEXT REFERENCES space_folders(id), workspace TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('pending','ready','failed')), error TEXT, runStatus TEXT,
                seq INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
                mode TEXT NOT NULL DEFAULT 'default' CHECK(mode IN ('default','autopilot')));
            CREATE TABLE IF NOT EXISTS chat_tasks (chatId TEXT NOT NULL REFERENCES chats(id), taskId TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(chatId, taskId));
            CREATE TABLE IF NOT EXISTS worktree_removal_operations (
                id TEXT PRIMARY KEY, backendId TEXT NOT NULL, machineId TEXT NOT NULL REFERENCES machines(id),
                actorUserId TEXT NOT NULL REFERENCES users(id), disposition TEXT NOT NULL CHECK(disposition IN ('archive','delete')),
                state TEXT NOT NULL CHECK(state IN ('reserved','started','finalized','refused')), participants TEXT NOT NULL,
                fingerprint TEXT NOT NULL, scope TEXT NOT NULL, outcome TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS backend_chat_dispositions (
                chatId TEXT PRIMARY KEY REFERENCES chats(id), operationId TEXT NOT NULL REFERENCES worktree_removal_operations(id),
                archivedAt INTEGER, deletedAt INTEGER, CHECK((archivedAt IS NOT NULL) != (deletedAt IS NOT NULL)));
        `);
        fixtureRaw.run("INSERT INTO task_statuses VALUES ('sts_1', ?, 'Todo', 'todo', 0)", [space.id]);
        fixtureRaw.exec(`
            CREATE TABLE IF NOT EXISTS chats (
                id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), machineId TEXT NOT NULL REFERENCES machines(id),
                visibility TEXT NOT NULL CHECK(visibility IN ('private','team')), creatorUserId TEXT NOT NULL REFERENCES users(id),
                title TEXT NOT NULL, folderId TEXT REFERENCES space_folders(id), workspace TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('pending','ready','failed')), error TEXT, runStatus TEXT,
                seq INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
                mode TEXT NOT NULL DEFAULT 'default' CHECK(mode IN ('default','autopilot')));
            CREATE TABLE IF NOT EXISTS chat_tasks (chatId TEXT NOT NULL REFERENCES chats(id), taskId TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(chatId, taskId));
            CREATE TABLE IF NOT EXISTS worktree_removal_operations (
                id TEXT PRIMARY KEY, backendId TEXT NOT NULL, machineId TEXT NOT NULL REFERENCES machines(id),
                actorUserId TEXT NOT NULL REFERENCES users(id), disposition TEXT NOT NULL CHECK(disposition IN ('archive','delete')),
                state TEXT NOT NULL CHECK(state IN ('reserved','started','finalized','refused')), participants TEXT NOT NULL,
                fingerprint TEXT NOT NULL, scope TEXT NOT NULL, outcome TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS backend_chat_dispositions (
                chatId TEXT PRIMARY KEY REFERENCES chats(id), operationId TEXT NOT NULL REFERENCES worktree_removal_operations(id),
                archivedAt INTEGER, deletedAt INTEGER, CHECK((archivedAt IS NOT NULL) != (deletedAt IS NOT NULL)));
        `);
        fixtureRaw.run(
            "INSERT INTO tasks (id, spaceId, number, title, description, statusId, createdBy, createdAt, updatedAt, revision) VALUES ('tsk_1', ?, 1, 'T', '', 'sts_1', '{}', 1, 1, 1)",
            [space.id]
        );
        fixtureRaw.exec(`
            CREATE TABLE IF NOT EXISTS chats (
                id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), machineId TEXT NOT NULL REFERENCES machines(id),
                visibility TEXT NOT NULL CHECK(visibility IN ('private','team')), creatorUserId TEXT NOT NULL REFERENCES users(id),
                title TEXT NOT NULL, folderId TEXT REFERENCES space_folders(id), workspace TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('pending','ready','failed')), error TEXT, runStatus TEXT,
                seq INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
                mode TEXT NOT NULL DEFAULT 'default' CHECK(mode IN ('default','autopilot')));
            CREATE TABLE IF NOT EXISTS chat_tasks (chatId TEXT NOT NULL REFERENCES chats(id), taskId TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(chatId, taskId));
            CREATE TABLE IF NOT EXISTS worktree_removal_operations (
                id TEXT PRIMARY KEY, backendId TEXT NOT NULL, machineId TEXT NOT NULL REFERENCES machines(id),
                actorUserId TEXT NOT NULL REFERENCES users(id), disposition TEXT NOT NULL CHECK(disposition IN ('archive','delete')),
                state TEXT NOT NULL CHECK(state IN ('reserved','started','finalized','refused')), participants TEXT NOT NULL,
                fingerprint TEXT NOT NULL, scope TEXT NOT NULL, outcome TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS backend_chat_dispositions (
                chatId TEXT PRIMARY KEY REFERENCES chats(id), operationId TEXT NOT NULL REFERENCES worktree_removal_operations(id),
                archivedAt INTEGER, deletedAt INTEGER, CHECK((archivedAt IS NOT NULL) != (deletedAt IS NOT NULL)));
        `);
        fixtureRaw.run("INSERT INTO space_folders VALUES ('fld_1', ?, 'app', 'https://github.com/org/repo.git', 1)", [
            space.id,
        ]);
        fixtureRaw.exec(`
            CREATE TABLE IF NOT EXISTS chats (
                id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), machineId TEXT NOT NULL REFERENCES machines(id),
                visibility TEXT NOT NULL CHECK(visibility IN ('private','team')), creatorUserId TEXT NOT NULL REFERENCES users(id),
                title TEXT NOT NULL, folderId TEXT REFERENCES space_folders(id), workspace TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('pending','ready','failed')), error TEXT, runStatus TEXT,
                seq INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
                mode TEXT NOT NULL DEFAULT 'default' CHECK(mode IN ('default','autopilot')));
            CREATE TABLE IF NOT EXISTS chat_tasks (chatId TEXT NOT NULL REFERENCES chats(id), taskId TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(chatId, taskId));
            CREATE TABLE IF NOT EXISTS worktree_removal_operations (
                id TEXT PRIMARY KEY, backendId TEXT NOT NULL, machineId TEXT NOT NULL REFERENCES machines(id),
                actorUserId TEXT NOT NULL REFERENCES users(id), disposition TEXT NOT NULL CHECK(disposition IN ('archive','delete')),
                state TEXT NOT NULL CHECK(state IN ('reserved','started','finalized','refused')), participants TEXT NOT NULL,
                fingerprint TEXT NOT NULL, scope TEXT NOT NULL, outcome TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS backend_chat_dispositions (
                chatId TEXT PRIMARY KEY REFERENCES chats(id), operationId TEXT NOT NULL REFERENCES worktree_removal_operations(id),
                archivedAt INTEGER, deletedAt INTEGER, CHECK((archivedAt IS NOT NULL) != (deletedAt IS NOT NULL)));
        `);
        fixtureRaw.run(
            "INSERT INTO chats VALUES ('cht_keep', ?, ?, 'private', ?, 'Kept', 'fld_1', '{\"mode\":\"root\"}', 'ready', NULL, 'running', 0, 10, 20, 'default')",
            [space.id, pair.machine.id, b.user.id]
        );
        fixtureRaw.exec(`
            CREATE TABLE IF NOT EXISTS chats (
                id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), machineId TEXT NOT NULL REFERENCES machines(id),
                visibility TEXT NOT NULL CHECK(visibility IN ('private','team')), creatorUserId TEXT NOT NULL REFERENCES users(id),
                title TEXT NOT NULL, folderId TEXT REFERENCES space_folders(id), workspace TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('pending','ready','failed')), error TEXT, runStatus TEXT,
                seq INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
                mode TEXT NOT NULL DEFAULT 'default' CHECK(mode IN ('default','autopilot')));
            CREATE TABLE IF NOT EXISTS chat_tasks (chatId TEXT NOT NULL REFERENCES chats(id), taskId TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(chatId, taskId));
            CREATE TABLE IF NOT EXISTS worktree_removal_operations (
                id TEXT PRIMARY KEY, backendId TEXT NOT NULL, machineId TEXT NOT NULL REFERENCES machines(id),
                actorUserId TEXT NOT NULL REFERENCES users(id), disposition TEXT NOT NULL CHECK(disposition IN ('archive','delete')),
                state TEXT NOT NULL CHECK(state IN ('reserved','started','finalized','refused')), participants TEXT NOT NULL,
                fingerprint TEXT NOT NULL, scope TEXT NOT NULL, outcome TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS backend_chat_dispositions (
                chatId TEXT PRIMARY KEY REFERENCES chats(id), operationId TEXT NOT NULL REFERENCES worktree_removal_operations(id),
                archivedAt INTEGER, deletedAt INTEGER, CHECK((archivedAt IS NOT NULL) != (deletedAt IS NOT NULL)));
        `);
        fixtureRaw.run(
            "INSERT INTO chats VALUES ('cht_gone', ?, ?, 'private', ?, 'Deleted', 'fld_1', '{\"mode\":\"root\"}', 'ready', NULL, NULL, 0, 10, 20, 'default')",
            [space.id, pair.machine.id, b.user.id]
        );
        fixtureRaw.exec(`
            CREATE TABLE IF NOT EXISTS chats (
                id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), machineId TEXT NOT NULL REFERENCES machines(id),
                visibility TEXT NOT NULL CHECK(visibility IN ('private','team')), creatorUserId TEXT NOT NULL REFERENCES users(id),
                title TEXT NOT NULL, folderId TEXT REFERENCES space_folders(id), workspace TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('pending','ready','failed')), error TEXT, runStatus TEXT,
                seq INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
                mode TEXT NOT NULL DEFAULT 'default' CHECK(mode IN ('default','autopilot')));
            CREATE TABLE IF NOT EXISTS chat_tasks (chatId TEXT NOT NULL REFERENCES chats(id), taskId TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(chatId, taskId));
            CREATE TABLE IF NOT EXISTS worktree_removal_operations (
                id TEXT PRIMARY KEY, backendId TEXT NOT NULL, machineId TEXT NOT NULL REFERENCES machines(id),
                actorUserId TEXT NOT NULL REFERENCES users(id), disposition TEXT NOT NULL CHECK(disposition IN ('archive','delete')),
                state TEXT NOT NULL CHECK(state IN ('reserved','started','finalized','refused')), participants TEXT NOT NULL,
                fingerprint TEXT NOT NULL, scope TEXT NOT NULL, outcome TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS backend_chat_dispositions (
                chatId TEXT PRIMARY KEY REFERENCES chats(id), operationId TEXT NOT NULL REFERENCES worktree_removal_operations(id),
                archivedAt INTEGER, deletedAt INTEGER, CHECK((archivedAt IS NOT NULL) != (deletedAt IS NOT NULL)));
        `);
        fixtureRaw.run(
            "INSERT INTO worktree_removal_operations VALUES ('op_1', ?, ?, ?, 'delete', 'finalized', '[]', 'fp', '{}', NULL, 1, 1)",
            [first.backendId, pair.machine.id, b.user.id]
        );
        fixtureRaw.exec(`
            CREATE TABLE IF NOT EXISTS chats (
                id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), machineId TEXT NOT NULL REFERENCES machines(id),
                visibility TEXT NOT NULL CHECK(visibility IN ('private','team')), creatorUserId TEXT NOT NULL REFERENCES users(id),
                title TEXT NOT NULL, folderId TEXT REFERENCES space_folders(id), workspace TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('pending','ready','failed')), error TEXT, runStatus TEXT,
                seq INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
                mode TEXT NOT NULL DEFAULT 'default' CHECK(mode IN ('default','autopilot')));
            CREATE TABLE IF NOT EXISTS chat_tasks (chatId TEXT NOT NULL REFERENCES chats(id), taskId TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(chatId, taskId));
            CREATE TABLE IF NOT EXISTS worktree_removal_operations (
                id TEXT PRIMARY KEY, backendId TEXT NOT NULL, machineId TEXT NOT NULL REFERENCES machines(id),
                actorUserId TEXT NOT NULL REFERENCES users(id), disposition TEXT NOT NULL CHECK(disposition IN ('archive','delete')),
                state TEXT NOT NULL CHECK(state IN ('reserved','started','finalized','refused')), participants TEXT NOT NULL,
                fingerprint TEXT NOT NULL, scope TEXT NOT NULL, outcome TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS backend_chat_dispositions (
                chatId TEXT PRIMARY KEY REFERENCES chats(id), operationId TEXT NOT NULL REFERENCES worktree_removal_operations(id),
                archivedAt INTEGER, deletedAt INTEGER, CHECK((archivedAt IS NOT NULL) != (deletedAt IS NOT NULL)));
        `);
        fixtureRaw.run("INSERT INTO backend_chat_dispositions VALUES ('cht_gone', 'op_1', NULL, 30)");
        fixtureRaw.exec(`
            CREATE TABLE IF NOT EXISTS chats (
                id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), machineId TEXT NOT NULL REFERENCES machines(id),
                visibility TEXT NOT NULL CHECK(visibility IN ('private','team')), creatorUserId TEXT NOT NULL REFERENCES users(id),
                title TEXT NOT NULL, folderId TEXT REFERENCES space_folders(id), workspace TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('pending','ready','failed')), error TEXT, runStatus TEXT,
                seq INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
                mode TEXT NOT NULL DEFAULT 'default' CHECK(mode IN ('default','autopilot')));
            CREATE TABLE IF NOT EXISTS chat_tasks (chatId TEXT NOT NULL REFERENCES chats(id), taskId TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(chatId, taskId));
            CREATE TABLE IF NOT EXISTS worktree_removal_operations (
                id TEXT PRIMARY KEY, backendId TEXT NOT NULL, machineId TEXT NOT NULL REFERENCES machines(id),
                actorUserId TEXT NOT NULL REFERENCES users(id), disposition TEXT NOT NULL CHECK(disposition IN ('archive','delete')),
                state TEXT NOT NULL CHECK(state IN ('reserved','started','finalized','refused')), participants TEXT NOT NULL,
                fingerprint TEXT NOT NULL, scope TEXT NOT NULL, outcome TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS backend_chat_dispositions (
                chatId TEXT PRIMARY KEY REFERENCES chats(id), operationId TEXT NOT NULL REFERENCES worktree_removal_operations(id),
                archivedAt INTEGER, deletedAt INTEGER, CHECK((archivedAt IS NOT NULL) != (deletedAt IS NOT NULL)));
        `);
        fixtureRaw.run("INSERT INTO chat_tasks VALUES ('cht_keep', 'tsk_1')");
        fixtureRaw.exec(`
            CREATE TABLE IF NOT EXISTS chats (
                id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), machineId TEXT NOT NULL REFERENCES machines(id),
                visibility TEXT NOT NULL CHECK(visibility IN ('private','team')), creatorUserId TEXT NOT NULL REFERENCES users(id),
                title TEXT NOT NULL, folderId TEXT REFERENCES space_folders(id), workspace TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('pending','ready','failed')), error TEXT, runStatus TEXT,
                seq INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
                mode TEXT NOT NULL DEFAULT 'default' CHECK(mode IN ('default','autopilot')));
            CREATE TABLE IF NOT EXISTS chat_tasks (chatId TEXT NOT NULL REFERENCES chats(id), taskId TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(chatId, taskId));
            CREATE TABLE IF NOT EXISTS worktree_removal_operations (
                id TEXT PRIMARY KEY, backendId TEXT NOT NULL, machineId TEXT NOT NULL REFERENCES machines(id),
                actorUserId TEXT NOT NULL REFERENCES users(id), disposition TEXT NOT NULL CHECK(disposition IN ('archive','delete')),
                state TEXT NOT NULL CHECK(state IN ('reserved','started','finalized','refused')), participants TEXT NOT NULL,
                fingerprint TEXT NOT NULL, scope TEXT NOT NULL, outcome TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS backend_chat_dispositions (
                chatId TEXT PRIMARY KEY REFERENCES chats(id), operationId TEXT NOT NULL REFERENCES worktree_removal_operations(id),
                archivedAt INTEGER, deletedAt INTEGER, CHECK((archivedAt IS NOT NULL) != (deletedAt IS NOT NULL)));
        `);
        fixtureRaw.run("INSERT INTO task_local_chats VALUES ('tsk_1', ?, ?, ?, 'cht_local', 'waiting_user', 15, 25)", [
            space.id,
            pair.machine.id,
            b.user.id,
        ]);
        await first.close();
        // Roll database back to pre-v24 state and verify upgrade path runs cleanly.
        const raw = new Database(join(dir, 'backend.sqlite'));
        raw.exec(
            'PRAGMA foreign_keys=OFF; DROP TABLE machine_chat_tasks; DROP TABLE machine_chats; PRAGMA user_version=23;'
        );
        raw.close();
        const upgraded = await BackendStore.openSqlite(dir);
        cleanup.push(() => upgraded.close());
        const upgradedRaw = new Database(join(dir, 'backend.sqlite'));
        cleanup.push(() => upgradedRaw.close());
        expect(
            (
                upgradedRaw.query('PRAGMA user_version').get() as {
                    user_version: number;
                }
            ).user_version
        ).toBe(SCHEMA_VERSION);
        expect(upgradedRaw.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chats'").get()).toBeNull();
        expect(
            upgradedRaw.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_tasks'").get()
        ).toBeNull();
        const rows = upgradedRaw.query('SELECT id, ownerUserId, runStatus FROM machine_chats ORDER BY id').all() as {
            id: string;
            ownerUserId: string;
            runStatus: string | null;
        }[];
        expect(rows).toEqual([
            { id: 'cht_keep', ownerUserId: b.user.id, runStatus: 'running' },
            { id: 'cht_local', ownerUserId: b.user.id, runStatus: 'waiting_user' },
        ]);
        const links = upgradedRaw.query('SELECT chatId, taskId FROM machine_chat_tasks ORDER BY chatId').all() as {
            chatId: string;
            taskId: string;
        }[];
        expect(links).toEqual([
            { chatId: 'cht_keep', taskId: 'tsk_1' },
            { chatId: 'cht_local', taskId: 'tsk_1' },
        ]);
    });
    test('native chats claim Space tasks with owner attribution, sync live activity, read Space settings, and validate GitHub targets', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'c1-backend-'));
        cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
        const store = await BackendStore.openSqlite(dir);
        cleanup.push(() => store.close());
        const b = (await store.db.write(async tx => store.bootstrap(tx)))!;
        const bob = await store.db.write(async tx => store.createUser(tx, b.admin.principal, 'Bob'));
        await store.db.write(async tx => store.setMembership(tx, b.admin.principal, b.team.id, bob.user.id, 'member'));
        const carol = await store.db.write(async tx => store.createUser(tx, b.admin.principal, 'Carol'));
        await store.db.write(async tx =>
            store.setMembership(tx, b.admin.principal, b.team.id, carol.user.id, 'member')
        );
        const space = await store.db.write(async tx =>
            store.createSpace(tx, b.client.principal, b.team.id, 'Engineering')
        );
        const machines = new BackendMachines(store);
        const paired = await store.db.write(async tx =>
            machines.pair(tx, {
                code: (await machines.createPairing(tx, b.client.principal)).code,
                machineKey: crypto.randomUUID(),
                name: 'Alice Laptop',
                platform: 'darwin',
                arch: 'arm64',
            })
        );
        await store.db.write(async tx =>
            machines.update(tx, b.client.principal, paired.machine.id, { teamId: b.team.id }, false)
        );
        await store.db.write(async tx =>
            machines.setSpaceGrant(tx, b.client.principal, paired.machine.id, space.id, true)
        );
        await store.db.write(async tx =>
            machines.grantWorkspace(tx, b.client.principal, paired.machine.id, bob.user.id, {
                confirmation: BACKEND_WORKSPACE_CONFIRMATION,
            })
        );
        const { privateKey } = generateKeyPairSync('rsa', {
            modulusLength: 2048,
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
            publicKeyEncoding: { type: 'spki', format: 'pem' },
        });
        const githubIssuer = new GitHubInstallationIssuer(store, '12345', privateKey);
        const server = startBackend(store, { githubIssuer });
        cleanup.push(() => server.stop(true));
        const backendUrl = `http://127.0.0.1:${server.port}`;
        const api = async (token: string, method: string, path: string, body?: unknown) =>
            fetch(`${backendUrl}/v1/${path}`, {
                method,
                headers: {
                    authorization: `Bearer ${token}`,
                    'x-clowdy-backend-protocol': '1',
                    'content-type': 'application/json',
                },
                ...(body !== undefined && { body: JSON.stringify(body) }),
            });
        // Space settings & folder setup.
        await api(b.client.token, 'PUT', `spaces/${space.id}/settings`, {
            values: { branchPrefix: 'eng', archiveRetention: 7 },
            revision: 0,
        });
        const folderRes = await api(b.client.token, 'POST', `spaces/${space.id}/folders`, {
            name: 'app',
            gitUrl: 'https://github.com/org/repo.git',
        });
        expect(folderRes.status).toBe(200);
        const folder = (await folderRes.json()) as {
            id: string;
        };
        const taskRes = await api(b.client.token, 'POST', `spaces/${space.id}/tasks`, { title: 'Native claim' });
        const task = (await taskRes.json()) as BackendTask;
        // Wire local daemon linked to this backend Space + start WorkerChatActivity + SpaceSettingsPolicies.
        const h = await startHarness();
        cleanup.push(async () => {
            closeWorkerStore(h.config.dataDir);
            await h.stop();
        });
        const repo = makeRepo(tempDir('c1-repo'), 'app');
        const { project } = h.ok('project.add', { name: 'Engineering', folders: [repo] });
        const workerStore = workerStoreFor(h.config.dataDir);
        workerStore.saveMembership({
            backendId: store.backendId,
            machineId: paired.machine.id,
            url: backendUrl,
            token: paired.credential.token,
            ca: null,
        });
        workerStore.link(project.id, store.backendId, space.id);
        let activityRef: WorkerChatActivity | undefined;
        const worker = new BackendWorker(workerStore, {
            version: '1.0.0',
            onConnected: id => activityRef?.syncBackend(id),
        });
        const activity = new WorkerChatActivity(h.store, workerStore, (backendId, entries) =>
            worker.chatActivity(backendId, entries)
        );
        activityRef = activity;
        cleanup.push(() => {
            activity.stop();
            worker.stop();
        });
        activity.start();
        worker.start();
        await waitFor(() => worker.connected(store.backendId), 'worker connected');
        // Space settings helpers read Space branchPrefix & archiveRetention cleanly.
        expect(await spaceBranchPrefix(h.config.dataDir, project.id)).toBe('eng');
        const retentionPolicies = new SpaceSettingsPolicies(h.config.dataDir);
        cleanup.push(() => retentionPolicies.stop());
        await retentionPolicies.refresh();
        expect(retentionPolicies.policies.of(project.id)).toBe(7);
        // Bob creates a native chat on Alice's machine -> synced via chat-activity & claims task!
        const bobActor = memberActor(store.backendId, bob.user.id, new Set([project.id]));
        const bobCreate = (await executeCommandAsync(
            h.daemon.services,
            { requestId: 'c1-bob-1', type: 'chat.create', projectId: project.id, title: 'Bob Secret Title' },
            bobActor
        )) as {
            ok: true;
            data: {
                chat: {
                    id: string;
                };
            };
        };
        expect(bobCreate.ok).toBe(true);
        const bobChatId = bobCreate.data.chat.id;
        await waitForBackend(async () => {
            const row = (await store.db.read(tx =>
                tx.one('SELECT id, "ownerUserId" FROM machine_chats WHERE id=$1', [bobChatId])
            )) as {
                id: string;
                ownerUserId: string;
            } | null;
            return row?.ownerUserId === bob.user.id ? row : undefined;
        }, 'bob native chat synced');
        const bobRun = h.store.tx(() =>
            h.daemon.services.runs.createRun({
                project,
                role: 'orchestrator',
                chatId: bobChatId,
                summary: 'Bob run',
                engine: 'fake',
            })
        );
        const bobTools = toolsFor(
            {
                store: h.store,
                runs: h.daemon.services.runs,
                threads: h.daemon.services.threads,
                workflows: h.daemon.services.workflows,
                config: h.config,
            },
            bobRun,
            'autopilot',
            'mcp'
        );
        const claimed = (await toolOf(bobTools, 'task_claim').execute(
            { taskId: task.key },
            new AbortController().signal
        )) as {
            claim: {
                state: string;
                actor: {
                    ownerUserId?: string;
                };
            };
        };
        expect(claimed.claim.state).toBe('accepted');
        expect(claimed.claim.actor.ownerUserId).toBe(bob.user.id);
        // Unregistered arbitrary chat IDs still fail claim with 403.
        const badClaim = await fetch(`${backendUrl}/v1/spaces/${space.id}/tasks/${task.key}/claims`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${paired.credential.token}`,
                'x-clowdy-backend-protocol': '1',
                'x-clowdy-chat': 'cht_unregistered',
            },
        });
        expect(badClaim.status).toBe(403);
        // Task activity shows claim metadata to Alice WITHOUT leaking title/chatId, and gives Bob localChat!
        const aliceActivity = (await (
            await api(b.client.token, 'GET', `spaces/${space.id}/tasks/${task.key}/chats`)
        ).json()) as BackendTaskChatActivity[];
        expect(aliceActivity).toEqual([
            {
                readable: false,
                visibility: 'private',
                creatorUserId: bob.user.id,
                state: 'ready',
                runStatus: 'queued',
                claim: true,
                local: true,
            },
        ]);
        const bobActivity = (await (
            await api(bob.credential.token, 'GET', `spaces/${space.id}/tasks/${task.key}/chats`)
        ).json()) as BackendTaskChatActivity[];
        expect(bobActivity).toEqual([
            {
                readable: false,
                visibility: 'private',
                creatorUserId: bob.user.id,
                state: 'ready',
                runStatus: 'queued',
                claim: true,
                local: true,
                localChat: { machineId: paired.machine.id, localChatId: bobChatId },
            },
        ]);
        // GitHub execute validates native machine_chats ownership (rejects Carol, rejects Bob after workspace grant revocation).
        const carolExec = await api(carol.credential.token, 'POST', `spaces/${space.id}/github/execute`, {
            machineId: paired.machine.id,
            chatId: bobChatId,
            folderId: folder.id,
            identity: 'team',
            repository: 'org/repo',
            operation: 'fetch',
        });
        expect(carolExec.status).toBe(404);
        expect(
            (await api(b.client.token, 'DELETE', `machines/${paired.machine.id}/workspace-grants/${bob.user.id}`))
                .status
        ).toBe(200);
        const revokedBobExec = await api(bob.credential.token, 'POST', `spaces/${space.id}/github/execute`, {
            machineId: paired.machine.id,
            chatId: bobChatId,
            folderId: folder.id,
            identity: 'team',
            repository: 'org/repo',
            operation: 'fetch',
        });
        expect(revokedBobExec.status).toBe(403);
        // Deleting Bob's native chat syncs deletion to machine_chats and releases its claim.
        h.store.tx(() =>
            h.store.db.run("UPDATE runs SET status = 'succeeded', finished_at = ? WHERE id = ?", [
                Date.now(),
                bobRun.id,
            ])
        );
        deleteChat(h.store, bobChatId, h.daemon.services.attachments);
        await waitForBackend(
            async () => !(await store.db.read(tx => tx.one('SELECT 1 FROM machine_chats WHERE id=$1', [bobChatId]))),
            'bob chat deleted'
        );
        const liveClaim = (await store.db.read(tx =>
            tx.one('SELECT state, reason FROM task_claims WHERE \"taskId\"=$1 AND \"chatId\"=$2', [task.id, bobChatId])
        )) as {
            state: string;
            reason: string | null;
        };
        expect(liveClaim).toEqual({ state: 'released', reason: 'Chat deleted' });
    });
});
