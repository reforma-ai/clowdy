import { afterAll, afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { BackendTaskClient, workerStoreFor } from '../src/backend/client';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { installShim } from '../src/cli/shim';
import { taskHandlers } from '../src/commands/task';
import { ToolBridge } from '../src/engine/acp/bridge';
import { backendTaskTools } from '../src/runs/backend-task-tools';
import { cleanTempDirs, startHarness, tempDir } from './helpers';

import type { BackendTask, BackendTaskBoard, BackendTaskDetail, Run } from '@clowdy/protocol';
import type { Services } from '../src/commands/context';
import type { ToolDefinition } from '../src/engine/types';
import type { Harness } from './helpers';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
afterAll(cleanTempDirs);

/** One disposable backend with two members of one team, an outsider in another team, and a machine owned by the first member. */
async function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-tasks-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = new BackendStore(directory);
    cleanup.push(() => store.close());
    const { admin, client: alice, user: aliceUser, team: personal } = store.bootstrap()!;
    const server = startBackend(store);
    cleanup.push(() => server.stop(true));
    const url = `http://127.0.0.1:${server.port}`;
    const call = async (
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
        return { status: response.status, body: await response.json() };
    };
    const bob = store.createUser(admin.principal, 'Bob');
    const eve = store.createUser(admin.principal, 'Eve');
    const team = store.createTeam(admin.principal, 'Engineering');
    store.setMembership(admin.principal, team.id, aliceUser.id, 'admin');
    store.setMembership(admin.principal, team.id, bob.user.id, 'member');
    const evesTeam = store.createTeam(admin.principal, 'Elsewhere');
    store.setMembership(admin.principal, evesTeam.id, eve.user.id, 'admin');
    const space = store.createSpace(alice.principal, team.id, 'Clowdy');
    const other = store.createSpace(alice.principal, personal.id, 'Private');
    const machines = new BackendMachines(store);
    const pairing = machines.createPairing(admin.principal, aliceUser.id);
    const machine = machines.pair({
        code: pairing.code,
        machineKey: 'laptop-key',
        name: 'Laptop',
        platform: 'linux',
        arch: 'x64',
    });
    /** Claims name a chat of the Space pinned to the machine: these stand for chats routed there (Stage 5 makes real ones). */
    const pin = (...chatIds: string[]) => {
        for (const chatId of chatIds)
            store.db.run(
                `INSERT INTO chats (id, spaceId, machineId, visibility, creatorUserId, title, workspace, state, createdAt, updatedAt)
                VALUES (?,?,?,'team',?,'Chat','{"mode":"root"}','ready',0,0)`,
                [chatId, space.id, machine.machine.id, aliceUser.id]
            );
    };
    return { store, machines, admin, url, call, alice, aliceUser, bob, eve, team, space, other, machine, pin };
}

const run = (chatId: string, runId = `run_${chatId}`) => ({ id: runId, chatId, projectId: 'prj_local' }) as Run;
const tool = (tools: ToolDefinition[], name: string) => tools.find(item => item.name === name) as ToolDefinition;
const signal = new AbortController().signal;

