import { Database } from 'bun:sqlite';
import { afterAll, afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKEND_WORKSPACE_CONFIRMATION, type BackendTaskChatActivity } from '@clowdy/protocol';

import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { BackendTasks } from '../src/backend/tasks';
import { cleanTempDirs } from './helpers';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
afterAll(cleanTempDirs);
async function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-chat-visibility-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(directory);
    const raw = new Database(join(directory, 'backend.sqlite'));
    cleanup.push(() => raw.close());
    cleanup.push(async () => await store.close());
    const {
        admin,
        client: alice,
        user: aliceUser,
        team: personal,
    } = (await store.db.write(async tx => store.bootstrap(tx)))!;
    const server = startBackend(store);
    cleanup.push(() => server.stop(true));
    const url = `http://127.0.0.1:${server.port}`;
    const call = async <T = any>(
        token: string,
        method: string,
        path: string,
        body?: unknown,
        headers: Record<string, string> = {}
    ) => {
        const response = await fetch(`${url}/v1/${path}`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
                ...headers,
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, body: (await response.json()) as T };
    };
    const bob = await store.db.write(async tx => store.createUser(tx, admin.principal, 'Bob'));
    const eve = await store.db.write(async tx => store.createUser(tx, admin.principal, 'Eve'));
    const team = await store.db.write(async tx => store.createTeam(tx, admin.principal, 'Engineering'));
    await store.db.write(async tx => store.setMembership(tx, admin.principal, team.id, aliceUser.id, 'admin'));
    await store.db.write(async tx => store.setMembership(tx, admin.principal, team.id, bob.user.id, 'member'));
    const evesTeam = await store.db.write(async tx => store.createTeam(tx, admin.principal, 'Elsewhere'));
    await store.db.write(async tx => store.setMembership(tx, admin.principal, evesTeam.id, eve.user.id, 'admin'));
    const space = await store.db.write(async tx => store.createSpace(tx, alice.principal, team.id, 'Clowdy'));
    const other = await store.db.write(async tx => store.createSpace(tx, alice.principal, personal.id, 'Personal'));
    const machines = new BackendMachines(store);
    const pairing = await store.db.write(async tx => machines.createPairing(tx, admin.principal, aliceUser.id));
    const machine = await store.db.write(async tx =>
        machines.pair(tx, {
            code: pairing.code,
            machineKey: 'laptop-key',
            name: 'Laptop',
            platform: 'linux',
            arch: 'x64',
        })
    );
    return { raw, store, admin, call, alice, aliceUser, bob, eve, team, space, other, machine, machines };
}
test('native chat work on a shared task is private activity: who and how far for others, where only for its owner', async () => {
    const f = await fixture();
    await f.store.db.write(async tx =>
        f.machines.setSpaceGrant(tx, f.alice.principal, f.machine.machine.id, f.space.id, true)
    );
    const task = (await f.call(f.alice.token, 'POST', `spaces/${f.space.id}/tasks`, { title: 'Shared work' })).body;
    const record = (
        token: string,
        chat: string | undefined,
        body: unknown = { runStatus: 'running' },
        ref = task.key
    ) =>
        f.call(
            token,
            'POST',
            `spaces/${f.space.id}/tasks/${ref}/local-chats`,
            body,
            chat ? { 'x-clowdy-chat': chat } : {}
        );
    const worker = f.machine.credential.token;
    const recorded = await record(worker, 'cht_local1');
    expect(recorded.status).toBe(200);
    expect(recorded.body).toEqual({ taskId: task.id, localChatId: 'cht_local1', runStatus: 'running' });
    expect((await record(worker, 'cht_local1', {})).body.runStatus).toBe('running');
    const activity = async (token: string) =>
        (await f.call<BackendTaskChatActivity[]>(token, 'GET', `spaces/${f.space.id}/tasks/${task.key}/chats`)).body;
    expect(await activity(f.bob.credential.token)).toEqual([
        {
            readable: false,
            visibility: 'private',
            creatorUserId: f.aliceUser.id,
            state: 'ready',
            runStatus: 'running',
            claim: false,
            local: true,
        },
    ]);
    expect(await activity(f.alice.token)).toEqual([
        expect.objectContaining({
            readable: false,
            local: true,
            localChat: { machineId: f.machine.machine.id, localChatId: 'cht_local1' },
        }),
    ]);
    expect((await f.call(f.alice.token, 'GET', `spaces/${f.space.id}/tasks/${task.key}`)).body.task.claim).toBeNull();
});
test('only a granted worker records a native chat, for a valid ID, on an open non-archived task', async () => {
    const f = await fixture();
    const task = (await f.call(f.alice.token, 'POST', `spaces/${f.space.id}/tasks`, { title: 'Shared work' })).body;
    const path = `spaces/${f.space.id}/tasks/${task.key}/local-chats`;
    const worker = f.machine.credential.token;
    const record = (token: string, chat?: string, ref = path) =>
        f.call(token, 'POST', ref, { runStatus: 'running' }, chat ? { 'x-clowdy-chat': chat } : {});
    expect((await record(worker, 'cht_local1')).status).toBe(403);
    await f.store.db.write(async tx =>
        f.machines.setSpaceGrant(tx, f.alice.principal, f.machine.machine.id, f.space.id, true)
    );
    expect((await record(f.alice.token, 'cht_local1')).status).toBe(403);
    expect((await record(f.eve.credential.token, 'cht_local1')).status).toBe(403);
    expect((await record(worker)).status).toBe(400);
    expect((await record(worker, 'local:cht_x')).status).toBe(400);
    expect(
        (await f.call(worker, 'POST', path, { runStatus: 'exploding' }, { 'x-clowdy-chat': 'cht_local1' })).status
    ).toBe(400);
    expect((await record(worker, 'cht_local1', `spaces/${f.space.id}/tasks/CLO-99/local-chats`)).status).toBe(404);
    expect((await record(worker, 'cht_local1', `spaces/${f.other.id}/tasks/${task.key}/local-chats`)).status).toBe(403);
    await f.call(f.alice.token, 'PATCH', `spaces/${f.space.id}/tasks/${task.key}`, { status: 'canceled' });
    expect((await record(worker, 'cht_local1')).status).toBe(400);
    expect(f.raw.query('SELECT COUNT(*) AS n FROM machine_chat_tasks').get()).toEqual({ n: 0 });
    expect(f.raw.query('SELECT COUNT(*) AS n FROM task_local_chats').get()).toEqual({ n: 0 });
});
test('an archived Space takes no new local chat record, and revoking a Space grant hides activity', async () => {
    const f = await fixture();
    await f.store.db.write(async tx =>
        f.machines.setSpaceGrant(tx, f.alice.principal, f.machine.machine.id, f.space.id, true)
    );
    const task = (await f.call(f.alice.token, 'POST', `spaces/${f.space.id}/tasks`, { title: 'Shared work' })).body;
    await f.store.db.write(async tx =>
        f.store.updateSpace(tx, f.alice.principal, f.team.id, f.space.id, { archived: true })
    );
    const refused = await f.call(
        f.machine.credential.token,
        'POST',
        `spaces/${f.space.id}/tasks/${task.key}/local-chats`,
        { runStatus: 'running' },
        { 'x-clowdy-chat': 'cht_local1' }
    );
    expect(refused.status).toBe(409);
    await f.store.db.write(async tx =>
        f.store.updateSpace(tx, f.alice.principal, f.team.id, f.space.id, { archived: false })
    );
    await f.call(
        f.machine.credential.token,
        'POST',
        `spaces/${f.space.id}/tasks/${task.key}/local-chats`,
        { runStatus: 'waiting_user' },
        { 'x-clowdy-chat': 'cht_local1' }
    );
    expect((await f.call(f.alice.token, 'GET', `spaces/${f.space.id}/tasks/${task.key}/chats`)).body).toHaveLength(1);
    await f.store.db.write(async tx =>
        f.machines.setSpaceGrant(tx, f.alice.principal, f.machine.machine.id, f.space.id, false)
    );
    expect((await f.call(f.alice.token, 'GET', `spaces/${f.space.id}/tasks/${task.key}/chats`)).body).toEqual([]);
    await f.store.db.write(async tx =>
        f.machines.setSpaceGrant(tx, f.alice.principal, f.machine.machine.id, f.space.id, true)
    );
    expect((await f.call(f.alice.token, 'DELETE', `spaces/${f.space.id}/tasks/${task.key}`)).status).toBe(200);
    expect(f.raw.query('SELECT COUNT(*) AS n FROM machine_chat_tasks').get()).toEqual({ n: 0 });
    expect(f.raw.query('SELECT COUNT(*) AS n FROM task_local_chats').get()).toEqual({ n: 0 });
});
test('chat owner attribution requires machine workspace access and deleted chats never resurrect in taskActivity', async () => {
    const f = await fixture();
    await f.store.db.write(async tx =>
        f.machines.setSpaceGrant(tx, f.alice.principal, f.machine.machine.id, f.space.id, true)
    );
    const task = (await f.call(f.alice.token, 'POST', `spaces/${f.space.id}/tasks`, { title: 'Attribution' })).body;
    const workerToken = f.machine.credential.token;
    // Bob is a Space member but has NO workspace grant on Alice's machine: refused on x-clowdy-chat-owner and skipped in upsertMachineChats.
    const spoofedHeader = await f.call(
        workerToken,
        'POST',
        `spaces/${f.space.id}/tasks/${task.key}/local-chats`,
        { runStatus: 'running' },
        { 'x-clowdy-chat': 'cht_spoof', 'x-clowdy-chat-owner': f.bob.user.id }
    );
    expect(spoofedHeader.status).toBe(403);
    const tasks = new BackendTasks(f.store, f.machines);
    await f.store.db.write(async tx =>
        tasks.upsertMachineChats(tx, f.machine.machine.id, [
            {
                id: 'cht_spoof_ws',
                spaceId: f.space.id,
                projectId: 'prj_1',
                ownerUserId: f.bob.user.id,
                runStatus: 'running',
                createdAt: 1,
                updatedAt: 2,
            },
        ])
    );
    expect(f.raw.query('SELECT 1 FROM machine_chats WHERE id=?').get('cht_spoof_ws')).toBeNull();
    // Granting Bob workspace access on Alice's shared machine enables attribution.
    await f.store.db.write(async tx =>
        f.machines.update(tx, f.alice.principal, f.machine.machine.id, { teamId: f.team.id }, false)
    );
    await f.store.db.write(async tx =>
        f.machines.grantWorkspace(tx, f.alice.principal, f.machine.machine.id, f.bob.user.id, {
            confirmation: BACKEND_WORKSPACE_CONFIRMATION,
        })
    );
    const allowed = await f.call(
        workerToken,
        'POST',
        `spaces/${f.space.id}/tasks/${task.key}/local-chats`,
        { runStatus: 'running' },
        { 'x-clowdy-chat': 'cht_bob_legit', 'x-clowdy-chat-owner': f.bob.user.id }
    );
    expect(allowed.status).toBe(200);
    expect((await f.call(f.alice.token, 'GET', `spaces/${f.space.id}/tasks/${task.key}/chats`)).body).toHaveLength(1);
    // Deleting the chat via upsertMachineChats removes it cleanly and it never resurrects in taskActivity.
    await f.store.db.write(async tx =>
        tasks.upsertMachineChats(tx, f.machine.machine.id, [
            {
                id: 'cht_bob_legit',
                spaceId: f.space.id,
                projectId: 'prj_1',
                ownerUserId: f.bob.user.id,
                runStatus: null,
                deleted: true,
                createdAt: 1,
                updatedAt: 3,
            },
        ])
    );
    expect((await f.call(f.alice.token, 'GET', `spaces/${f.space.id}/tasks/${task.key}/chats`)).body).toEqual([]);
});
