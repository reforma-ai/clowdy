import { afterAll, afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { workerStoreFor } from '../src/backend/client';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { WorkerChats } from '../src/backend/worker/chats';
import { pairWithBackend } from '../src/backend/worker/pair';
import { runsOfChat } from '../src/db/chats';
import { listItems } from '../src/db/items';
import { cleanTempDirs, GateEngine, gateEngines, makeRepo, restartHarness, startHarness, tempDir } from './helpers';

import type {
    BackendChat,
    BackendChatCommand,
    BackendChatItem,
    BackendFolder,
    BackendMachineView,
    BackendTask,
    BackendTaskBoard,
} from '@clowdy/protocol';
import type { Harness } from './helpers';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
afterAll(cleanTempDirs);

const WORKER = { rescanMs: 50, backoffMs: 50, maxBackoffMs: 200 };

async function until<T>(check: () => Promise<T | undefined | false | null>, what: string, ms = 15_000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
        await Bun.sleep(25);
    }
}

/** The user items of a local chat on a worker: what the agent was really given, to count executions. */
function localUserTexts(harness: Harness, localChatId: string): string[] {
    return runsOfChat(harness.store.db, localChatId).flatMap(run =>
        listItems(harness.store.db, run.id, -1).flatMap(item => (item.body.kind === 'user' ? [item.body.text] : []))
    );
}

/**
 * One disposable backend; Alice's machine A (shared with the team, a gate engine the test releases) and Bob's personal
 * machine B (the scripted fake engine), each a real daemon with its own data and workspaces folders.
 */
async function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-chats-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    let store = new BackendStore(directory);
    const { admin, client: alice, user: aliceUser } = store.bootstrap()!;
    let server = startBackend(store);
    const port = server.port as number;
    const url = `http://127.0.0.1:${port}`;
    cleanup.push(() => {
        server.stop(true);
        store.close();
    });
    const api = async <T = any>(
        token: string,
        method: string,
        path: string,
        body?: unknown
    ): Promise<{ status: number; body: T }> => {
        const response = await fetch(`${url}/v1/${path}`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            body:
                body === undefined
                    ? undefined
                    : JSON.stringify(
                          method === 'POST' && /\/chats$/.test(path)
                              ? { gitIdentities: { [folder.id]: 'personal' }, ...(body as object) }
                              : body
                      ),
        });
        return { status: response.status, body: (await response.json()) as T };
    };
    const bob = store.createUser(admin.principal, 'Bob');
    const eve = store.createUser(admin.principal, 'Eve');
    const team = store.createTeam(admin.principal, 'Engineering');
    store.setMembership(admin.principal, team.id, aliceUser.id, 'admin');
    store.setMembership(admin.principal, team.id, bob.user.id, 'member');
    const space = store.createSpace(alice.principal, team.id, 'Clowdy');
    const origin = makeRepo(tempDir('clowdy-origin'), 'app');
    const folder = (
        await api<BackendFolder>(alice.token, 'POST', `spaces/${space.id}/folders`, {
            name: 'app',
            gitUrl: origin,
        })
    ).body;

    const gate = new GateEngine();
    let a = await startHarness({}, { engines: gateEngines(gate), backendWorker: WORKER });
    const b = await startHarness({}, { backendWorker: WORKER });
    cleanup.push(() => a.stop());
    cleanup.push(() => b.stop());
    const pair = async (harness: Harness, token: string) => {
        const code = (await api(token, 'POST', 'pairings', {})).body.code;
        return (await pairWithBackend(workerStoreFor(harness.config.dataDir), { url, code })).machine;
    };
    const machineA = await pair(a, alice.token);
    const machineB = await pair(b, bob.credential.token);
    expect((await api(alice.token, 'PATCH', `machines/${machineA.id}`, { teamId: team.id })).status).toBe(200);
    await api(alice.token, 'POST', `machines/${machineA.id}/spaces`, { spaceId: space.id, granted: true });
    await api(bob.credential.token, 'POST', `machines/${machineB.id}/spaces`, { spaceId: space.id, granted: true });
    const online = (token: string, id: string) =>
        until(async () => {
            const view = (await api<BackendMachineView>(token, 'GET', `machines/${id}`)).body;
            return view.online && view.capabilities?.ops.includes('chat.create') && view;
        }, `machine ${id} online`);
    await online(alice.token, machineA.id);
    await online(bob.credential.token, machineB.id);

    const chatOf = async (token: string, chatId: string) =>
        (
            await api<{ chat: BackendChat; commands: BackendChatCommand[] }>(
                token,
                'GET',
                `spaces/${space.id}/chats/${chatId}`
            )
        ).body;
    const itemsOf = async (token: string, chatId: string, after = 0) =>
        (
            await api<{ seq: number; items: BackendChatItem[] }>(
                token,
                'GET',
                `spaces/${space.id}/chats/${chatId}/items?after=${after}`
            )
        ).body;
    const localChat = (harness: Harness, chatId: string) =>
        workerStoreFor(harness.config.dataDir).chatLink(store.backendId, chatId)?.localChatId;

    return {
        url,
        api,
        alice,
        aliceUser,
        bob,
        eve,
        team,
        space,
        folder,
        gate,
        get a() {
            return a;
        },
        b,
        machineA,
        machineB,
        chatOf,
        itemsOf,
        localChat,
        online,
        get store() {
            return store;
        },
        /** Stops machine A's daemon, then starts it again on the same data with a fresh gate engine. */
        async restartA(between: () => Promise<void>) {
            await a.stop();
            await between();
            const fresh = new GateEngine();
            a = await restartHarness(a, { engines: gateEngines(fresh), backendWorker: WORKER });
            cleanup.push(() => a.stop());
            return fresh;
        },
        /** Stops the backend and starts it again on the same database and port. */
        async restartBackend(between: () => Promise<void>) {
            server.stop(true);
            store.close();
            await between();
            store = new BackendStore(directory);
            server = startBackend(store, port);
        },
    };
}

