import { afterAll, afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendChats } from '../src/backend/chats';
import { workerStoreFor } from '../src/backend/client';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { BackendTasks } from '../src/backend/tasks';
import { WorkerChats } from '../src/backend/worker/chats';
import { pairWithBackend } from '../src/backend/worker/pair';
import { runsOfChat } from '../src/db/chats';
import { listItems } from '../src/db/items';
import { resolvePlace } from '../src/domain/places';
import { requireProject } from '../src/domain/projects';
import { exclusive, pathKey } from '../src/domain/workspaces';
import { writeLine } from '../src/git/commit';
import { interactiveClient } from './backend-interactive-helper';
import {
    cleanTempDirs,
    GateEngine,
    gateEngines,
    latch,
    makeRepo,
    restartHarness,
    ScriptEngine,
    startHarness,
    tempDir,
} from './helpers';

import type {
    BackendChat,
    BackendChatCommand,
    BackendChatItem,
    BackendFolder,
    BackendMachineView,
    BackendTask,
    BackendTaskBoard,
} from '@clowdy/protocol';
import type { AgentEngine } from '../src/engine/types';
import type { Harness, Script } from './helpers';

const engineMap = (engine: AgentEngine) => new Map([['fake', engine]]) as ReturnType<typeof gateEngines>;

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
async function fixture(engineA: AgentEngine = new GateEngine(), interactive = false) {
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
    const sockets = new Map<string, Awaited<ReturnType<typeof interactiveClient>>>();
    cleanup.push(() => {
        for (const client of sockets.values()) client.socket.close();
    });
    const api = async <T = any>(
        token: string,
        method: string,
        path: string,
        body?: unknown
    ): Promise<{ status: number; body: T }> => {
        if (interactive && store.authenticate(token).kind === 'client') {
            let socket = sockets.get(token);
            if (!socket || socket.socket.readyState !== WebSocket.OPEN) {
                socket = await interactiveClient(url, token);
                sockets.set(token, socket);
            }
            const frame = await socket.request(
                method,
                `/v1/${path}`,
                body === undefined
                    ? undefined
                    : method === 'POST' && /\/chats$/.test(path)
                      ? { gitIdentities: { [folder.id]: 'personal' }, ...(body as object) }
                      : body
            );
            return { status: frame.status, body: frame.body as T };
        }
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
            gitUrl: 'https://example.test/app.git',
        })
    ).body;

    const gate = engineA as GateEngine;
    let a = await startHarness({}, { engines: engineMap(engineA), backendWorker: WORKER });
    const b = await startHarness({}, { backendWorker: WORKER });
    cleanup.push(() => a.stop());
    cleanup.push(() => b.stop());
    const pair = async (harness: Harness, token: string) => {
        const code = (await api(token, 'POST', 'pairings', {})).body.code;
        return (await pairWithBackend(workerStoreFor(harness.config.dataDir), { url, code })).machine;
    };
    const machineA = await pair(a, alice.token);
    const machineB = await pair(b, bob.credential.token);
    workerStoreFor(a.config.dataDir).mapFolder(store.backendId, space.id, folder.id, origin);
    workerStoreFor(b.config.dataDir).mapFolder(
        store.backendId,
        space.id,
        folder.id,
        makeRepo(tempDir('bob-origin'), 'app')
    );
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
        async restartA<E extends AgentEngine = GateEngine>(between: () => Promise<void>, engine?: E) {
            await a.stop();
            await between();
            const fresh = (engine ?? new GateEngine()) as E;
            a = await restartHarness(a, { engines: engineMap(fresh), backendWorker: WORKER });
            cleanup.push(() => a.stop());
            return fresh;
        },
        /** Stops the backend and starts it again on the same database and port. */
        async restartBackend(between: () => Promise<void>) {
            for (const client of sockets.values()) client.socket.close();
            sockets.clear();
            server.stop(true);
            store.close();
            await between();
            store = new BackendStore(directory);
            server = startBackend(store, port);
        },
    };
}

test('two members continue one team chat on its machine, in order, without duplicate turns, with durable history', async () => {
    const f = await fixture(new GateEngine(), true);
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

/** An agent that can fork and edit: every turn says `answer <n>` with a rewind point; a prompt with `hold` waits for the test and takes steers. */
function forkingEngine(hold: ReturnType<typeof latch>) {
    const script: Script = async function* (turn) {
        yield { type: 'session', sessionId: turn.options.resumeSessionId ?? `s${turn.number}` };
        if (turn.options.prompt.includes('hold')) await turn.hold(hold);
        yield { type: 'text', delta: `answer ${turn.number}`, done: false };
        yield { type: 'text', delta: '', done: true, messageId: `m${turn.number}` };
        yield { type: 'done', result: `answer ${turn.number}` };
    };
    const engine = new ScriptEngine(script);
    engine.canFork = true;
    engine.steerAnswer = () => true;
    return engine;
}

test('steer, small attachments, edits, forks and withdrawals use the daemon commands; an undelivered command never lets a later one skip it', async () => {
    const hold = latch();
    const engine = forkingEngine(hold);
    const f = await fixture(engine);
    const created = await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
        commandId: 'c1',
        machineId: f.machineA.id,
        text: 'please hold',
    });
    const chatId = created.body.chat.id as string;
    const path = (rest: string) => `spaces/${f.space.id}/chats/${chatId}/${rest}`;
    await until(async () => engine.turns.length === 1, 'first turn');

    // A steer reaches the running turn.
    const steer = await f.api(f.alice.token, 'POST', path('messages'), {
        commandId: 's1',
        text: 'steer this way',
        mode: 'steer',
    });
    expect(steer.status).toBe(200);
    await until(async () => engine.steered.some(text => text.includes('steer this way')), 'steered');
    hold.release();

    // Small files travel inline and become the daemon's own attachments; larger ones are refused as unsupported.
    const attached = await f.api(f.alice.token, 'POST', path('messages'), {
        commandId: 'f1',
        text: 'see file',
        attachments: [{ name: 'note.txt', mediaType: 'text/plain', data: Buffer.from('hello').toString('base64') }],
    });
    expect(attached.status).toBe(200);
    const big = await f.api(f.alice.token, 'POST', path('messages'), {
        commandId: 'f2',
        text: 'too big',
        attachments: [{ name: 'big.bin', data: Buffer.alloc(50 * 1024).toString('base64') }],
    });
    expect(big.status).toBe(400);
    expect(big.body.message).toContain('unsupported');
    const empty = await f.api(f.alice.token, 'POST', path('messages'), {
        commandId: 'f3',
        text: 'nothing inside',
        attachments: [{ name: 'empty.txt', data: '' }],
    });
    expect(empty.status).toBe(400);
    const withFile = await until(async () => {
        const rows = (await f.itemsOf(f.alice.token, chatId)).items;
        return rows.find(row => row.item?.body.kind === 'user' && row.item.body.text === 'see file');
    }, 'message with a file');
    expect((withFile.item?.body as { attachments?: { name: string }[] }).attachments?.[0]?.name).toBe('note.txt');
    await until(async () => engine.turns.length >= 2, 'file turn');

    // Only its sender edits a message; the edit rewrites the history from there with tombstones.
    const first = await until(async () => {
        const rows = (await f.itemsOf(f.alice.token, chatId)).items;
        return rows.find(row => row.item?.body.kind === 'user' && row.item.body.text === 'please hold');
    }, 'first message');
    expect(first.actorUserId).toBe(f.aliceUser.id);
    const forbidden = await f.api(f.bob.credential.token, 'POST', path('edits'), {
        commandId: 'e0',
        itemId: first.itemId,
        text: 'hijack',
    });
    expect(forbidden.status).toBe(403);
    await until(
        async () => (await f.chatOf(f.alice.token, chatId)).chat.runStatus === 'succeeded',
        'chat at rest before the edit'
    );
    const edit = await f.api(f.alice.token, 'POST', path('edits'), {
        commandId: 'e1',
        itemId: first.itemId,
        text: 'rewritten start',
    });
    expect(edit.status).toBe(200);
    const rewritten = await until(async () => {
        const rows = (await f.itemsOf(f.alice.token, chatId)).items;
        const fresh = rows.find(row => row.item?.body.kind === 'user' && row.item.body.text === 'rewritten start');
        return fresh && rows.find(row => row.itemId === first.itemId)?.item === null && { rows, fresh };
    }, 'edit applied');
    expect(rewritten.fresh.actorUserId).toBe(f.aliceUser.id);
    expect(rewritten.rows.some(row => row.item?.body.kind === 'user' && row.item.body.text === 'see file')).toBe(false);
    const retryEdit = (text: string) =>
        f.api(f.alice.token, 'POST', path('edits'), { commandId: 'e1', itemId: first.itemId, text });
    expect((await retryEdit('rewritten start')).status).toBe(200);
    expect((await retryEdit('another rewrite')).status).toBe(409);

    // Bob forks at the newest answer: a chat of his on the same machine.
    const answer = await until(async () => {
        const rows = (await f.itemsOf(f.bob.credential.token, chatId)).items;
        return rows.find(row => row.item?.body.kind === 'assistant' && row.item.canFork);
    }, 'answer to fork at');
    const forked = await f.api(f.bob.credential.token, 'POST', path('forks'), {
        commandId: 'k1',
        itemId: answer.itemId,
        visibility: 'private',
    });
    expect(forked.status).toBe(200);
    const forkId = forked.body.chat.id as string;
    expect(forked.body.chat).toMatchObject({ creatorUserId: f.bob.user.id, machineId: f.machineA.id });
    await until(async () => (await f.chatOf(f.bob.credential.token, forkId)).chat.state === 'ready', 'fork ready');
    await until(async () => (await f.itemsOf(f.bob.credential.token, forkId)).items.length > 0, 'fork history');
    expect((await f.api(f.alice.token, 'GET', `spaces/${f.space.id}/chats/${forkId}`)).status).toBe(404);

    // While the machine is away: a withdrawn command holds nothing back, but one that cannot be delivered fails the later ones.
    const send = (token: string, commandId: string, text: string) =>
        f.api(token, 'POST', path('messages'), { commandId, text });
    const local = f.localChat(f.a, chatId) as string;
    const next = forkingEngine(latch());
    await f.restartA(async () => {
        await until(
            async () =>
                !(await f.api<BackendMachineView>(f.alice.token, 'GET', `machines/${f.machineA.id}`)).body.online,
            'machine offline'
        );
        await send(f.alice.token, 'w1', 'withdrawn one');
        const withdrawn = await f.api(f.alice.token, 'POST', path('commands/w1/withdraw'));
        expect(withdrawn.body).toMatchObject({ state: 'failed', error: 'Withdrawn by its sender' });
        expect((await f.api(f.bob.credential.token, 'POST', path('commands/w1/withdraw'))).status).toBe(404);
        await send(f.alice.token, 'w2', 'kept one');
        await send(f.bob.credential.token, 'b1', 'from bob');
        await send(f.alice.token, 'a1', 'after bob');
        // Bob loses the machine before his message could go.
        await f.api(f.alice.token, 'PATCH', `machines/${f.machineA.id}`, { allowedUserIds: [f.aliceUser.id] });
    }, next);
    const states = await until(async () => {
        const { commands } = await f.chatOf(f.alice.token, chatId);
        const byId = Object.fromEntries(commands.map(command => [command.id, command]));
        return byId.w2?.state === 'completed' && byId.a1?.state === 'failed' && byId;
    }, 'commands settled after the restart');
    expect(states.b1).toMatchObject({ state: 'failed', error: 'Access to the machine was revoked' });
    expect(states.a1).toMatchObject({ state: 'failed', error: 'An earlier message of this chat was not delivered' });
    expect(states.w1).toMatchObject({ state: 'failed', error: 'Withdrawn by its sender' });
    const texts = localUserTexts(f.a, local);
    expect(texts.filter(text => text === 'kept one')).toHaveLength(1);
    expect(texts.some(text => ['withdrawn one', 'from bob', 'after bob'].includes(text))).toBe(false);
    // A message written after the failure goes out normally.
    await send(f.alice.token, 'a2', 'written later');
    await until(async () => localUserTexts(f.a, local).includes('written later'), 'later message delivered');
}, 90_000);

