import { afterAll, afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendChats } from '../src/backend/chats';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { BackendTasks } from '../src/backend/tasks';
import { cleanTempDirs } from './helpers';

import type { BackendTaskChatActivity } from '@clowdy/protocol';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
afterAll(cleanTempDirs);

/**
 * One disposable backend: Alice and Bob in one team with a shared Space, Eve in another team, Alice's machine, and chats written
 * straight into the store (their transcript and routing are covered by backend-chats.test.ts; here only who sees what counts).
 */
async function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-chat-visibility-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = new BackendStore(directory);
    cleanup.push(() => store.close());
    const { admin, client: alice, user: aliceUser, team: personal } = store.bootstrap()!;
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
    const bob = store.createUser(admin.principal, 'Bob');
    const eve = store.createUser(admin.principal, 'Eve');
    const team = store.createTeam(admin.principal, 'Engineering');
    store.setMembership(admin.principal, team.id, aliceUser.id, 'admin');
    store.setMembership(admin.principal, team.id, bob.user.id, 'member');
    const evesTeam = store.createTeam(admin.principal, 'Elsewhere');
    store.setMembership(admin.principal, evesTeam.id, eve.user.id, 'admin');
    const space = store.createSpace(alice.principal, team.id, 'Clowdy');
    const other = store.createSpace(alice.principal, personal.id, 'Personal');
    const machines = new BackendMachines(store);
    const pairing = machines.createPairing(admin.principal, aliceUser.id);
    const machine = machines.pair({
        code: pairing.code,
        machineKey: 'laptop-key',
        name: 'Laptop',
        platform: 'linux',
        arch: 'x64',
    });
    const chat = (
        id: string,
        visibility: 'private' | 'team',
        creatorUserId: string,
        title: string,
        spaceId = space.id
    ) =>
        store.db.run(
            `INSERT INTO chats (id, spaceId, machineId, visibility, creatorUserId, title, workspace, state, runStatus, createdAt, updatedAt)
            VALUES (?,?,?,?,?,?,'{"mode":"root"}','ready','running',?,0)`,
            [id, spaceId, machine.machine.id, visibility, creatorUserId, title, Number(id.replace(/\D/g, '')) || 0]
        );
    const item = (chatId: string, text: string) =>
        store.db.run('INSERT INTO chat_items VALUES (?,?,?,?,?,?,?)', [
            chatId,
            `itm_${chatId}`,
            'run_1',
            1,
            1,
            JSON.stringify({ id: `itm_${chatId}`, runId: 'run_1', seq: 1, body: { kind: 'user', text } }),
            null,
        ]);
    return { store, admin, call, alice, aliceUser, bob, eve, team, space, other, machine, machines, chat, item };
}

test('a formerly shared chat is available only to its creator and cannot be shared again', async () => {
    const f = await fixture();
    f.chat('cht_1', 'team', f.aliceUser.id, 'Secret plan');
    f.item('cht_1', 'private words');
    const path = `spaces/${f.space.id}/chats`;
    const bob = f.bob.credential.token;

    expect((await f.call(bob, 'GET', path)).body).toEqual([]);
    expect((await f.call(bob, 'GET', `${path}/cht_1/items`)).status).toBe(404);
    expect((await f.call(bob, 'POST', `${path}/cht_1/messages`, { commandId: 'reply', text: 'hello' })).status).toBe(
        404
    );
    expect((await f.call(f.alice.token, 'POST', `${path}/cht_1/share`)).status).toBe(404);
    expect((await f.call(f.alice.token, 'GET', `${path}/cht_1`)).body.chat.visibility).toBe('private');
    expect((await f.call(f.alice.token, 'GET', `${path}/cht_1/items`)).body.items[0].item.body.text).toBe(
        'private words'
    );
});