test('two members continue one team chat on its machine, in order, without duplicate turns, with durable history', async () => {
    const f = await fixture();
    const created = await f.api<{ chat: BackendChat; command: BackendChatCommand }>(
        f.alice.token,
        'POST',
        `spaces/${f.space.id}/chats`,
        { commandId: 'c1', machineId: f.machineA.id, workspace: { mode: 'worktree' }, text: 'first from alice' }
    );
    expect(created.status).toBe(200);
    const chatId = created.body.chat.id;
    expect(created.body.chat).toMatchObject({ state: 'pending', machineId: f.machineA.id, visibility: 'team' });
    // A retried creation returns the same chat and command.
    const retried = await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
        commandId: 'c1',
        machineId: f.machineA.id,
        workspace: { mode: 'worktree' },
        text: 'first from alice',
    });
    expect(retried.body.chat.id).toBe(chatId);
    // The same command ID for another chat is a conflict, not a silent answer.
    expect(
        (
            await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
                commandId: 'c1',
                machineId: f.machineB.id,
                text: 'first from alice',
            })
        ).status
    ).toBe(404);

    await until(async () => (await f.chatOf(f.alice.token, chatId)).chat.state === 'ready', 'chat ready');
    await until(async () => f.gate.isStarted('first from alice'), 'first turn');
    const local = f.localChat(f.a, chatId) as string;
    // The worker cloned the Space folder into its managed root and made the chat's worktree with the existing rules.
    expect(existsSync(WorkerChats.managedRootOf(f.a.config.workspacesDir))).toBe(true);
    expect(
        f.a.store.db.query('SELECT workspace_id FROM chats WHERE id=? AND workspace_id IS NOT NULL').get(local)
    ).toBeTruthy();

    // Bob, a teammate allowed on the shared machine, sends while the first turn runs; the same command twice is one message.
    const send = (token: string, commandId: string, text: string) =>
        f.api<BackendChatCommand>(token, 'POST', `spaces/${f.space.id}/chats/${chatId}/messages`, { commandId, text });
    const first = await send(f.bob.credential.token, 'b1', 'second from bob');
    const again = await send(f.bob.credential.token, 'b1', 'second from bob');
    expect(first.status).toBe(200);
    expect(again.body).toMatchObject({ id: 'b1', actorUserId: f.bob.user.id });
    expect((await send(f.bob.credential.token, 'b1', 'something else')).status).toBe(409);
    await send(f.alice.token, 'a2', 'third from alice');
    f.gate.release('first from alice');
    await until(async () => f.gate.isStarted('second from bob'), 'second turn');
    f.gate.release('second from bob');
    await until(async () => f.gate.isStarted('third from alice'), 'third turn');
    f.gate.release('third from alice');

    await until(
        async () => (await f.chatOf(f.alice.token, chatId)).commands.every(command => command.state === 'completed'),
        'commands completed'
    );
    expect(localUserTexts(f.a, local)).toEqual(['first from alice', 'second from bob', 'third from alice']);
    const history = await until(async () => {
        const read = await f.itemsOf(f.bob.credential.token, chatId);
        const users = read.items.filter(row => row.item?.body.kind === 'user');
        return users.length === 3 && read.items.some(row => row.item?.body.kind === 'assistant') && read;
    }, 'transcript on the backend');
    const users = history.items.filter(row => row.item?.body.kind === 'user');
    expect(users.map(row => [(row.item?.body as { text: string }).text, row.actorUserId])).toEqual([
        ['first from alice', f.aliceUser.id],
        ['second from bob', f.bob.user.id],
        ['third from alice', f.aliceUser.id],
    ]);
    // A cursor read returns only later changes.
    expect((await f.itemsOf(f.bob.credential.token, chatId, history.seq)).items).toEqual([]);

    // The machine goes offline: history stays readable, a new send waits as pending.
    const fresh = await f.restartA(async () => {
        await until(
            async () =>
                !(await f.api<BackendMachineView>(f.alice.token, 'GET', `machines/${f.machineA.id}`)).body.online,
            'machine offline'
        );
        const view = (await f.api<BackendMachineView>(f.alice.token, 'GET', `machines/${f.machineA.id}`)).body;
        expect(view.online).toBe(false);
        expect((await f.itemsOf(f.bob.credential.token, chatId)).items.length).toBe(history.items.length);
        const pending = await send(f.bob.credential.token, 'b2', 'while offline');
        expect(pending.body.state).toBe('pending');
    });
    await until(async () => fresh.isStarted('while offline'), 'offline message delivered after restart');
    fresh.release('while offline');
    await until(
        async () =>
            (await f.chatOf(f.alice.token, chatId)).commands.find(command => command.id === 'b2')?.state ===
            'completed',
        'offline command completed'
    );
    expect(localUserTexts(f.a, local).filter(text => text === 'while offline')).toHaveLength(1);

    // The backend restarts while a turn runs: what the machine reports meanwhile waits in its outbox and arrives after.
    await send(f.alice.token, 'a3', 'during backend outage');
    await until(async () => fresh.isStarted('during backend outage'), 'turn before outage');
    await f.restartBackend(async () => {
        fresh.release('during backend outage');
        await until(async () => getRunStatus(f.a, local) === 'succeeded', 'turn done while the backend is down');
        // The finished turn's items and status wait in the machine's durable outbox.
        await until(
            async () => workerStoreFor(f.a.config.dataDir).transcriptOutbox(f.store.backendId).length > 0,
            'outbox holds the transcript'
        );
    });
    await until(async () => {
        const read = await f.chatOf(f.alice.token, chatId);
        return (
            read.chat.runStatus === 'succeeded' &&
            workerStoreFor(f.a.config.dataDir).transcriptOutbox(f.store.backendId).length === 0
        );
    }, 'outbox delivered after the backend restart');
    const after = await f.itemsOf(f.alice.token, chatId);
    expect(
        after.items.filter(row => row.item?.body.kind === 'user' && row.item.body.text === 'during backend outage')
    ).toHaveLength(1);
    expect(localUserTexts(f.a, local).filter(text => text === 'during backend outage')).toHaveLength(1);

    // Cancel stops the running turn on the machine.
    await send(f.bob.credential.token, 'b3', 'to be stopped');
    await until(async () => fresh.isStarted('to be stopped'), 'turn to stop');
    const cancel = await f.api<BackendChatCommand>(
        f.bob.credential.token,
        'POST',
        `spaces/${f.space.id}/chats/${chatId}/cancel`,
        {
            commandId: 'stop1',
        }
    );
    expect(cancel.status).toBe(200);
    await until(async () => fresh.aborted.some(prompt => prompt.includes('to be stopped')), 'turn aborted');
}, 90_000);