test('a linked Space project follows the Space archive retention, other projects the local choice', async () => {
    const f = await fixture();
    // The Space keeps archived chats 3 days; the machine's own choice stays the default 30.
    const current = (await f.api(f.alice.token, 'GET', `spaces/${f.space.id}/settings`)).body;
    expect(
        (
            await f.api(f.alice.token, 'PUT', `spaces/${f.space.id}/settings`, {
                values: { ...current.values, archiveRetention: 3 },
                revision: current.revision,
            })
        ).status
    ).toBe(200);
    const created = await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
        commandId: 'r1',
        machineId: f.machineA.id,
        text: 'old work',
    });
    const chatId = created.body.chat.id as string;
    await until(async () => f.gate.isStarted('old work'), 'turn');
    f.gate.release('old work');
    await until(async () => (await f.chatOf(f.alice.token, chatId)).chat.runStatus === 'succeeded', 'turn done');
    const routed = f.localChat(f.a, chatId) as string;
    const project = f.a.openRepo('local');
    const { chat: own } = f.a.ok('chat.create', { projectId: project.id });
    const fiveDaysAgo = Date.now() - 5 * 24 * 3600_000;
    for (const id of [routed, own.id]) {
        f.a.ok('chat.setArchived', { chatId: id, archived: true });
        f.a.store.db.run('UPDATE chats SET archived_at=? WHERE id=?', [fiveDaysAgo, id]);
    }
    const exists = (id: string) => !!f.a.store.db.query('SELECT 1 FROM chats WHERE id=?').get(id);
    await until(async () => {
        await f.a.daemon.services.archiveRetention.sweep();
        return !exists(routed);
    }, 'routed chat swept under the Space policy');
    expect(exists(own.id)).toBe(true);
    // The backend history stays: the machine's local copy is what retention removes.
    expect((await f.itemsOf(f.alice.token, chatId)).items.length).toBeGreaterThan(0);
}, 90_000);

/** An agent that asks a question when told `ask me`, and asks to run a command when told `run <cmd>`, reporting what it got. */
function askingEngine() {
    const decisions: (string | undefined)[] = [];
    const answers: unknown[] = [];
    const script: Script = async function* (turn) {
        yield { type: 'session', sessionId: turn.options.resumeSessionId ?? `s${turn.number}` };
        if (turn.options.prompt.includes('ask me')) {
            answers.push(
                yield* turn.call('ask_user', { title: 'Which colour?', options: [{ id: 'blue', label: 'Blue' }] })
            );
        }
        const command = /run (\w+)/.exec(turn.options.prompt)?.[1];
        if (command) {
            decisions.push(
                await turn.options.approve?.(
                    {
                        title: `Run ${command}`,
                        subject: { kind: 'command', command },
                        decisions: ['allow_once', 'allow_always', 'reject'],
                        key: `command:${command}`,
                    },
                    turn.signal
                )
            );
        }
        yield { type: 'text', delta: `answer ${turn.number}`, done: false };
        yield { type: 'text', delta: '', done: true };
        yield { type: 'done', result: `answer ${turn.number}` };
    };
    return { engine: new ScriptEngine(script), decisions, answers };
}

test('collaborators answer questions and decide approvals of a routed run; nothing is approved by default', async () => {
    const asking = askingEngine();
    const f = await fixture(asking.engine);
    const created = await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
        commandId: 'c1',
        machineId: f.machineA.id,
        text: 'ask me',
    });
    const chatId = created.body.chat.id as string;
    const path = (rest: string) => `spaces/${f.space.id}/chats/${chatId}/${rest}`;
    const find = (kind: 'question' | 'approval', open: (row: BackendChatItem) => boolean = () => true) =>
        until(async () => {
            const rows = (await f.itemsOf(f.bob.credential.token, chatId)).items;
            return rows.find(row => row.item?.body.kind === kind && open(row));
        }, `${kind} in the transcript`);
    const respond = (token: string, commandId: string, fields: Record<string, unknown>) =>
        f.api<BackendChatCommand>(token, 'POST', path('responses'), { commandId, ...fields });

    // Bob, a teammate on the shared machine, answers the agent's question.
    const question = await find('question');
    expect(
        (await respond(f.bob.credential.token, 'q0', { itemId: question.itemId, decision: 'allow_once' })).status
    ).toBe(400);
    const answered = await respond(f.bob.credential.token, 'q1', { itemId: question.itemId, answer: 'Blue' });
    expect(answered.body).toMatchObject({ kind: 'respond', actorUserId: f.bob.user.id });
    await until(async () => asking.answers.length === 1, 'agent got the answer');
    expect(JSON.stringify(asking.answers[0])).toContain('Blue');
    await until(
        async () => (await f.chatOf(f.alice.token, chatId)).commands.find(c => c.id === 'q1')?.state === 'completed',
        'answer completed'
    );

    // The agent asks to run a command: it waits, nobody's silence approves it.
    await f.api(f.alice.token, 'POST', path('messages'), { commandId: 'm1', text: 'run ls' });
    const approval = await find('approval', row => (row.item?.body as { state?: string }).state === 'open');
    await Bun.sleep(300);
    expect(asking.decisions).toEqual([]);
    // Allowing for the rest of the run is the machine owner's; an outsider of the Space sees nothing.
    const always = await respond(f.bob.credential.token, 'a0', { itemId: approval.itemId, decision: 'allow_always' });
    expect(always.status).toBe(403);
    expect((await respond(f.eve.credential.token, 'a0', { itemId: approval.itemId, decision: 'reject' })).status).toBe(
        403
    );
    expect((await respond(f.bob.credential.token, 'a1', { itemId: approval.itemId, decision: 'reject' })).status).toBe(
        200
    );
    await until(async () => asking.decisions.length === 1, 'decision reached the agent');
    expect(asking.decisions).toEqual(['reject']);
    await until(
        async () => (await find('approval', row => row.itemId === approval.itemId)).item?.body,
        'decided approval in the transcript'
    );
    const decided = await until(async () => {
        const row = await find('approval', item => item.itemId === approval.itemId);
        return (row.item?.body as { state?: string }).state === 'decided' && row;
    }, 'approval decided on the backend');
    expect((decided.item?.body as { decision?: string }).decision).toBe('reject');
    // Deciding again is refused by the machine: the command fails with the reason.
    await respond(f.bob.credential.token, 'a2', { itemId: approval.itemId, decision: 'allow_once' });
    await until(
        async () => (await f.chatOf(f.alice.token, chatId)).commands.find(c => c.id === 'a2')?.state === 'failed',
        'second decision refused'
    );

    // The owner may allow for the rest of the run; a teammate restricted off the machine can no longer respond.
    await f.api(f.alice.token, 'POST', path('messages'), { commandId: 'm2', text: 'run pwd' });
    const second = await find('approval', row => (row.item?.body as { state?: string }).state === 'open');
    // A command ID answers one item: reusing it for another item is a conflict, not a silent echo of the first.
    expect((await respond(f.bob.credential.token, 'a1', { itemId: second.itemId, decision: 'reject' })).status).toBe(
        409
    );
    await f.api(f.alice.token, 'PATCH', `machines/${f.machineA.id}`, { allowedUserIds: [f.aliceUser.id] });
    expect(
        (await respond(f.bob.credential.token, 'b9', { itemId: second.itemId, decision: 'allow_once' })).status
    ).toBe(404);
    expect((await respond(f.alice.token, 'o1', { itemId: second.itemId, decision: 'allow_always' })).status).toBe(200);
    await until(async () => asking.decisions.length === 2, 'owner decision reached the agent');
    expect(asking.decisions[1]).toBe('allow_always');
}, 90_000);