test('a legacy queued reply or fork cannot run after chat sharing ends', async () => {
    const f = await fixture();
    const machineId = f.machine.machine.id;
    f.chat('cht_1', 'team', f.aliceUser.id, 'Source');
    f.chat('cht_2', 'private', f.bob.user.id, 'Fork');
    const queue = (id: string, op: string, chatId: string, payload: object, state: string) =>
        f.store.db.run(
            `INSERT INTO machine_requests
                (id, machineId, requesterUserId, op, payload, spaceId, chatId, state, createdAt, updatedAt, expiresAt)
                VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
            [
                id,
                machineId,
                f.bob.user.id,
                op,
                JSON.stringify(payload),
                f.space.id,
                chatId,
                state,
                1,
                1,
                Date.now() + 60_000,
            ]
        );
    queue('reply', 'chat.send', 'cht_1', { text: 'hello' }, 'pending');
    queue('fork', 'chat.fork', 'cht_2', { sourceChatId: 'cht_1', itemId: 'item' }, 'delivered');

    expect(f.machines.outgoing(machineId)).toEqual([]);
    expect(f.store.db.query('SELECT state, error FROM machine_requests ORDER BY seq').all()).toEqual([
        { state: 'failed', error: 'Chat access ended' },
        { state: 'failed', error: 'Chat access ended' },
    ]);
});

test('a shared task shows collaborators who works in a private chat and how far, without its title or history', async () => {
    const f = await fixture();
    const task = (await f.call(f.alice.token, 'POST', `spaces/${f.space.id}/tasks`, { title: 'Shared work' })).body;
    f.chat('cht_1', 'private', f.aliceUser.id, 'Alice private title');
    f.chat('cht_2', 'team', f.bob.user.id, 'Team chat');
    f.chat('cht_3', 'private', f.bob.user.id, 'Bob private title');
    f.chat('cht_4', 'team', f.aliceUser.id, 'Unrelated');
    f.item('cht_1', 'secret transcript');
    f.store.db.run('INSERT INTO chat_tasks VALUES (?,?)', ['cht_2', task.id]);
    f.store.db.run('INSERT INTO chat_tasks VALUES (?,?)', ['cht_3', task.id]);
    // Alice's private chat holds the live claim without a chat_tasks link: it is still the task's activity.
    f.store.db.run('INSERT INTO task_claims VALUES (?,?,?,?,?,?,?,?,?,?)', [
        'clm_1',
        task.id,
        f.machine.machine.id,
        'cht_1',
        null,
        JSON.stringify({ kind: 'user', userId: f.aliceUser.id }),
        'accepted',
        null,
        1,
        1,
    ]);
    const activity = async (token: string, spaceId = f.space.id, ref = task.key) =>
        f.call<BackendTaskChatActivity[]>(token, 'GET', `spaces/${spaceId}/tasks/${ref}/chats`);

    const forBob = await activity(f.bob.credential.token);
    expect(forBob.status).toBe(200);
    expect(forBob.body).toEqual([
        {
            readable: false,
            visibility: 'private',
            creatorUserId: f.aliceUser.id,
            state: 'ready',
            runStatus: 'running',
            claim: true,
        },
        expect.objectContaining({ readable: true, chatId: 'cht_2', title: 'Team chat', visibility: 'private' }),
        expect.objectContaining({ readable: true, chatId: 'cht_3', title: 'Bob private title', claim: false }),
    ]);
    // Nothing of Alice's private chat beyond who and how far: no ID, title, machine or text.
    const text = JSON.stringify(forBob.body);
    for (const leak of ['cht_1', 'Alice private title', 'secret transcript']) expect(text).not.toContain(leak);
    expect(Object.keys(forBob.body[0]).sort()).toEqual(
        ['claim', 'creatorUserId', 'readable', 'runStatus', 'state', 'visibility'].sort()
    );

    // Alice reads her own private chat whole and sees Bob's private one only as activity.
    const forAlice = (await activity(f.alice.token)).body;
    expect(forAlice[0]).toMatchObject({ readable: true, chatId: 'cht_1', title: 'Alice private title', claim: true });
    expect(forAlice[2]).toEqual({
        readable: false,
        visibility: 'private',
        creatorUserId: f.bob.user.id,
        state: 'ready',
        runStatus: 'running',
        claim: false,
    });
    expect(JSON.stringify(forAlice)).not.toContain('Bob private title');
    expect(JSON.stringify(forAlice)).not.toContain('Unrelated');

    // Outsiders and other Spaces get nothing.
    expect((await activity(f.eve.credential.token)).status).toBe(403);
    expect((await activity(f.alice.token, f.other.id)).status).toBe(404);
    expect((await activity(f.alice.token, f.space.id, 'CLO-99')).status).toBe(404);

    expect(forAlice[1]).toMatchObject({ readable: false, creatorUserId: f.bob.user.id });
    expect(JSON.stringify(forAlice)).not.toContain('Team chat');
});

test('a member removed from the team loses task activity', async () => {
    const f = await fixture();
    const task = (await f.call(f.alice.token, 'POST', `spaces/${f.space.id}/tasks`, { title: 'Shared work' })).body;
    f.chat('cht_1', 'private', f.bob.user.id, 'Bob private');
    f.store.db.run('INSERT INTO chat_tasks VALUES (?,?)', ['cht_1', task.id]);
    f.store.setMembership(f.admin.principal, f.team.id, f.bob.user.id, null);
    expect((await f.call(f.bob.credential.token, 'GET', `spaces/${f.space.id}/tasks/${task.key}/chats`)).status).toBe(
        403
    );
    expect(
        (f.store.db.query('SELECT visibility FROM chats WHERE id=?').get('cht_1') as { visibility: string }).visibility
    ).toBe('private');
});

test("a local chat's work on a shared task is private activity: who and how far for others, where only for its owner", async () => {
    const f = await fixture();
    f.machines.setSpaceGrant(f.alice.principal, f.machine.machine.id, f.space.id, true);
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
    // Repeating is safe and keeps one record.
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
    // A local chat is not a backend chat: it is not listed, readable or shareable as one.
    expect((await f.call(f.alice.token, 'GET', `spaces/${f.space.id}/chats/cht_local1`)).status).toBe(404);
    expect((await f.call(f.alice.token, 'POST', `spaces/${f.space.id}/chats/cht_local1/share`)).status).toBe(404);
    // Nothing becomes a claim.
    expect((await f.call(f.alice.token, 'GET', `spaces/${f.space.id}/tasks/${task.key}`)).body.task.claim).toBeNull();
});

test('only a granted worker records a local chat, for a valid local ID, on an open task', async () => {
    const f = await fixture();
    const task = (await f.call(f.alice.token, 'POST', `spaces/${f.space.id}/tasks`, { title: 'Shared work' })).body;
    const path = `spaces/${f.space.id}/tasks/${task.key}/local-chats`;
    const worker = f.machine.credential.token;
    const record = (token: string, chat?: string, ref = path) =>
        f.call(token, 'POST', ref, { runStatus: 'running' }, chat ? { 'x-clowdy-chat': chat } : {});

    // Not granted to the Space yet.
    expect((await record(worker, 'cht_local1')).status).toBe(403);
    f.machines.setSpaceGrant(f.alice.principal, f.machine.machine.id, f.space.id, true);
    // Members' client credentials are not a machine's.
    expect((await record(f.alice.token, 'cht_local1')).status).toBe(403);
    expect((await record(f.eve.credential.token, 'cht_local1')).status).toBe(403);
    // The chat must be named and look like a local ID; a backend chat links through its own route.
    expect((await record(worker)).status).toBe(400);
    expect((await record(worker, 'local:cht_x')).status).toBe(400);
    f.chat('cht_9', 'team', f.aliceUser.id, 'Backend chat');
    expect((await record(worker, 'cht_9')).status).toBe(409);
    // Unknown status, missing task, another Space.
    expect(
        (await f.call(worker, 'POST', path, { runStatus: 'exploding' }, { 'x-clowdy-chat': 'cht_local1' })).status
    ).toBe(400);
    expect((await record(worker, 'cht_local1', `spaces/${f.space.id}/tasks/CLO-99/local-chats`)).status).toBe(404);
    expect((await record(worker, 'cht_local1', `spaces/${f.other.id}/tasks/${task.key}/local-chats`)).status).toBe(403);
    // A canceled task is refused.
    await f.call(f.alice.token, 'PATCH', `spaces/${f.space.id}/tasks/${task.key}`, { status: 'canceled' });
    expect((await record(worker, 'cht_local1')).status).toBe(400);
    expect(f.store.db.query('SELECT COUNT(*) AS n FROM task_local_chats').get()).toEqual({ n: 0 });
});

test('an archived Space takes no new local chat record', async () => {
    const f = await fixture();
    f.machines.setSpaceGrant(f.alice.principal, f.machine.machine.id, f.space.id, true);
    const task = (await f.call(f.alice.token, 'POST', `spaces/${f.space.id}/tasks`, { title: 'Shared work' })).body;
    f.store.updateSpace(f.alice.principal, f.team.id, f.space.id, { archived: true });
    const recorded = await f.call(
        f.machine.credential.token,
        'POST',
        `spaces/${f.space.id}/tasks/${task.key}/local-chats`,
        { runStatus: 'running' },
        { 'x-clowdy-chat': 'cht_local1' }
    );
    expect(recorded.status).toBe(409);
    expect(f.store.db.query('SELECT COUNT(*) AS n FROM task_local_chats').get()).toEqual({ n: 0 });
});

test('a local chat reports only its status, only from its own machine, and leaves with the grant', async () => {
    const f = await fixture();
    f.machines.setSpaceGrant(f.alice.principal, f.machine.machine.id, f.space.id, true);
    const task = (await f.call(f.alice.token, 'POST', `spaces/${f.space.id}/tasks`, { title: 'Shared work' })).body;
    await f.call(
        f.machine.credential.token,
        'POST',
        `spaces/${f.space.id}/tasks/${task.key}/local-chats`,
        {},
        { 'x-clowdy-chat': 'cht_local1' }
    );
    const chats = new BackendChats(f.store, new BackendMachines(f.store), new BackendTasks(f.store));
    const pairing = f.machines.createPairing(f.admin.principal, f.bob.user.id);
    const bobs = f.machines.pair({
        code: pairing.code,
        machineKey: 'bob-key',
        name: 'Bob',
        platform: 'linux',
        arch: 'x64',
    });
    const stored = () =>
        f.store.db.query('SELECT runStatus FROM task_local_chats WHERE localChatId=?').get('cht_local1') as {
            runStatus: string | null;
        };

    chats.ingest(f.machine.machine.id, 'local:cht_local1', { kind: 'status', runStatus: 'waiting_user' });
    expect(stored().runStatus).toBe('waiting_user');
    // Another machine cannot move it; transcript items and unknown statuses are dropped and nothing of them is kept.
    chats.ingest(bobs.machine.id, 'local:cht_local1', { kind: 'status', runStatus: 'failed' });
    chats.ingest(f.machine.machine.id, 'local:cht_local1', { kind: 'status', runStatus: 'exploding' });
    chats.ingest(f.machine.machine.id, 'local:cht_local1', {
        kind: 'item',
        item: { id: 'itm_1', runId: 'run_1', seq: 1, body: { kind: 'user', text: 'secret local words' } },
    } as never);
    expect(stored().runStatus).toBe('waiting_user');
    expect(JSON.stringify(f.store.db.query('SELECT * FROM chat_items').all())).not.toContain('secret local words');
    expect(f.store.db.query('SELECT COUNT(*) AS n FROM chats').get()).toEqual({ n: 0 });

    // Withdrawing the machine's grant hides the record from everyone, and the machine no longer moves it.
    f.machines.setSpaceGrant(f.alice.principal, f.machine.machine.id, f.space.id, false);
    chats.ingest(f.machine.machine.id, 'local:cht_local1', { kind: 'status', runStatus: 'succeeded' });
    expect(stored().runStatus).toBe('waiting_user');
    expect((await f.call(f.alice.token, 'GET', `spaces/${f.space.id}/tasks/${task.key}/chats`)).body).toEqual([]);
    // Deleting the task removes its records.
    f.machines.setSpaceGrant(f.alice.principal, f.machine.machine.id, f.space.id, true);
    expect((await f.call(f.alice.token, 'DELETE', `spaces/${f.space.id}/tasks/${task.key}`)).status).toBe(200);
    expect(f.store.db.query('SELECT COUNT(*) AS n FROM task_local_chats').get()).toEqual({ n: 0 });
});