function getRunStatus(harness: Harness, localChatId: string): string | undefined {
    const chat = harness.store.db.query('SELECT orchestrator_run_id AS id FROM chats WHERE id=?').get(localChatId) as {
        id: string | null;
    } | null;
    if (!chat?.id) return undefined;
    return (harness.store.db.query('SELECT status FROM runs WHERE id=?').get(chat.id) as { status: string } | null)
        ?.status;
}

test('private chats stay private, history does not grant execution, and chat operations need the chat routes', async () => {
    const f = await fixture();
    const created = await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
        commandId: 'p1',
        machineId: f.machineA.id,
        visibility: 'private',
        text: 'secret plan',
    });
    const privateId = created.body.chat.id as string;
    expect((await f.api(f.bob.credential.token, 'GET', `spaces/${f.space.id}/chats/${privateId}`)).status).toBe(404);
    expect((await f.api(f.bob.credential.token, 'GET', `spaces/${f.space.id}/chats/${privateId}/items`)).status).toBe(
        404
    );
    expect(
        (
            await f.api(f.bob.credential.token, 'POST', `spaces/${f.space.id}/chats/${privateId}/messages`, {
                commandId: 'x',
                text: 'let me in',
            })
        ).status
    ).toBe(404);
    expect(
        (await f.api<BackendChat[]>(f.bob.credential.token, 'GET', `spaces/${f.space.id}/chats`)).body.map(
            chat => chat.id
        )
    ).not.toContain(privateId);
    // Outside the Space's team nothing is visible.
    expect((await f.api(f.eve.credential.token, 'GET', `spaces/${f.space.id}/chats`)).status).toBe(403);
    // Bob's personal machine is not Alice's to use.
    expect(
        (
            await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
                commandId: 'p2',
                machineId: f.machineB.id,
                text: 'on bob machine',
            })
        ).status
    ).toBe(404);
    // Chat operations cannot be forged through the generic request route.
    expect(
        (
            await f.api(f.bob.credential.token, 'POST', `machines/${f.machineA.id}/requests`, {
                requestId: 'forged',
                op: 'chat.send',
                spaceId: f.space.id,
                chatId: privateId,
                payload: { text: 'forged' },
            })
        ).status
    ).toBe(403);

    // A team chat Bob can read stays readable once the machine is restricted to Alice, but he can no longer act on it.
    const team = (
        await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
            commandId: 't1',
            machineId: f.machineA.id,
            text: 'team work',
        })
    ).body.chat.id as string;
    await until(async () => f.gate.isStarted('team work'), 'team turn');
    f.gate.release('team work');
    f.gate.release('secret plan');
    await f.api(f.alice.token, 'PATCH', `machines/${f.machineA.id}`, { allowedUserIds: [f.aliceUser.id] });
    expect((await f.api(f.bob.credential.token, 'GET', `spaces/${f.space.id}/chats/${team}/items`)).status).toBe(200);
    expect(
        (
            await f.api(f.bob.credential.token, 'POST', `spaces/${f.space.id}/chats/${team}/messages`, {
                commandId: 'y',
                text: 'not allowed',
            })
        ).status
    ).toBe(404);

    // Bob's own machine prepares its own clone in its own state, independent of machine A.
    const bobs = (
        await f.api(f.bob.credential.token, 'POST', `spaces/${f.space.id}/chats`, {
            commandId: 'b1',
            machineId: f.machineB.id,
            text: 'on my machine',
        })
    ).body.chat.id as string;
    await until(async () => (await f.chatOf(f.bob.credential.token, bobs)).chat.state === 'ready', 'bob chat ready');
    expect(f.localChat(f.b, bobs)).toBeTruthy();
    expect(f.localChat(f.a, bobs)).toBeUndefined();
    expect(existsSync(WorkerChats.managedRootOf(f.b.config.workspacesDir))).toBe(true);
}, 90_000);