test('shared history is safe: retries must match, an edit never drops a teammate, forks keep senders and privacy', async () => {
    const engine = forkingEngine(latch());
    const f = await fixture(engine);
    const created = await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
        commandId: 'c1',
        machineId: f.machineA.id,
        text: 'hello from alice',
    });
    const chatId = created.body.chat.id as string;
    const path = (rest: string) => `spaces/${f.space.id}/chats/${chatId}/${rest}`;
    const userRow = (text: string, id = chatId, token = f.alice.token) =>
        until(async () => {
            const rows = (await f.itemsOf(token, id)).items;
            return rows.find(row => row.item?.body.kind === 'user' && row.item.body.text === text);
        }, `message ${text}`);
    const first = await userRow('hello from alice');
    await until(async () => (await f.chatOf(f.alice.token, chatId)).chat.runStatus === 'succeeded', 'first turn done');

    // A retry under the same command ID must be the same message: mode and files included.
    const file = (data: string) => [{ name: 'a.txt', data: Buffer.from(data).toString('base64') }];
    const sent = await f.api(f.bob.credential.token, 'POST', path('messages'), {
        commandId: 'r1',
        text: 'from bob',
        attachments: file('one'),
    });
    expect(sent.status).toBe(200);
    const retry = (fields: Record<string, unknown>) =>
        f.api(f.bob.credential.token, 'POST', path('messages'), { commandId: 'r1', text: 'from bob', ...fields });
    expect((await retry({ attachments: file('one') })).status).toBe(200);
    const otherFile = await retry({ attachments: file('two') });
    expect(otherFile.status).toBe(409);
    expect(JSON.stringify(otherFile.body)).not.toContain(Buffer.from('two').toString('base64'));
    expect((await retry({ attachments: file('one'), mode: 'steer' })).status).toBe(409);
    expect((await retry({})).status).toBe(409);
    await userRow('from bob');
    await until(
        async () =>
            (await f.chatOf(f.alice.token, chatId)).chat.runStatus === 'succeeded' &&
            (await f.chatOf(f.alice.token, chatId)).commands.every(command => command.state === 'completed'),
        'bob turn done'
    );

    // Alice may not rewrite from her first message: it would remove Bob's later one.
    const edit = await f.api(f.alice.token, 'POST', path('edits'), {
        commandId: 'e1',
        itemId: first.itemId,
        text: 'rewritten',
    });
    expect(edit.status).toBe(409);
    expect(edit.body.message).toContain('fork');

    // A fork keeps who said what.
    const answer = await until(async () => {
        const rows = (await f.itemsOf(f.alice.token, chatId)).items.filter(
            row => row.item?.body.kind === 'assistant' && row.item.canFork
        );
        return rows.length >= 2 && rows.at(-1);
    }, 'latest answer');
    const forked = await f.api(f.alice.token, 'POST', path('forks'), { commandId: 'k1', itemId: answer?.itemId });
    expect(forked.status).toBe(200);
    const forkId = forked.body.chat.id as string;
    await until(async () => (await f.chatOf(f.alice.token, forkId)).chat.state === 'ready', 'fork ready');
    expect((await userRow('hello from alice', forkId)).actorUserId).toBe(f.aliceUser.id);
    expect((await userRow('from bob', forkId)).actorUserId).toBe(f.bob.user.id);

    // A fork retry that asks for another visibility is another chat, not the first one.
    expect(
        (
            await f.api(f.alice.token, 'POST', path('forks'), {
                commandId: 'k1',
                itemId: answer?.itemId,
                visibility: 'private',
            })
        ).status
    ).toBe(409);
    expect(
        (await f.api(f.alice.token, 'POST', path('forks'), { commandId: 'k1', itemId: answer?.itemId })).status
    ).toBe(200);

    // Only what the fork copied inherits a sender: a message past the fork point, even one that repeats a source message
    // at the same position, belongs to nobody the backend can name.
    const chats = new BackendChats(f.store, new BackendMachines(f.store), new BackendTasks(f.store));
    const machineId = f.machineA.id;
    const point = f.store.db
        .query('SELECT runId, itemSeq FROM chat_items WHERE chatId=? AND itemId=?')
        .get(chatId, answer?.itemId as string) as { runId: string; itemSeq: number };
    const userItem = (id: string, runId: string, seq: number) => ({
        id,
        runId,
        seq,
        createdAt: 1,
        body: { kind: 'user' as const, text: 'late words' },
    });
    const late = point.itemSeq + 50;
    chats.ingest(machineId, chatId, {
        kind: 'item',
        item: userItem('late-src', point.runId, late) as never,
        actorUserId: f.bob.user.id,
    });
    chats.ingest(machineId, forkId, { kind: 'item', item: userItem('late-fork', 'run-fork', late) as never });
    expect(
        f.store.db.query('SELECT actorUserId FROM chat_items WHERE chatId=? AND itemId=?').get(forkId, 'late-fork')
    ).toEqual({ actorUserId: null });

    // A delayed fork copy keeps its original attribution even after the source transcript is truncated.
    const sourceUser = (await f.itemsOf(f.alice.token, chatId)).items.find(
        row => row.item?.body.kind === 'user' && row.item.body.text === 'hello from alice'
    )!;
    const sourceItem = sourceUser.item!;
    chats.ingest(machineId, chatId, { kind: 'truncate', runId: sourceItem.runId, fromSeq: sourceItem.seq });
    chats.ingest(machineId, forkId, {
        kind: 'item',
        item: { ...sourceItem, id: 'delayed-fork-copy', runId: 'run-fork' },
    });
    expect(
        (await f.itemsOf(f.alice.token, forkId)).items.find(row => row.itemId === 'delayed-fork-copy')?.actorUserId
    ).toBe(f.aliceUser.id);

    // A private chat forks only into a private chat.
    const secret = await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
        commandId: 'p1',
        machineId: f.machineA.id,
        visibility: 'private',
        text: 'private plan',
    });
    const secretId = secret.body.chat.id as string;
    const secretAnswer = await until(async () => {
        const rows = (await f.itemsOf(f.alice.token, secretId)).items;
        return rows.find(row => row.item?.body.kind === 'assistant' && row.item.canFork);
    }, 'private answer');
    const leak = await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats/${secretId}/forks`, {
        commandId: 'k2',
        itemId: secretAnswer.itemId,
        visibility: 'team',
    });
    expect(leak.status).toBe(403);
    const kept = await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats/${secretId}/forks`, {
        commandId: 'k3',
        itemId: secretAnswer.itemId,
    });
    expect(kept.body.chat.visibility).toBe('private');
}, 90_000);

test('transcript ingest drops entries after the machine Space grant is revoked', async () => {
    const f = await fixture();
    const created = await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
        commandId: 'grant-ingest',
        machineId: f.machineA.id,
        text: 'before revocation',
    });
    expect(created.status).toBe(200);
    const chatId = created.body.chat.id;
    await until(async () => (await f.chatOf(f.alice.token, chatId)).chat.state === 'ready', 'chat ready');
    const chats = new BackendChats(f.store, new BackendMachines(f.store), new BackendTasks(f.store));
    const entry = {
        kind: 'item' as const,
        item: { id: 'grant-entry', runId: 'fixture', seq: 100, body: { kind: 'assistant', text: 'before' } },
    };
    chats.ingest(f.machineA.id, chatId, entry as never);
    expect(
        (await f.itemsOf(f.alice.token, chatId)).items.some((item: BackendChatItem) => item.itemId === 'grant-entry')
    ).toBe(true);
    expect(
        (
            await f.api(f.alice.token, 'POST', `machines/${f.machineA.id}/spaces`, {
                spaceId: f.space.id,
                granted: false,
            })
        ).status
    ).toBe(200);
    const before = await f.itemsOf(f.alice.token, chatId);
    chats.ingest(f.machineA.id, chatId, { ...entry, item: { ...entry.item, id: 'revoked-entry' } } as never);
    chats.ingest(f.machineA.id, chatId, { kind: 'status', runStatus: 'failed' });
    chats.ingest(f.machineA.id, chatId, { kind: 'truncate', runId: 'fixture', fromSeq: 0 });
    expect(await f.itemsOf(f.alice.token, chatId)).toEqual(before);
});