test('two clients share one task board, Spaces stay isolated, and assignees are eligible team members', async () => {
    const { call, alice, bob, eve, space, other, aliceUser, admin, store, team } = await fixture();
    const created = await call(alice.token, 'POST', `spaces/${space.id}/tasks`, {
        title: '  Ship backend tasks ',
        labels: ['backend'],
        references: [{ folderId: 'app', path: './src/backend' }],
    });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({
        key: 'CLO-1',
        title: 'Ship backend tasks',
        revision: 1,
        assigneeUserId: null,
    });
    expect(created.body.createdBy).toEqual({ kind: 'user', userId: aliceUser.id });
    expect(created.body.references).toEqual([{ folderId: 'app', path: 'src/backend' }]);

    // Bob, a second client, sees the same row and assigns it to Alice.
    const board = (await call(bob.credential.token, 'GET', `spaces/${space.id}/tasks`)).body as BackendTaskBoard;
    expect(board.tasks.map(task => task.id)).toEqual([created.body.id]);
    const before = board.revision;
    const assigned = await call(bob.credential.token, 'PATCH', `spaces/${space.id}/tasks/CLO-1`, {
        assigneeUserId: aliceUser.id,
        status: 'In progress',
    });
    expect(assigned.body).toMatchObject({ assigneeUserId: aliceUser.id, revision: 2 });
    const seen = (await call(alice.token, 'GET', `spaces/${space.id}/tasks`)).body as BackendTaskBoard;
    expect(seen.revision).toBeGreaterThan(before);
    expect(seen.tasks[0]).toMatchObject({ assigneeUserId: aliceUser.id, statusId: assigned.body.statusId });
    expect(
        (await call(alice.token, 'GET', `spaces/${space.id}/assignees`)).body.map((user: { name: string }) => user.name)
    ).toEqual(['Bob', 'Local user']);

    // Eve is no member: no assignment, no access to the Space.
    expect(
        (await call(alice.token, 'PATCH', `spaces/${space.id}/tasks/CLO-1`, { assigneeUserId: eve.user.id })).status
    ).toBe(400);
    expect((await call(eve.credential.token, 'GET', `spaces/${space.id}/tasks`)).status).toBe(403);
    expect((await call(bob.credential.token, 'GET', `spaces/${other.id}/tasks`)).status).toBe(403);
    // A task of one Space is not reachable through another Space, by id or by key.
    await call(alice.token, 'POST', `spaces/${other.id}/tasks`, { title: 'Private' });
    expect((await call(alice.token, 'GET', `spaces/${other.id}/tasks/${created.body.id}`)).status).toBe(404);
    expect((await call(alice.token, 'GET', `spaces/${other.id}/tasks/CLO-1`)).status).toBe(404);
    expect((await call(bob.credential.token, 'GET', 'spaces')).body.map((item: { id: string }) => item.id)).toEqual([
        space.id,
    ]);

    // Removing Bob from the team revokes his access and his eligibility.
    store.setMembership(admin.principal, team.id, bob.user.id, null);
    expect((await call(bob.credential.token, 'GET', `spaces/${space.id}/tasks`)).status).toBe(403);
    expect(
        (await call(alice.token, 'PATCH', `spaces/${space.id}/tasks/CLO-1`, { assigneeUserId: bob.user.id })).status
    ).toBe(400);
});

test('graph rules hold on the backend: no cycles, no self parent, depth limit', async () => {
    const { call, alice, space } = await fixture();
    const make = async (title: string, extra = {}) =>
        (await call(alice.token, 'POST', `spaces/${space.id}/tasks`, { title, ...extra })).body as BackendTask;
    const a = await make('A');
    const b = await make('B', { dependsOn: [a.key] });
    expect(b.dependsOn).toEqual([a.id]);
    expect((await call(alice.token, 'PATCH', `spaces/${space.id}/tasks/${a.key}`, { dependsOn: [b.key] })).status).toBe(
        400
    );
    expect((await call(alice.token, 'PATCH', `spaces/${space.id}/tasks/${a.key}`, { parent: a.key })).status).toBe(400);
    let parent = a;
    for (let level = 2; level <= 8; level++) parent = await make(`L${level}`, { parent: parent.key });
    expect(
        (await call(alice.token, 'POST', `spaces/${space.id}/tasks`, { title: 'Too deep', parent: parent.key })).status
    ).toBe(400);
    const done = await call(alice.token, 'PATCH', `spaces/${space.id}/tasks/${b.key}`, { status: 'done' });
    expect(done.body.closedAt).toBeNumber();
});

test('a granted worker reads and writes the same rows through the agent task tools, with machine-qualified locations', async () => {
    const { call, alice, bob, space, machine, admin, store, url, machines } = await fixture();
    const link = { projectId: 'prj_local', url, token: machine.credential.token, spaceId: space.id };
    const tools = backendTaskTools(
        new BackendTaskClient(link, { chatId: 'cht_1', runId: 'run_1' }),
        run('cht_1', 'run_1')
    );
    // Without a grant the machine has no access to the Space.
    await expect(tool(tools, 'task_list').execute({}, signal)).rejects.toThrow('refused');
    machines.setSpaceGrant(admin.principal, machine.machine.id, space.id, true);

    const created = (await tool(tools, 'task_create').execute({ title: 'From agent', assignee: 'Bob' }, signal)) as {
        task: { key: string; assignee: { id: string } };
    };
    expect(created.task.assignee.id).toBe(bob.user.id);
    await tool(tools, 'task_update').execute(
        { taskId: created.task.key, addLabels: ['Blocked'], status: 'review' },
        signal
    );
    await tool(tools, 'task_comment').execute({ taskId: created.task.key, body: 'Checked' }, signal);
    const location = (await tool(tools, 'task_location_add').execute(
        { taskId: created.task.key, path: '/tmp/checkout', prUrl: 'https://github.com/o/r/pull/1' },
        signal
    )) as { location: { machineId: string; backendId: string; chatId: string; runId: string } };
    expect(location.location).toMatchObject({
        machineId: machine.machine.id,
        chatId: 'cht_1',
        runId: 'run_1',
        backendId: store.backendId,
    });

    // A member's client reads exactly what the agent wrote.
    const detail = (await call(alice.token, 'GET', `spaces/${space.id}/tasks/${created.task.key}`))
        .body as BackendTaskDetail;
    expect(detail.task.createdBy).toEqual({
        kind: 'agent',
        machineId: machine.machine.id,
        ownerUserId: machine.machine.ownerUserId,
        chatId: 'cht_1',
        runId: 'run_1',
    });
    expect(detail.comments.map(comment => comment.body)).toEqual(['Checked']);
    expect(detail.task.locations).toHaveLength(1);
    const board = (await call(alice.token, 'GET', `spaces/${space.id}/tasks`)).body as BackendTaskBoard;
    expect(board.labels.map(label => label.name)).toEqual(['Blocked']);
    expect(board.statuses.find(status => status.id === detail.task.statusId)?.category).toBe('review');

    // The worker cannot do administrative or client-only work, and revocation takes effect at once.
    expect((await call(machine.credential.token, 'GET', 'spaces')).status).toBe(403);
    expect((await call(machine.credential.token, 'POST', 'users', { name: 'X' })).status).toBe(403);
    machines.setSpaceGrant(admin.principal, machine.machine.id, space.id, false);
    await expect(tool(tools, 'task_get').execute({ taskId: created.task.key }, signal)).rejects.toThrow();
});