test('starting a task binds its claim to the exact chat and machine, and refuses closed or held tasks', async () => {
    const f = await fixture();
    const task = (
        await f.api<BackendTask>(f.alice.token, 'POST', `spaces/${f.space.id}/tasks`, {
            title: 'Ship it',
            description: 'All of it',
        })
    ).body;
    const start = (commandId: string, taskId: string) =>
        f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, { commandId, machineId: f.machineA.id, taskId });
    const started = await start('s1', task.key);
    expect(started.status).toBe(200);
    const chatId = started.body.chat.id as string;
    expect(started.body.chat.taskIds).toEqual([task.id]);
    const board = async () =>
        (await f.api<BackendTaskBoard>(f.alice.token, 'GET', `spaces/${f.space.id}/tasks`)).body.tasks.find(
            item => item.id === task.id
        );
    expect((await board())?.claim).toMatchObject({ state: 'pending', chatId, machineId: f.machineA.id });
    await until(async () => (await board())?.claim?.state === 'accepted', 'claim accepted');
    expect((await start('s1', task.key)).body.chat.id).toBe(chatId);
    // The agent of that chat claiming the task again gets the chat's own claim back, not a conflict.
    const token = workerStoreFor(f.a.config.dataDir).membership(f.store.backendId)?.token as string;
    const again = await fetch(`${f.url}/v1/spaces/${f.space.id}/tasks/${task.key}/claims`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${token}`,
            'x-clowdy-backend-protocol': '1',
            'x-clowdy-chat': chatId,
            'x-clowdy-run': 'run_1',
        },
    });
    expect(again.status).toBe(200);
    await until(async () => f.gate.isStarted(`Work on task ${task.key}: Ship it`), 'task turn');
    f.gate.release(task.key);
    // The task is held by that execution: a second start is refused.
    expect((await start('s2', task.key)).status).toBe(409);
    const closed = (
        await f.api<BackendTask>(f.alice.token, 'POST', `spaces/${f.space.id}/tasks`, {
            title: 'Old',
            status: 'done',
        })
    ).body;
    expect((await start('s3', closed.key)).status).toBe(409);

    // Link: a task joins a chat without a claim.
    const other = (await f.api<BackendTask>(f.alice.token, 'POST', `spaces/${f.space.id}/tasks`, { title: 'Related' }))
        .body;
    const linked = await f.api<BackendChat>(f.alice.token, 'POST', `spaces/${f.space.id}/chats/${chatId}/tasks`, {
        taskId: other.key,
    });
    expect(linked.body.taskIds.sort()).toEqual([task.id, other.id].sort());
    expect((await board())?.claim?.chatId).toBe(chatId);

    // A Space folder that is not Git and not mapped on the machine fails the chat and its claim, with the reason.
    await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/folders`, { name: 'notes' });
    const pending = (
        await f.api<BackendTask>(f.alice.token, 'POST', `spaces/${f.space.id}/tasks`, { title: 'Blocked' })
    ).body;
    const failing = await start('s4', pending.key);
    const failed = await until(async () => {
        const read = await f.chatOf(f.alice.token, failing.body.chat.id);
        return read.chat.state === 'failed' && read;
    }, 'chat failed');
    expect(failed.chat.error).toContain('mapping');
    const claim = (await f.api<BackendTaskBoard>(f.alice.token, 'GET', `spaces/${f.space.id}/tasks`)).body.tasks.find(
        item => item.id === pending.id
    );
    expect(claim?.claim).toBeNull();
    expect(
        f.store.db
            .query('SELECT state FROM task_claims WHERE taskId=? AND chatId=?')
            .get(pending.id, failing.body.chat.id)
    ).toEqual({ state: 'failed' });
}, 90_000);