test('full machine sessions resolve readable chats through exact worker links', async () => {
    const f = await fixture();
    const { BACKEND_WORKSPACE_CONFIRMATION } = await import('@clowdy/protocol');
    const open = (token: string, machine = f.machineA.id) =>
        f.api(token, 'POST', `machines/${machine}/workspace-sessions`);
    const owner = await until(async () => {
        const r = await open(f.alice.token);
        return r.status === 200 && r.body;
    }, 'session');
    expect(owner.operations).toContain('chat-binding');
    expect((await open(f.bob.credential.token)).status).toBe(403);
    const created = await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
        commandId: 'binding',
        machineId: f.machineA.id,
        workspace: { mode: 'worktree' },
        text: 'binding worktree',
    });
    expect(created.status).toBe(200);
    const id = created.body.chat.id;
    const target = `spaces/${f.space.id}/chats/${id}/binding`;
    const read = (token = f.alice.token, session = owner.id, t = target) =>
        f.api(token, 'GET', `workspace-sessions/${session}/${t}`);
    await until(async () => f.gate.isStarted('binding worktree'), 'worktree prepared');
    const resolved = await until(async () => {
        const r = await read();
        return r.body.state === 'ready' && r;
    }, 'binding ready');
    expect(resolved.body.chatId).toBe(f.localChat(f.a, id));
    expect(resolved.body.workspace.path).not.toBe(resolved.body.folder.path);
    expect(existsSync(resolved.body.workspace.path)).toBe(true);
    const gitTarget = target.replace('/binding', '/git/status');
    writeFileSync(join(resolved.body.workspace.path, 'only-first.txt'), 'first worktree');
    for (const op of ['head', 'status', 'changes', 'branches', 'viewed']) {
        expect(owner.operations).toContain(`chat-git-${op}`);
        const routed = await read(f.alice.token, owner.id, target.replace('/binding', `/git/${op}`));
        const native = await f.a.fetch(
            `/v1/projects/${resolved.body.projectId}/git/${op}?folderId=${resolved.body.folder.id}&workspaceId=${resolved.body.workspace.id}`
        );
        expect(routed.status).toBe(native.status);
        expect(routed.body).toEqual(await native.json());
    }
    const file = await read(f.alice.token, owner.id, target.replace('/binding', '/git/file?path=only-first.txt'));
    expect(file.status).toBe(200);
    expect(JSON.stringify(file.body)).toContain('first worktree');
    const second = await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
        commandId: 'second-binding',
        machineId: f.machineA.id,
        workspace: { mode: 'worktree' },
        text: 'second worktree',
    });
    await until(async () => f.gate.isStarted('second worktree'), 'second worktree');
    const secondTarget = `spaces/${f.space.id}/chats/${second.body.chat.id}/binding`;
    const secondBinding = (await read(f.alice.token, owner.id, secondTarget)).body;
    expect(secondBinding.projectId).toBe(resolved.body.projectId);
    expect(secondBinding.workspace.id).not.toBe(resolved.body.workspace.id);
    writeFileSync(join(secondBinding.workspace.path, 'only-second.txt'), 'second');
    expect(JSON.stringify((await read(f.alice.token, owner.id, gitTarget)).body)).toContain('only-first.txt');
    expect(JSON.stringify((await read(f.alice.token, owner.id, gitTarget)).body)).not.toContain('only-second.txt');
    const secondStatus = await read(f.alice.token, owner.id, secondTarget.replace('/binding', '/git/status'));
    expect(JSON.stringify(secondStatus.body)).toContain('only-second.txt');
    expect(JSON.stringify(secondStatus.body)).not.toContain('only-first.txt');
    const expectedPlace = {
        projectId: resolved.body.projectId,
        chatId: resolved.body.chatId,
        folderId: resolved.body.folder.id,
        workspaceId: resolved.body.workspace.id,
    };
    const markTarget = `workspace-sessions/${owner.id}/${target.replace('/binding', '/git/viewed')}`;
    const markBody = { expectedPlace, scope: 'uncommitted', path: 'only-first.txt', revision: 'abc' };
    expect(
        (
            await f.api(f.alice.token, 'POST', markTarget, {
                ...markBody,
                expectedPlace: { ...expectedPlace, workspaceId: secondBinding.workspace.id },
            })
        ).status
    ).toBe(409);
    expect((await f.api(f.alice.token, 'POST', markTarget, markBody)).status).toBe(200);
    expect(
        (await read(f.alice.token, owner.id, target.replace('/binding', '/git/viewed?scope=uncommitted'))).body
    ).toEqual([{ path: 'only-first.txt', revision: 'abc' }]);
    expect(
        (await read(f.alice.token, owner.id, secondTarget.replace('/binding', '/git/viewed?scope=uncommitted'))).body
    ).toEqual([]);
    expect(
        (
            await f.api(f.alice.token, 'DELETE', markTarget, {
                expectedPlace,
                scope: 'uncommitted',
                path: 'only-first.txt',
            })
        ).status
    ).toBe(200);
    expect(
        (await read(f.alice.token, owner.id, target.replace('/binding', '/git/viewed?scope=uncommitted'))).body
    ).toEqual([]);
    for (const folder of [resolved.body.workspace.path, secondBinding.workspace.path]) {
        mkdirSync(join(folder, '.clowdy'), { recursive: true });
        writeFileSync(
            join(folder, '.clowdy/launch.json'),
            JSON.stringify({
                configurations: [
                    {
                        name: 'fixture-command',
                        runtimeExecutable: process.execPath,
                        runtimeArgs: ['-e', "console.log('managed output'); setInterval(() => {}, 1000)"],
                    },
                ],
            })
        );
    }
    const serverTarget = `workspace-sessions/${owner.id}/${target.replace('/binding', '/servers')}`;
    const serverList = await f.api(f.alice.token, 'GET', serverTarget);
    expect(serverList.status).toBe(200);
    const nativeServers = await f.a.fetch(
        `/v1/servers?projectId=${expectedPlace.projectId}&folderId=${expectedPlace.folderId}&workspaceId=${expectedPlace.workspaceId}`
    );
    expect(serverList.body).toEqual(await nativeServers.json());
    expect(
        (
            await f.api(f.alice.token, 'POST', serverTarget + '/start', {
                expectedPlace: { ...expectedPlace, workspaceId: secondBinding.workspace.id },
                name: 'fixture-command',
            })
        ).status
    ).toBe(409);
    const startedServer = await f.api(f.alice.token, 'POST', serverTarget + '/start', {
        expectedPlace,
        name: 'fixture-command',
    });
    expect(startedServer.status).toBe(200);
    expect(startedServer.body.terminalId).toBeTruthy();
    const otherServers = await read(f.alice.token, owner.id, secondTarget.replace('/binding', '/servers'));
    expect(otherServers.body.servers[0].terminalId).toBeNull();
    expect(
        (await f.api(f.alice.token, 'POST', serverTarget + '/stop', { expectedPlace, name: 'fixture-command' })).status
    ).toBe(200);
    const actionTarget = (action: string) =>
        `workspace-sessions/${owner.id}/${target.replace('/binding', `/git/${action}`)}`;
    writeFileSync(join(resolved.body.workspace.path, 'leave-alone.txt'), 'unselected');
    for (const action of ['commit', 'discard']) {
        expect(
            (
                await f.api(
                    f.alice.token,
                    'POST',
                    `workspace-sessions/${owner.id}/projects/${expectedPlace.projectId}/git/${action}`,
                    {
                        folderId: expectedPlace.folderId,
                        workspaceId: expectedPlace.workspaceId,
                        paths: ['only-first.txt'],
                        ...(action === 'commit' && { message: 'Denied native' }),
                    }
                )
            ).status
        ).toBe(403);
    }

    expect(
        (
            await f.api(f.alice.token, 'POST', actionTarget('commit'), {
                expectedPlace: { ...expectedPlace, workspaceId: secondBinding.workspace.id },
                paths: ['only-first.txt'],
                message: 'Selected routed commit',
            })
        ).status
    ).toBe(409);
    const committed = await f.api(f.alice.token, 'POST', actionTarget('commit'), {
        expectedPlace,
        paths: ['only-first.txt'],
        message: 'Selected routed commit',
    });
    expect(committed.status).toBe(200);
    expect(committed.body.subject).toBe('Selected routed commit');
    const branchCreate = {
        expectedPlace,
        expectedHead: committed.body.sha,
        branch: 'routed-local',
        create: { start: 'current' },
    };
    expect(
        (
            await f.api(f.alice.token, 'POST', actionTarget('branch-create'), {
                ...branchCreate,
                expectedHead: '0'.repeat(40),
            })
        ).status
    ).toBe(409);
    expect(
        (
            await f.api(f.alice.token, 'POST', actionTarget('branch-create'), {
                ...branchCreate,
                expectedPlace: { ...expectedPlace, workspaceId: secondBinding.workspace.id },
            })
        ).status
    ).toBe(409);
    expect((await f.api(f.alice.token, 'POST', actionTarget('branch-create'), branchCreate)).status).toBe(200);
    const deletion = await f.api(f.alice.token, 'POST', actionTarget('branch-delete-preview'), {
        expectedPlace,
        branch: 'routed-local',
    });
    expect(deletion.status).toBe(200);
    expect(
        (
            await f.api(f.alice.token, 'POST', actionTarget('branch-delete'), {
                expectedPlace,
                branch: 'routed-local',
                localCommit: '0'.repeat(40),
            })
        ).status
    ).toBe(409);
    expect(
        (
            await f.api(f.alice.token, 'POST', actionTarget('branch-delete'), {
                expectedPlace,
                branch: 'routed-local',
                localCommit: committed.body.sha,
                originCommit: committed.body.sha,
            })
        ).status
    ).toBe(400);
    expect(
        (
            await f.api(f.alice.token, 'POST', actionTarget('branch-delete'), {
                expectedPlace,
                branch: 'routed-local',
                localCommit: committed.body.sha,
                localUnmerged: true,
            })
        ).status
    ).toBe(200);

    const remaining = JSON.stringify((await read(f.alice.token, owner.id, gitTarget)).body);
    expect(remaining).toContain('leave-alone.txt');
    expect(remaining).not.toContain('only-first.txt');
    writeFileSync(join(resolved.body.workspace.path, 'only-first.txt'), 'discard this edit');
    expect(
        (await f.api(f.alice.token, 'POST', actionTarget('discard'), { expectedPlace, paths: ['only-first.txt'] }))
            .status
    ).toBe(200);
    expect(await Bun.file(join(resolved.body.workspace.path, 'only-first.txt')).text()).toBe('first worktree');
    expect(await Bun.file(join(secondBinding.workspace.path, 'only-second.txt')).text()).toBe('second');
    expect(await Bun.file(join(resolved.body.workspace.path, 'leave-alone.txt')).text()).toBe('unselected');
    const viewed = await f.api(
        f.alice.token,
        'POST',
        `workspace-sessions/${owner.id}/projects/${resolved.body.projectId}/git/viewed`,
        {
            folderId: resolved.body.folder.id,
            workspaceId: resolved.body.workspace.id,
            scope: 'all',
            path: 'only-first.txt',
            revision: 'x',
        }
    );
    expect(viewed.status).toBe(403);
    expect(
        (
            await f.api(
                f.alice.token,
                'POST',
                `workspace-sessions/${owner.id}/${target.replace('/binding', '/git/viewed')}`,
                { expectedPlace: { projectId: 'stale' } }
            )
        ).status
    ).toBe(400);
    expect((await read(f.alice.token, owner.id, gitTarget + '?folderId=claimed')).status).toBe(400);
    f.gate.release('second worktree');

    expect((await read(f.alice.token, owner.id, `spaces/wrong/chats/${id}/binding`)).status).toBe(404);
    const worker = workerStoreFor(f.a.config.dataDir);
    f.store.db.run("UPDATE chat_commands SET kind='send' WHERE chatId=? AND kind='create'", [id]);
    f.store.db.run("UPDATE chats SET state='pending' WHERE id=?", [id]);
    expect((await read()).body).toEqual({ state: 'pending' });
    f.store.db.run("UPDATE chats SET state='ready' WHERE id=?", [id]);
    f.store.db.run("UPDATE chat_commands SET kind='create' WHERE chatId=?", [id]);
    const link = worker.chatLink(f.store.backendId, id)!;
    worker.db.run('DELETE FROM chat_links WHERE backendId=? AND chatId=?', [f.store.backendId, id]);
    expect((await read()).body).toEqual({ state: 'missing' });
    expect((await read(f.alice.token, owner.id, gitTarget)).status).toBe(409);
    worker.linkChat(link);
    const nativeWorkspace = resolved.body.workspace.id;
    f.a.store.db.run('UPDATE workspaces SET ready=0 WHERE id=?', [nativeWorkspace]);
    expect((await read()).body).toEqual({ state: 'not_ready' });
    f.a.store.db.run('UPDATE workspaces SET ready=1 WHERE id=?', [nativeWorkspace]);
    worker.saveMembership({
        backendId: 'other-backend',
        machineId: 'other-machine',
        url: f.url,
        token: 'unused',
        ca: null,
    });
    worker.db.run('UPDATE project_links SET backendId=? WHERE projectId=?', ['other-backend', link.projectId]);
    expect((await read()).body).toEqual({ state: 'missing' });
    expect((await read(f.alice.token, owner.id, gitTarget)).status).toBe(409);
    worker.db.run('UPDATE project_links SET backendId=? WHERE projectId=?', [f.store.backendId, link.projectId]);
    worker.db.run('UPDATE chat_links SET folderId=? WHERE backendId=? AND chatId=?', ['stale', f.store.backendId, id]);
    expect((await read()).body).toEqual({ state: 'missing' });
    expect((await read(f.alice.token, owner.id, gitTarget)).status).toBe(409);
    worker.db.run('UPDATE chat_links SET folderId=? WHERE backendId=? AND chatId=?', [
        f.folder.id,
        f.store.backendId,
        id,
    ]);
    expect(
        (
            await f.api(f.alice.token, 'PUT', `machines/${f.machineA.id}/workspace-grants/${f.bob.user.id}`, {
                confirmation: BACKEND_WORKSPACE_CONFIRMATION,
            })
        ).status
    ).toBe(200);
    const granted = (await open(f.bob.credential.token)).body;
    expect(
        (
            await f.api(f.bob.credential.token, 'POST', actionTarget('branch-create').replace(owner.id, granted.id), {
                ...branchCreate,
                branch: 'keep-after-revoke',
            })
        ).status
    ).toBe(200);
    expect((await read(f.bob.credential.token, granted.id)).body).toEqual(resolved.body);
    expect((await read(f.bob.credential.token, granted.id, gitTarget)).status).toBe(200);
    expect(
        (await f.api(f.bob.credential.token, 'POST', markTarget.replace(owner.id, granted.id), markBody)).status
    ).toBe(200);
    expect(
        (
            await f.api(f.bob.credential.token, 'POST', actionTarget('discard').replace(owner.id, granted.id), {
                expectedPlace,
                paths: ['leave-alone.txt'],
            })
        ).status
    ).toBe(200);
    expect(existsSync(join(resolved.body.workspace.path, 'leave-alone.txt'))).toBe(false);
    expect(
        (
            await f.api(f.bob.credential.token, 'POST', serverTarget.replace(owner.id, granted.id) + '/start', {
                expectedPlace,
                name: 'fixture-command',
            })
        ).status
    ).toBe(200);
    expect(
        (
            await f.api(f.bob.credential.token, 'POST', serverTarget.replace(owner.id, granted.id) + '/stop', {
                expectedPlace,
                name: 'fixture-command',
            })
        ).status
    ).toBe(200);
    const privateChat = await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
        commandId: 'private-binding',
        machineId: f.machineA.id,
        visibility: 'private',
        text: 'private binding',
    });
    expect(privateChat.status).toBe(200);
    expect(
        (
            await read(
                f.bob.credential.token,
                granted.id,
                `spaces/${f.space.id}/chats/${privateChat.body.chat.id}/binding`
            )
        ).status
    ).toBe(404);
    expect(
        (
            await read(
                f.bob.credential.token,
                granted.id,
                `spaces/${f.space.id}/chats/${privateChat.body.chat.id}/git/status`
            )
        ).status
    ).toBe(404);
    expect((await read(f.alice.token, owner.id, `spaces/wrong/chats/${id}/git/status`)).status).toBe(404);
    expect(
        (
            await f.api(
                f.bob.credential.token,
                'POST',
                `workspace-sessions/${granted.id}/spaces/${f.space.id}/chats/${privateChat.body.chat.id}/git/commit`,
                { expectedPlace, paths: ['only-first.txt'], message: 'Denied private' }
            )
        ).status
    ).toBe(404);
    expect(
        (
            await f.api(
                f.bob.credential.token,
                'POST',
                `workspace-sessions/${granted.id}/spaces/${f.space.id}/chats/${privateChat.body.chat.id}/servers/start`,
                { expectedPlace, name: 'fixture-command' }
            )
        ).status
    ).toBe(404);
    const other = (await open(f.bob.credential.token, f.machineB.id)).body;
    expect((await read(f.bob.credential.token, other.id)).status).toBe(404);
    expect((await read(f.bob.credential.token, other.id, gitTarget)).status).toBe(404);
    const held = latch();
    const entered = latch();
    const localPlace = resolvePlace(
        f.a.store,
        requireProject(f.a.store, expectedPlace.projectId),
        expectedPlace.folderId,
        expectedPlace.workspaceId
    );
    const holding = exclusive(f.a.store, writeLine(localPlace), new AbortController().signal, async () => {
        entered.release();
        await held.wait();
    });
    await entered.wait();
    writeFileSync(join(resolved.body.workspace.path, 'queued.txt'), 'must survive');
    const queuedDelete = f.api(
        f.bob.credential.token,
        'POST',
        actionTarget('branch-delete').replace(owner.id, granted.id),
        { expectedPlace, branch: 'keep-after-revoke', localCommit: committed.body.sha, localUnmerged: true }
    );
    const queuedBranch = f.api(
        f.bob.credential.token,
        'POST',
        actionTarget('branch-create').replace(owner.id, granted.id),
        { ...branchCreate, branch: 'must-not-create' }
    );
    const queuedCommit = f.api(f.bob.credential.token, 'POST', actionTarget('commit').replace(owner.id, granted.id), {
        expectedPlace,
        paths: ['queued.txt'],
        message: 'Must not commit',
    });
    const queuedDiscard = f.api(f.bob.credential.token, 'POST', actionTarget('discard').replace(owner.id, granted.id), {
        expectedPlace,
        paths: ['queued.txt'],
    });
    await Bun.sleep(100);
    await f.api(f.alice.token, 'DELETE', `machines/${f.machineA.id}/workspace-grants/${f.bob.user.id}`);
    expect(
        (
            await f.api(f.bob.credential.token, 'POST', serverTarget.replace(owner.id, granted.id) + '/start', {
                expectedPlace,
                name: 'fixture-command',
            })
        ).status
    ).toBe(404);
    held.release();
    await holding;
    expect((await queuedCommit).status).not.toBe(200);
    expect((await queuedBranch).status).not.toBe(200);
    expect((await queuedDelete).status).not.toBe(200);
    expect(
        JSON.stringify((await read(f.alice.token, owner.id, target.replace('/binding', '/git/branches'))).body)
    ).toContain('keep-after-revoke');
    expect(
        JSON.stringify((await read(f.alice.token, owner.id, target.replace('/binding', '/git/branches'))).body)
    ).not.toContain('must-not-create');
    expect((await queuedDiscard).status).not.toBe(200);
    expect(await Bun.file(join(resolved.body.workspace.path, 'queued.txt')).text()).toBe('must survive');
    expect((await read(f.bob.credential.token, granted.id)).status).toBe(404);
    expect((await read(f.bob.credential.token, granted.id, gitTarget)).status).toBe(404);
    expect(
        (
            await f.api(f.bob.credential.token, 'DELETE', markTarget.replace(owner.id, granted.id), {
                expectedPlace,
                scope: 'uncommitted',
                path: 'only-first.txt',
            })
        ).status
    ).toBe(404);
    f.gate.release('binding worktree');
});