test('claims are atomic under contention and carry an explicit pending, accepted or failed state', async () => {
    const { call, alice, space, machine, admin, store, machines, pin } = await fixture();
    machines.setSpaceGrant(admin.principal, machine.machine.id, space.id, true);
    pin(...Array.from({ length: 12 }, (_, index) => `cht_${index}`), 'cht_next');
    const task = (await call(alice.token, 'POST', `spaces/${space.id}/tasks`, { title: 'Contended' }))
        .body as BackendTask;
    const claim = (chat: string) =>
        call(machine.credential.token, 'POST', `spaces/${space.id}/tasks/${task.key}/claims`, undefined, {
            'x-clowdy-chat': chat,
        });
    const results = await Promise.all(Array.from({ length: 12 }, (_, index) => claim(`cht_${index}`)));
    const winners = results.filter(result => result.status === 200);
    expect(winners).toHaveLength(1);
    expect(results.filter(result => result.status === 409)).toHaveLength(11);
    const won = winners[0].body;
    expect(won).toMatchObject({ state: 'pending', backendId: store.backendId, machineId: machine.machine.id });
    // The same execution gets its claim back; members cannot claim for a machine.
    expect((await claim(won.chatId)).body.id).toBe(won.id);
    expect((await call(alice.token, 'POST', `spaces/${space.id}/tasks/${task.key}/claims`)).status).toBe(403);

    const settle = (body: unknown) =>
        call(machine.credential.token, 'POST', `spaces/${space.id}/claims/${won.id}`, body, {
            'x-clowdy-chat': won.chatId,
        });
    expect((await settle({ state: 'failed' })).status).toBe(400);
    expect((await settle({ state: 'failed', reason: 'Worker crashed before start' })).body).toMatchObject({
        state: 'failed',
        reason: 'Worker crashed before start',
    });
    expect((await settle({ state: 'accepted' })).status).toBe(409);
    // A failed claim frees the task for the next claim; a chat not pinned to this machine cannot claim.
    expect((await claim('cht_elsewhere')).status).toBe(403);
    expect((await claim('cht_next')).status).toBe(200);
    // A closed task cannot be claimed.
    const done = (await call(alice.token, 'POST', `spaces/${space.id}/tasks`, { title: 'Closed', status: 'done' }))
        .body as BackendTask;
    expect(
        (
            await call(machine.credential.token, 'POST', `spaces/${space.id}/tasks/${done.key}/claims`, undefined, {
                'x-clowdy-chat': 'cht_1',
            })
        ).status
    ).toBe(409);

    // A second database connection sees the same one-live-claim rule (another process on the same backend directory).
    const second = new BackendStore(store.db.filename.replace(/\/backend\.sqlite$/, ''));
    try {
        expect(() =>
            second.db.run(
                "INSERT INTO task_claims VALUES ('clm_x', ?, ?, 'cht_x', NULL, '{}', 'pending', NULL, 0, 0)",
                [task.id, machine.machine.id]
            )
        ).toThrow();
    } finally {
        second.close();
    }
});

