import { afterAll, afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { cleanTempDirs } from './helpers';

import type { BackendChat, BackendTaskChatActivity } from '@clowdy/protocol';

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
    const call = async <T = any>(token: string, method: string, path: string, body?: unknown) => {
        const response = await fetch(`${url}/v1/${path}`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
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
    return { store, admin, call, alice, aliceUser, bob, eve, team, space, other, machine, chat, item };
}

test('only its creator shares a private chat, its history then reads for the team, and it never goes back', async () => {
    const f = await fixture();
    f.chat('cht_1', 'private', f.aliceUser.id, 'Secret plan');
    f.item('cht_1', 'private words');
    const share = (token: string, chatId = 'cht_1') =>
        f.call<BackendChat>(token, 'POST', `spaces/${f.space.id}/chats/${chatId}/share`);

    // Before sharing, the private chat is missing for Bob and for an outsider.
    expect((await f.call(f.bob.credential.token, 'GET', `spaces/${f.space.id}/chats/cht_1/items`)).status).toBe(404);
    expect((await share(f.bob.credential.token)).status).toBe(404);
    expect((await share(f.eve.credential.token)).status).toBe(403);
    expect((await f.call(f.alice.token, 'GET', `spaces/${f.space.id}/chats/cht_1`)).body.chat.visibility).toBe(
        'private'
    );

    // The creator shares it: Bob now reads it, earlier history included.
    const shared = await share(f.alice.token);
    expect(shared.status).toBe(200);
    expect(shared.body).toMatchObject({ id: 'cht_1', visibility: 'team', creatorUserId: f.aliceUser.id });
    const items = await f.call(f.bob.credential.token, 'GET', `spaces/${f.space.id}/chats/cht_1/items`);
    expect(items.status).toBe(200);
    expect(items.body.items[0].item.body.text).toBe('private words');

    // Repeating is harmless, for anyone who reads the team chat; the outsider still gets nothing.
    expect((await share(f.alice.token)).body.visibility).toBe('team');
    expect((await share(f.bob.credential.token)).body.visibility).toBe('team');
    expect((await share(f.eve.credential.token)).status).toBe(403);

    // A chat of the Space is not reachable through another Space, and a missing chat stays missing.
    expect((await f.call(f.alice.token, 'POST', `spaces/${f.other.id}/chats/cht_1/share`)).status).toBe(404);
    expect((await share(f.alice.token, 'cht_missing')).status).toBe(404);
});

test("a member who is not the creator cannot share someone else's private chat, even one linked to a shared task", async () => {
    const f = await fixture();
    f.chat('cht_2', 'private', f.bob.user.id, "Bob's notes");
    const task = (await f.call(f.alice.token, 'POST', `spaces/${f.space.id}/tasks`, { title: 'Shared work' })).body;
    f.store.db.run('INSERT INTO chat_tasks VALUES (?,?)', ['cht_2', task.id]);
    expect((await f.call(f.alice.token, 'POST', `spaces/${f.space.id}/chats/cht_2/share`)).status).toBe(404);
    expect(
        (f.store.db.query('SELECT visibility FROM chats WHERE id=?').get('cht_2') as { visibility: string }).visibility
    ).toBe('private');
    // A worker credential is not a member's: it has no share.
    expect(
        (await f.call(f.machine.credential.token, 'POST', `spaces/${f.space.id}/chats/cht_2/share`)).status
    ).toBeGreaterThanOrEqual(400);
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
        expect.objectContaining({ readable: true, chatId: 'cht_2', title: 'Team chat', visibility: 'team' }),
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

    // Once Alice shares her chat, Bob sees it whole.
    await f.call(f.alice.token, 'POST', `spaces/${f.space.id}/chats/cht_1/share`);
    expect((await activity(f.bob.credential.token)).body[0]).toMatchObject({
        readable: true,
        chatId: 'cht_1',
        title: 'Alice private title',
        visibility: 'team',
    });
});

test('a member removed from the team loses the task activity and the share', async () => {
    const f = await fixture();
    const task = (await f.call(f.alice.token, 'POST', `spaces/${f.space.id}/tasks`, { title: 'Shared work' })).body;
    f.chat('cht_1', 'private', f.bob.user.id, 'Bob private');
    f.store.db.run('INSERT INTO chat_tasks VALUES (?,?)', ['cht_1', task.id]);
    f.store.setMembership(f.admin.principal, f.team.id, f.bob.user.id, null);
    expect((await f.call(f.bob.credential.token, 'GET', `spaces/${f.space.id}/tasks/${task.key}/chats`)).status).toBe(
        403
    );
    expect((await f.call(f.bob.credential.token, 'POST', `spaces/${f.space.id}/chats/cht_1/share`)).status).toBe(403);
    expect(
        (f.store.db.query('SELECT visibility FROM chats WHERE id=?').get('cht_1') as { visibility: string }).visibility
    ).toBe('private');
});