test('routed clean local switch pins refs, preserves push identity and refuses queued revocation', async () => {
    const f = await fixture();
    const { BACKEND_WORKSPACE_CONFIRMATION, TERMINAL_RUN_STATUSES } = await import('@clowdy/protocol');
    const { checkTeamPush } = await import('../src/backend/githubOperations');
    const session = await until(async () => {
        const r = await f.api(f.alice.token, 'POST', `machines/${f.machineA.id}/workspace-sessions`);
        return r.status === 200 && r.body;
    }, 'session');
    const created = await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
        commandId: 'switch',
        machineId: f.machineA.id,
        workspace: { mode: 'worktree' },
        text: 'switch gate',
    });
    const id = created.body.chat.id;
    await until(async () => f.gate.isStarted('switch gate'), 'running');
    const prefix = `workspace-sessions/${session.id}/spaces/${f.space.id}/chats/${id}`;
    const binding = (await f.api(f.alice.token, 'GET', prefix + '/binding')).body;
    const expectedPlace = {
        projectId: binding.projectId,
        chatId: binding.chatId,
        folderId: binding.folder.id,
        workspaceId: binding.workspace.id,
    };
    const head = (await f.api(f.alice.token, 'GET', prefix + '/git/status')).body.head;
    expect(
        (
            await f.api(f.alice.token, 'POST', prefix + '/git/branch-create', {
                expectedPlace,
                expectedHead: head.commit,
                branch: 'local-target',
                create: { start: 'current' },
            })
        ).status
    ).toBe(200);
    const body = { expectedPlace, branch: 'local-target', expectedHead: head.commit, targetCommit: head.commit };
    const call = (extra: Record<string, unknown> = {}) =>
        f.api(f.alice.token, 'POST', prefix + '/git/switch-local', { ...body, ...extra });
    expect((await call()).status).toBe(409); // Native active-run guard
    f.gate.release('switch gate');
    await until(async () => {
        const runs = f.a.store.db.query('SELECT status FROM runs WHERE chat_id=?').all(binding.chatId) as {
            status: string;
        }[];
        return runs.length && runs.every(r => (TERMINAL_RUN_STATUSES as readonly string[]).includes(r.status));
    }, 'run finished');
    expect((await call({ expectedHead: '0'.repeat(40) })).status).toBe(409);
    expect((await call({ targetCommit: '0'.repeat(40) })).status).toBe(409);
    expect((await call({ dirtyPolicy: 'carry' })).status).toBe(400);
    expect((await call({ branch: 'missing-local' })).status).toBe(409);
    writeFileSync(join(binding.workspace.path, 'dirty.txt'), 'dirty');
    expect((await call()).status).toBe(409);
    rmSync(join(binding.workspace.path, 'dirty.txt'));
    const switched = await call();
    expect(switched.status).toBe(200);
    expect(switched.body.head.name).toBe('local-target');
    const after = (await f.api(f.alice.token, 'GET', prefix + '/binding')).body;
    expect(after.workspace.id).toBe(binding.workspace.id);
    expect(after.workspace.branch).toBe(binding.workspace.branch); // Creation/push identity is not reassigned
    await expect(checkTeamPush(binding.workspace.path, binding.workspace.branch)).rejects.toThrow();
    expect(
        (
            await f.api(f.alice.token, 'PUT', `machines/${f.machineA.id}/workspace-grants/${f.bob.user.id}`, {
                confirmation: BACKEND_WORKSPACE_CONFIRMATION,
            })
        ).status
    ).toBe(200);
    const granted = (await f.api(f.bob.credential.token, 'POST', `machines/${f.machineA.id}/workspace-sessions`)).body;
    const held = latch();
    const entered = latch();
    const place = resolvePlace(
        f.a.store,
        requireProject(f.a.store, binding.projectId),
        binding.folder.id,
        binding.workspace.id
    );
    const holding = exclusive(f.a.store, writeLine(place), new AbortController().signal, async () => {
        entered.release();
        await held.wait();
    });
    await entered.wait();
    const pending = f.api(
        f.bob.credential.token,
        'POST',
        prefix.replace(session.id, granted.id) + '/git/switch-local',
        { ...body, branch: binding.workspace.branch }
    );
    await Bun.sleep(100);
    await f.api(f.alice.token, 'DELETE', `machines/${f.machineA.id}/workspace-grants/${f.bob.user.id}`);
    held.release();
    await holding;
    expect((await pending).status).not.toBe(200);
    expect((await f.api(f.alice.token, 'GET', prefix + '/git/head')).body.branch).toBe('local-target');
});