test('malformed paths and execution headers are 400s, and a revoked machine does not keep tasks claimed', async () => {
    const { call, alice, space, machine, admin, machines, pin } = await fixture();
    machines.setSpaceGrant(admin.principal, machine.machine.id, space.id, true);
    pin('cht_1', 'cht_2');
    expect((await call(alice.token, 'GET', `spaces/${space.id}/tasks/%E0%A4%A`)).status).toBe(400);
    const task = (await call(alice.token, 'POST', `spaces/${space.id}/tasks`, { title: 'Held' })).body as BackendTask;
    const claim = (chat: string) =>
        call(machine.credential.token, 'POST', `spaces/${space.id}/tasks/${task.key}/claims`, undefined, {
            'x-clowdy-chat': chat,
        });
    expect((await claim('x'.repeat(201))).status).toBe(400);
    expect((await claim('cht_1')).status).toBe(200);
    machines.setSpaceGrant(admin.principal, machine.machine.id, space.id, false);
    machines.setSpaceGrant(admin.principal, machine.machine.id, space.id, true);
    // The revoked machine's claim is released, so another chat can take the task.
    const detail = (await call(alice.token, 'GET', `spaces/${space.id}/tasks/${task.key}`)).body as BackendTaskDetail;
    expect(detail.task.claim).toBeNull();
    expect((await claim('cht_2')).status).toBe(200);
});

test('concurrent assignment with an expected revision lets exactly one writer win', async () => {
    const { call, alice, bob, aliceUser, space } = await fixture();
    const task = (await call(alice.token, 'POST', `spaces/${space.id}/tasks`, { title: 'Assign me' }))
        .body as BackendTask;
    const results = await Promise.all([
        call(alice.token, 'PATCH', `spaces/${space.id}/tasks/${task.key}`, {
            assigneeUserId: aliceUser.id,
            expectedRevision: 1,
        }),
        call(bob.credential.token, 'PATCH', `spaces/${space.id}/tasks/${task.key}`, {
            assigneeUserId: bob.user.id,
            expectedRevision: 1,
        }),
    ]);
    expect(results.map(result => result.status).sort()).toEqual([200, 409]);
});

test('the real clowdy CLI drives the backend task tools through the tool bridge', async () => {
    const { call, alice, space, machine, admin, store, url, machines, pin } = await fixture();
    machines.setSpaceGrant(admin.principal, machine.machine.id, space.id, true);
    pin('cht_cli');
    const link = { projectId: 'prj_local', url, token: machine.credential.token, spaceId: space.id };
    const bridge = new ToolBridge();
    cleanup.push(() => bridge.stop());
    const access = bridge.register(
        backendTaskTools(
            new BackendTaskClient(link, { chatId: 'cht_cli', runId: 'run_cli' }),
            run('cht_cli', 'run_cli')
        ),
        new AbortController().signal
    );
    const shim = installShim(tempDir());
    const env = {
        PATH: `${shim.dir}${delimiter}${process.env.PATH}`,
        HOME: process.env.HOME,
        CLOWDY_CLI_URL: access.cli?.url,
        CLOWDY_CLI_AUTH: access.cli?.auth,
    };
    const cli = async (...args: string[]) => {
        const child = Bun.spawn(['clowdy', ...args], { env, stdout: 'pipe', stderr: 'pipe' });
        const [stdout, stderr, code] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
        ]);
        return { code, stdout, stderr };
    };
    const created = await cli('task', 'create', '--title', 'Made by the CLI');
    expect(created.code).toBe(0);
    const key = JSON.parse(created.stdout).task.key;
    expect((await cli('task', 'claim', key)).code).toBe(0);
    const board = (await call(alice.token, 'GET', `spaces/${space.id}/tasks`)).body as BackendTaskBoard;
    expect(board.tasks.find(task => task.key === key)?.claim).toMatchObject({ state: 'accepted', chatId: 'cht_cli' });
    expect((await cli('task', 'release', key)).code).toBe(0);
    const released = (await call(alice.token, 'GET', `spaces/${space.id}/tasks/${key}`)).body as BackendTaskDetail;
    expect(released.task.claim).toBeNull();
});

test('the execution daemon refuses local task commands for a project linked to a backend', async () => {
    const harness: Harness = await startHarness();
    cleanup.push(() => harness.stop());
    // The daemon's own worker store: a membership and a link, as the worker CLI writes them.
    const worker = workerStoreFor(harness.config.dataDir);
    worker.saveMembership({ backendId: 'b', url: 'http://127.0.0.1:9', machineId: 'm', token: 't', ca: null });
    worker.link(harness.personal.id, 'b', 's');
    const services = harness.daemon.services as Services;
    expect(() =>
        taskHandlers['task.create'](services, {
            type: 'task.create',
            projectId: harness.personal.id,
            title: 'Local',
        } as never)
    ).toThrow("This space's tasks live on its collaboration backend");
    // An unlinked project keeps its local tasks.
    worker.unlink(harness.personal.id);
    expect(
        taskHandlers['task.create'](services, {
            type: 'task.create',
            projectId: harness.personal.id,
            title: 'Local',
        } as never)
    ).toMatchObject({ task: { title: 'Local' } });
});