test('configured routed preview allows external loopback and refuses other destinations and revoked access', async () => {
    const f = await fixture();
    const { BACKEND_WORKSPACE_CONFIRMATION } = await import('@clowdy/protocol');
    const slow = latch();
    const configSlow = latch();
    const configEntered = latch();
    const fingerprint = (url: string) => createHash('sha256').update(new URL(url).href, 'utf8').digest('hex');
    let redirected = 0;
    const other = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () => {
            redirected++;
            return new Response('other place');
        },
    });
    const upstream = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(request) {
            const path = new URL(request.url).pathname;
            if (path === '/redirect') return Response.redirect(`http://127.0.0.1:${other.port}/`, 302);
            if (path === '/slow') await slow.wait();
            if (path === '/slow-config') {
                configEntered.release();
                await configSlow.wait();
            }
            return new Response(new Uint8Array([65, 0, 66]), {
                headers: { 'content-type': 'application/octet-stream', 'set-cookie': 'secret=x' },
            });
        },
    });
    cleanup.push(() => {
        slow.release();
        configSlow.release();
        upstream.stop(true);
        other.stop(true);
    });
    const session = await until(async () => {
        const r = await f.api(f.alice.token, 'POST', `machines/${f.machineA.id}/workspace-sessions`);
        return r.status === 200 && r.body;
    }, 'session');
    const created = await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
        commandId: 'preview',
        machineId: f.machineA.id,
        workspace: { mode: 'worktree' },
        text: 'preview gate',
    });
    await until(async () => f.gate.isStarted('preview gate'), 'worktree');
    const prefix = `workspace-sessions/${session.id}/spaces/${f.space.id}/chats/${created.body.chat.id}`;
    const binding = (await f.api(f.alice.token, 'GET', prefix + '/binding')).body;
    const expectedPlace = {
        projectId: binding.projectId,
        chatId: binding.chatId,
        folderId: binding.folder.id,
        workspaceId: binding.workspace.id,
    };
    mkdirSync(join(binding.workspace.path, '.clowdy'), { recursive: true });
    const config = join(binding.workspace.path, '.clowdy/launch.json');
    const configure = (url: string) =>
        writeFileSync(config, JSON.stringify({ configurations: [{ name: 'web', url }] }));
    configure(`http://127.0.0.1:${upstream.port}`);
    const call = (token = f.alice.token, sid = session.id, extra: Record<string, unknown> = {}) =>
        fetch(`${f.url}/v1/${prefix.replace(session.id, sid)}/preview`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                expectedPlace,
                expectedEndpoint: fingerprint(`http://127.0.0.1:${upstream.port}`),
                name: 'web',
                path: '/',
                ...extra,
            }),
        });
    expect(session.operations).toContain('chat-preview-http');
    expect((await call(f.alice.token, session.id, { expectedEndpoint: undefined })).status).toBe(400);
    expect((await call(f.alice.token, session.id, { expectedEndpoint: 'not-a-hash' })).status).toBe(400);
    const response = await call();
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([65, 0, 66]));
    expect(response.headers.get('set-cookie')).toBeNull();
    expect((await call(f.alice.token, session.id, { path: '/redirect' })).status).toBe(503);
    expect(redirected).toBe(0);
    expect((await call(f.alice.token, session.id, { path: '//elsewhere/' })).status).toBe(400);
    expect((await call(f.alice.token, session.id, { host: 'elsewhere' })).status).toBe(400);
    expect(
        (await call(f.alice.token, session.id, { expectedPlace: { ...expectedPlace, workspaceId: 'wrong' } })).status
    ).toBe(409);
    configure('https://127.0.0.1:443');
    expect((await call()).status).toBe(400);
    configure('http://example.com');
    expect((await call()).status).toBe(400);
    configure(`http://127.0.0.1:${other.port}`);
    expect((await call()).status).toBe(409);
    expect(redirected).toBe(0);
    expect(
        await (
            await call(f.alice.token, session.id, { expectedEndpoint: fingerprint(`http://127.0.0.1:${other.port}`) })
        ).text()
    ).toBe('other place');
    configure(`http://127.0.0.1:${upstream.port}`);
    const changedDuringResponse = call(f.alice.token, session.id, { path: '/slow-config' });
    await configEntered.wait();
    configure(`http://127.0.0.1:${other.port}`);
    configSlow.release();
    expect((await changedDuringResponse).status).toBe(409);
    configure(`http://127.0.0.1:${upstream.port}`);
    expect((await f.api(f.bob.credential.token, 'POST', `machines/${f.machineA.id}/workspace-sessions`)).status).toBe(
        403
    );
    await f.api(f.alice.token, 'PUT', `machines/${f.machineA.id}/workspace-grants/${f.bob.user.id}`, {
        confirmation: BACKEND_WORKSPACE_CONFIRMATION,
    });
    const granted = (await f.api(f.bob.credential.token, 'POST', `machines/${f.machineA.id}/workspace-sessions`)).body;
    expect((await call(f.bob.credential.token, granted.id)).status).toBe(200);
    const pending = call(f.bob.credential.token, granted.id, { path: '/slow' });
    await Bun.sleep(100);
    await f.api(f.alice.token, 'DELETE', `machines/${f.machineA.id}/workspace-grants/${f.bob.user.id}`);
    slow.release();
    expect((await pending).status).not.toBe(200);
    expect((await call(f.bob.credential.token, granted.id)).status).toBe(404);
    f.gate.release('preview gate');
});

test('routed managed stash inspection is stable and recovery restore delete require exact queued admission', async () => {
    const f = await fixture();
    const { git } = await import('./helpers');
    const { BACKEND_WORKSPACE_CONFIRMATION, TERMINAL_RUN_STATUSES } = await import('@clowdy/protocol');
    const session = await until(async () => {
        const r = await f.api(f.alice.token, 'POST', `machines/${f.machineA.id}/workspace-sessions`);
        return r.status === 200 && r.body;
    }, 'session');
    const created = await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
        commandId: 'stash',
        machineId: f.machineA.id,
        workspace: { mode: 'worktree' },
        text: 'stash gate',
    });
    await until(async () => f.gate.isStarted('stash gate'), 'worktree');
    const prefix = `workspace-sessions/${session.id}/spaces/${f.space.id}/chats/${created.body.chat.id}/git/`;
    const binding = (await f.api(f.alice.token, 'GET', prefix.replace('/git/', '/binding'))).body;
    const expectedPlace = {
        projectId: binding.projectId,
        chatId: binding.chatId,
        folderId: binding.folder.id,
        workspaceId: binding.workspace.id,
    };
    const expectedHead = git(binding.workspace.path, 'rev-parse', 'HEAD');
    const branch = binding.workspace.branch;
    const call = (action: string, body: Record<string, unknown> = {}) =>
        f.api(f.alice.token, 'POST', prefix + 'stash-' + action, { expectedPlace, ...body });
    writeFileSync(join(binding.workspace.path, 'saved.txt'), 'saved value');
    git(binding.workspace.path, 'stash', 'push', '--include-untracked', '-m', 'fixture');
    const oid = git(binding.workspace.path, 'rev-parse', 'refs/stash');
    git(binding.workspace.path, 'update-ref', '-d', 'refs/stash');
    const common = git(binding.workspace.path, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    const recovery = join(common, 'clowdy-stashes', createHash('sha256').update(branch).digest('hex'));
    mkdirSync(join(recovery, 'refs'), { recursive: true });
    writeFileSync(join(recovery, 'branch'), branch);
    writeFileSync(join(recovery, 'refs/stash'), oid);
    expect((await call('inspect', { action: 'list' })).body).toEqual({ stashes: [] });
    expect(existsSync(recovery)).toBe(true);
    expect((await call('recover', { expectedHead: '0'.repeat(40) })).status).toBe(409);
    expect(existsSync(recovery)).toBe(true);
    f.gate.release('stash gate');
    await until(async () => {
        const rows = f.a.store.db.query('SELECT status FROM runs WHERE chat_id=?').all(binding.chatId) as {
            status: string;
        }[];
        return rows.every(r => (TERMINAL_RUN_STATUSES as readonly string[]).includes(r.status));
    }, 'idle');
    const recovered = await call('recover', { expectedHead });
    expect(recovered.status).toBe(200);
    expect(recovered.body.stashes).toEqual([{ branch, oid }]);
    expect(existsSync(recovery)).toBe(false);
    expect((await call('inspect', { action: 'file', branch, oid, path: 'saved.txt' })).status).toBe(200);
    expect((await call('restore', { expectedHead, branch, oid: '0'.repeat(40) })).status).toBe(409);
    expect((await call('restore', { expectedHead, branch, oid })).status).toBe(200);
    expect(await Bun.file(join(binding.workspace.path, 'saved.txt')).text()).toBe('saved value');
    expect((await call('inspect', { action: 'list' })).body).toEqual({ stashes: [] });
    git(binding.workspace.path, 'stash', 'push', '--include-untracked', '-m', 'second');
    const secondOid = git(binding.workspace.path, 'rev-parse', 'refs/stash');
    const ref = `refs/clowdy/stashes/${Buffer.from(branch).toString('hex')}/snapshot`;
    git(binding.workspace.path, 'update-ref', ref, secondOid);
    await f.api(f.alice.token, 'PUT', `machines/${f.machineA.id}/workspace-grants/${f.bob.user.id}`, {
        confirmation: BACKEND_WORKSPACE_CONFIRMATION,
    });
    const granted = (await f.api(f.bob.credential.token, 'POST', `machines/${f.machineA.id}/workspace-sessions`)).body;
    const held = latch();
    const entered = latch();
    const place = resolvePlace(
        f.a.store,
        requireProject(f.a.store, binding.projectId),
        binding.folder.id,
        binding.workspace.id
    );
    const holding = exclusive(f.a.store, writeLine(place), new AbortController().signal, async () => {
        entered.release();
        await held.wait();
    });
    await entered.wait();
    const queued = f.api(f.bob.credential.token, 'POST', prefix.replace(session.id, granted.id) + 'stash-delete', {
        expectedPlace,
        expectedHead,
        branch,
        oid: secondOid,
    });
    await Bun.sleep(100);
    await f.api(f.alice.token, 'DELETE', `machines/${f.machineA.id}/workspace-grants/${f.bob.user.id}`);
    held.release();
    await holding;
    expect((await queued).status).not.toBe(200);
    expect(git(binding.workspace.path, 'rev-parse', ref)).toBe(secondOid);
    const { ManagedStashes } = await import('../src/git/stash');
    const snapshots = new ManagedStashes(async args => git(binding.workspace.path, ...args), { recoverOnRead: false });
    await expect(
        snapshots.restore(branch, secondOid, async () => {
            git(binding.workspace.path, 'update-ref', '-d', ref);
        })
    ).rejects.toThrow();
    expect(existsSync(join(binding.workspace.path, 'saved.txt'))).toBe(false);
    git(binding.workspace.path, 'update-ref', ref, secondOid);

    expect((await call('delete', { expectedHead, branch, oid: secondOid })).status).toBe(200);
    expect((await call('inspect', { action: 'list' })).body).toEqual({ stashes: [] });
});

test('routed dirty switch reuses native leave carry and refuses revoked queued saves', async () => {
    const f = await fixture();
    const { git } = await import('./helpers');
    const { BACKEND_WORKSPACE_CONFIRMATION, TERMINAL_RUN_STATUSES } = await import('@clowdy/protocol');
    const session = await until(async () => {
        const r = await f.api(f.alice.token, 'POST', `machines/${f.machineA.id}/workspace-sessions`);
        return r.status === 200 && r.body;
    }, 'session');
    const created = await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
        commandId: 'dirty-switch',
        machineId: f.machineA.id,
        workspace: { mode: 'worktree' },
        text: 'dirty switch gate',
    });
    await until(async () => f.gate.isStarted('dirty switch gate'), 'worktree');
    const prefix = `workspace-sessions/${session.id}/spaces/${f.space.id}/chats/${created.body.chat.id}`;
    const binding = (await f.api(f.alice.token, 'GET', prefix + '/binding')).body;
    const expectedPlace = {
        projectId: binding.projectId,
        chatId: binding.chatId,
        folderId: binding.folder.id,
        workspaceId: binding.workspace.id,
    };
    const head = git(binding.workspace.path, 'rev-parse', 'HEAD');
    expect(
        (
            await f.api(f.alice.token, 'POST', prefix + '/git/branch-create', {
                expectedPlace,
                expectedHead: head,
                branch: 'dirty-target',
                create: { start: 'current' },
            })
        ).status
    ).toBe(200);
    const request = {
        expectedPlace,
        expectedHead: head,
        targetCommit: head,
        branch: 'dirty-target',
        dirtyPolicy: 'leave',
    };
    const call = (body: Record<string, unknown> = {}) =>
        f.api(f.alice.token, 'POST', prefix + '/git/switch-dirty', { ...request, ...body });
    writeFileSync(join(binding.workspace.path, 'changes.txt'), 'keep my changes');
    expect((await call()).status).toBe(409); // Native active-run guard before recovery/save
    f.gate.release('dirty switch gate');
    await until(async () => {
        const rows = f.a.store.db.query('SELECT status FROM runs WHERE chat_id=?').all(binding.chatId) as {
            status: string;
        }[];
        return rows.every(r => (TERMINAL_RUN_STATUSES as readonly string[]).includes(r.status));
    }, 'idle');
    expect((await call({ targetCommit: '0'.repeat(40) })).status).toBe(409);
    const left = await call();
    expect(left.status).toBe(200);
    expect(left.body.head.name).toBe('dirty-target');
    expect(existsSync(join(binding.workspace.path, 'changes.txt'))).toBe(false);
    const inspect = () =>
        f.api(f.alice.token, 'POST', prefix + '/git/stash-inspect', { expectedPlace, action: 'list' });
    const saved = (await inspect()).body.stashes;
    expect(saved).toHaveLength(1);
    expect(saved[0].branch).toBe(binding.workspace.branch);
    expect(
        (
            await f.api(f.alice.token, 'POST', prefix + '/git/switch-local', {
                expectedPlace,
                expectedHead: head,
                targetCommit: head,
                branch: binding.workspace.branch,
            })
        ).status
    ).toBe(200);
    expect(
        (
            await f.api(f.alice.token, 'POST', prefix + '/git/stash-restore', {
                expectedPlace,
                expectedHead: head,
                ...saved[0],
            })
        ).status
    ).toBe(200);
    const carried = await call({ dirtyPolicy: 'carry' });
    expect(carried.status).toBe(200);
    expect(await Bun.file(join(binding.workspace.path, 'changes.txt')).text()).toBe('keep my changes');
    expect((await inspect()).body.stashes).toEqual([]);
    expect((await f.api(f.alice.token, 'GET', prefix + '/binding')).body.workspace.branch).toBe(
        binding.workspace.branch
    );
    await f.api(f.alice.token, 'PUT', `machines/${f.machineA.id}/workspace-grants/${f.bob.user.id}`, {
        confirmation: BACKEND_WORKSPACE_CONFIRMATION,
    });
    const granted = (await f.api(f.bob.credential.token, 'POST', `machines/${f.machineA.id}/workspace-sessions`)).body;
    const held = latch();
    const entered = latch();
    const place = resolvePlace(
        f.a.store,
        requireProject(f.a.store, binding.projectId),
        binding.folder.id,
        binding.workspace.id
    );
    const holding = exclusive(f.a.store, writeLine(place), new AbortController().signal, async () => {
        entered.release();
        await held.wait();
    });
    await entered.wait();
    const pending = f.api(
        f.bob.credential.token,
        'POST',
        prefix.replace(session.id, granted.id) + '/git/switch-dirty',
        { ...request, branch: binding.workspace.branch }
    );
    await Bun.sleep(100);
    await f.api(f.alice.token, 'DELETE', `machines/${f.machineA.id}/workspace-grants/${f.bob.user.id}`);
    held.release();
    await holding;
    expect((await pending).status).not.toBe(200);
    expect(git(binding.workspace.path, 'symbolic-ref', '--short', 'HEAD')).toBe('dirty-target');
    expect(await Bun.file(join(binding.workspace.path, 'changes.txt')).text()).toBe('keep my changes');
    expect((await inspect()).body.stashes).toEqual([]);
});

test('routed worktree comparison management stays on the bound workspace and native lifecycle queue', async () => {
    const f = await fixture();
    const { BACKEND_WORKSPACE_CONFIRMATION } = await import('@clowdy/protocol');
    const session = await until(async () => {
        const r = await f.api(f.alice.token, 'POST', `machines/${f.machineA.id}/workspace-sessions`);
        return r.status === 200 && r.body;
    }, 'session');
    const start = async (commandId: string) => {
        const created = await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
            commandId,
            machineId: f.machineA.id,
            workspace: { mode: 'worktree' },
            text: commandId,
        });
        await until(async () => f.gate.isStarted(commandId), 'worktree');
        const prefix = `workspace-sessions/${session.id}/spaces/${f.space.id}/chats/${created.body.chat.id}`;
        return { prefix, binding: (await f.api(f.alice.token, 'GET', prefix + '/binding')).body };
    };
    const first = await start('comparison-first');
    const second = await start('comparison-second');
    const b = first.binding;
    const expectedPlace = {
        projectId: b.projectId,
        chatId: b.chatId,
        folderId: b.folder.id,
        workspaceId: b.workspace.id,
    };
    const endpoint = first.prefix + '/worktree/comparison-base';
    const call = (extra: Record<string, unknown> = {}) =>
        f.api(f.alice.token, 'POST', endpoint, { expectedPlace, expectedBase: null, baseBranch: 'main', ...extra });
    expect(session.operations).toContain('chat-worktree-comparison-base');
    expect((await call({ expectedPlace: { ...expectedPlace, workspaceId: second.binding.workspace.id } })).status).toBe(
        409
    );
    expect((await call({ expectedBase: 'stale' })).status).toBe(409);
    expect((await call({ removeWorkspace: true })).status).toBe(400);
    const changed = await call();
    expect(changed.status).toBe(200);
    expect(changed.body.ok).toBe(true);
    expect((await f.api(f.alice.token, 'GET', first.prefix + '/binding')).body.workspace.comparisonBase).toBe('main');
    expect(
        (await f.api(f.alice.token, 'GET', second.prefix + '/binding')).body.workspace.comparisonBase
    ).toBeUndefined();
    expect((await call()).status).toBe(409);
    await f.api(f.alice.token, 'PUT', `machines/${f.machineA.id}/workspace-grants/${f.bob.user.id}`, {
        confirmation: BACKEND_WORKSPACE_CONFIRMATION,
    });
    const granted = (await f.api(f.bob.credential.token, 'POST', `machines/${f.machineA.id}/workspace-sessions`)).body;
    const held = latch();
    const entered = latch();
    const holding = exclusive(f.a.store, pathKey(b.workspace.path), undefined, async () => {
        entered.release();
        await held.wait();
    });
    await entered.wait();
    const queued = f.api(f.bob.credential.token, 'POST', endpoint.replace(session.id, granted.id), {
        expectedPlace,
        expectedBase: 'main',
        baseBranch: 'origin/main',
    });
    await Bun.sleep(100);
    await f.api(f.alice.token, 'DELETE', `machines/${f.machineA.id}/workspace-grants/${f.bob.user.id}`);
    held.release();
    await holding;
    expect((await queued).status).not.toBe(200);
    expect((await f.api(f.alice.token, 'GET', first.prefix + '/binding')).body.workspace.comparisonBase).toBe('main');
    f.gate.release('comparison-first');
    f.gate.release('comparison-second');
});

test('binding status distinguishes a validated missing worktree from mappings and permissions without disposition', async () => {
    const f = await fixture();
    const { chmodSync, renameSync, statSync } = await import('node:fs');
    const { dirname } = await import('node:path');
    const session = await until(async () => {
        const r = await f.api(f.alice.token, 'POST', `machines/${f.machineA.id}/workspace-sessions`);
        return r.status === 200 && r.body;
    }, 'session');
    const created = await f.api(f.alice.token, 'POST', `spaces/${f.space.id}/chats`, {
        commandId: 'missing-status',
        machineId: f.machineA.id,
        workspace: { mode: 'worktree' },
        text: 'missing status gate',
    });
    await until(async () => f.gate.isStarted('missing status gate'), 'worktree');
    const prefix = `workspace-sessions/${session.id}/spaces/${f.space.id}/chats/${created.body.chat.id}/binding`;
    const call = (suffix = '/status') => f.api(f.alice.token, 'GET', prefix + suffix);
    expect(session.operations).toContain('chat-binding-status');
    const ready = (await call()).body;
    expect(ready.state).toBe('ready');
    if (process.getuid?.() !== 0) {
        const parent = dirname(ready.workspace.path);
        const mode = statSync(parent).mode & 0o777;
        try {
            chmodSync(parent, 0);
            expect((await call()).body).toEqual({ state: 'unavailable' });
            expect((await call('')).body).toEqual({ state: 'missing' });
        } finally {
            chmodSync(parent, mode);
        }
    }
    const hidden = ready.workspace.path + '-external-move';
    renameSync(ready.workspace.path, hidden);
    try {
        const broken = (await call()).body;
        expect(broken).toEqual({ ...ready, state: 'missing-worktree' });
        expect((await call('')).body).toEqual({ state: 'missing' });
        const local = f.a.store.db
            .query('SELECT workspace_id, archived_at FROM chats WHERE id=?')
            .get(ready.chatId) as { workspace_id: string; archived_at: number | null };
        expect(local.workspace_id).toBe(ready.workspace.id);
        expect(local.archived_at).toBeNull();
        expect((await f.chatOf(f.alice.token, created.body.chat.id)).chat.state).toBe('ready');
        const worker = workerStoreFor(f.a.config.dataDir);
        expect(worker.chatLink(f.store.backendId, created.body.chat.id)?.localChatId).toBe(ready.chatId);
        worker.db.run('UPDATE chat_links SET folderId=? WHERE backendId=? AND chatId=?', [
            'stale',
            f.store.backendId,
            created.body.chat.id,
        ]);
        expect((await call()).body).toEqual({ state: 'missing' });
        worker.db.run('UPDATE chat_links SET folderId=? WHERE backendId=? AND chatId=?', [
            f.folder.id,
            f.store.backendId,
            created.body.chat.id,
        ]);
    } finally {
        renameSync(hidden, ready.workspace.path);
    }
    expect((await call()).body.state).toBe('ready');
    f.gate.release('missing status gate');
});
