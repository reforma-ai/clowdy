import { Database } from 'bun:sqlite';
import { afterAll, afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { memberActor } from '../src/actor';
import { BackendTaskClient, workerStoreFor } from '../src/backend/client';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { installShim } from '../src/cli/shim';
import { executeCommand } from '../src/commands';
import { listChatPullRequestLinks } from '../src/db/chatPullRequests';
import { insertWorkspace } from '../src/db/workspaces';
import { createChat } from '../src/domain/chats';
import { projectSnapshot } from '../src/domain/snapshots';
import { ToolBridge } from '../src/engine/acp/bridge';
import { backendTaskTools } from '../src/runs/backend-task-tools';
import { toolsFor } from '../src/runs/tools';
import { cleanTempDirs, startHarness, tempDir, toolDeps, waitFor } from './helpers';

import type {
    BackendTask,
    BackendTaskBoard,
    BackendTaskDetail,
    ClowdyEvent,
    CommandResult,
    ProjectSnapshot,
    Run,
} from '@clowdy/protocol';
import type { BackendAttachmentQuotaOptions } from '../src/backend/attachmentQuota';
import type { Services } from '../src/commands/context';
import type { ToolDefinition } from '../src/engine/types';
import type { Harness } from './helpers';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
afterAll(cleanTempDirs);
/** One disposable backend with two members of one team, an outsider in another team, and a machine owned by the first member. */
async function fixture(attachmentQuota?: BackendAttachmentQuotaOptions) {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-tasks-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(directory, { attachmentQuota });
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
    const bob = await store.db.write(async tx => store.createUser(tx, admin.principal, 'Bob'));
    const eve = await store.db.write(async tx => store.createUser(tx, admin.principal, 'Eve'));
    const team = await store.db.write(async tx => store.createTeam(tx, admin.principal, 'Engineering'));
    await store.db.write(async tx => store.setMembership(tx, admin.principal, team.id, aliceUser.id, 'admin'));
    await store.db.write(async tx => store.setMembership(tx, admin.principal, team.id, bob.user.id, 'member'));
    const evesTeam = await store.db.write(async tx => store.createTeam(tx, admin.principal, 'Elsewhere'));
    await store.db.write(async tx => store.setMembership(tx, admin.principal, evesTeam.id, eve.user.id, 'admin'));
    const space = await store.db.write(async tx => store.createSpace(tx, alice.principal, team.id, 'Clowdy'));
    const other = await store.db.write(async tx => store.createSpace(tx, alice.principal, personal.id, 'Private'));
    const evesSpace = await store.db.write(async tx =>
        store.createSpace(tx, eve.credential.principal, evesTeam.id, 'Elsewhere')
    );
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
    /** Claims name a native chat of the Space pinned to the machine (`machine_chats`). */
    const pin = (...chatIds: string[]) => {
        for (const chatId of chatIds)
            raw.run(
                `INSERT INTO machine_chats (id, spaceId, machineId, projectId, ownerUserId, createdAt, updatedAt)
                VALUES (?,?,?,'',?,0,0)`,
                [chatId, space.id, machine.machine.id, aliceUser.id]
            );
    };
    return {
        raw,
        store,
        machines,
        admin,
        url,
        call,
        alice,
        aliceUser,
        bob,
        eve,
        team,
        space,
        other,
        evesSpace,
        machine,
        pin,
    };
}
const run = (chatId: string, runId = `run_${chatId}`) => ({ id: runId, chatId, projectId: 'prj_local' }) as Run;
const tool = (tools: ToolDefinition[], name: string) => tools.find(item => item.name === name) as ToolDefinition;
const signal = new AbortController().signal;
test('two clients share one task board, Spaces stay isolated, and assignees are eligible team members', async () => {
    const { call, alice, bob, eve, space, other, aliceUser, admin, store, team } = await fixture();
    const created = await call(alice.token, 'POST', `spaces/${space.id}/tasks`, {
        title: '  Ship backend tasks ',
        labels: ['backend'],
        references: [
            { folderId: 'app', path: './src/backend' },
            { kind: 'url', url: ' https://EXAMPLE.com:443/build ', title: ' Build ' },
        ],
    });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({
        key: 'CLO-1',
        title: 'Ship backend tasks',
        revision: 1,
        assigneeUserId: null,
    });
    expect(created.body.createdBy).toEqual({ kind: 'user', userId: aliceUser.id });
    expect(created.body.references).toEqual([
        { folderId: 'app', path: 'src/backend' },
        { kind: 'url', url: 'https://example.com/build', title: 'Build' },
    ]);
    // Bob, a second client, sees the same row and assigns it to Alice.
    const board = (await call(bob.credential.token, 'GET', `spaces/${space.id}/tasks`)).body as BackendTaskBoard;
    expect(board.tasks.map(task => task.id)).toEqual([created.body.id]);
    expect(board.tasks[0].references).toEqual(created.body.references);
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
    await store.db.write(async tx => store.setMembership(tx, admin.principal, team.id, bob.user.id, null));
    expect((await call(bob.credential.token, 'GET', `spaces/${space.id}/tasks`)).status).toBe(403);
    expect(
        (await call(alice.token, 'PATCH', `spaces/${space.id}/tasks/CLO-1`, { assigneeUserId: bob.user.id })).status
    ).toBe(400);
    const removed = (await call(alice.token, 'GET', `spaces/${space.id}/revision`)).body.revision;
    await store.db.write(async tx => store.setMembership(tx, admin.principal, team.id, bob.user.id, 'member'));
    expect((await call(alice.token, 'GET', `spaces/${space.id}/revision`)).body.revision).toBeGreaterThan(removed);
    expect(
        (await call(alice.token, 'PATCH', `spaces/${space.id}/tasks/CLO-1`, { assigneeUserId: null })).body
            .assigneeUserId
    ).toBeNull();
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
test('an owner worker reads and writes the same rows through the agent task tools, with machine-qualified locations', async () => {
    const { call, alice, bob, space, evesSpace, machine, admin, store, url, machines } = await fixture();
    const link = { projectId: 'prj_local', url, token: machine.credential.token, spaceId: space.id };
    const tools = backendTaskTools(
        new BackendTaskClient(link, { chatId: 'cht_1', runId: 'run_1' }),
        run('cht_1', 'run_1')
    );
    // A worker cannot reach a Space its owner cannot access.
    const foreignTools = backendTaskTools(
        new BackendTaskClient({ ...link, spaceId: evesSpace.id }, { chatId: 'cht_1', runId: 'run_1' }),
        run('cht_1', 'run_1')
    );
    await expect(tool(foreignTools, 'task_list').execute({}, signal)).rejects.toThrow('refused');
    const created = (await tool(tools, 'task_create').execute({ title: 'From agent', assignee: 'Bob' }, signal)) as {
        task: {
            key: string;
            assignee: {
                id: string;
            };
        };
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
    )) as {
        location: {
            machineId: string;
            backendId: string;
            chatId: string;
            runId: string;
        };
    };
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
    await store.db.write(async tx => machines.revoke(tx, admin.principal, machine.machine.id));
    await expect(tool(tools, 'task_get').execute({ taskId: created.task.key }, signal)).rejects.toThrow();
});
test('claims are atomic under contention and carry an explicit pending, accepted or failed state', async () => {
    const { call, alice, space, machine, store, pin } = await fixture();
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
    const second = new Database(join(store.directory, 'backend.sqlite'));
    try {
        expect(() =>
            second.run("INSERT INTO task_claims VALUES ('clm_x', ?, ?, 'cht_x', NULL, '{}', 'pending', NULL, 0, 0)", [
                task.id,
                machine.machine.id,
            ])
        ).toThrow();
    } finally {
        second.close();
    }
});
test('malformed paths and execution headers are 400s, and a revoked machine does not keep tasks claimed', async () => {
    const { call, alice, aliceUser, space, machine, admin, machines, pin, store } = await fixture();
    pin('cht_1', 'cht_2');
    expect((await call(alice.token, 'GET', `spaces/${space.id}/tasks/%E0%A4%A`)).status).toBe(400);
    const task = (await call(alice.token, 'POST', `spaces/${space.id}/tasks`, { title: 'Held' })).body as BackendTask;
    const claim = (token: string, chat: string) =>
        call(token, 'POST', `spaces/${space.id}/tasks/${task.key}/claims`, undefined, {
            'x-clowdy-chat': chat,
        });
    expect((await claim(machine.credential.token, 'x'.repeat(201))).status).toBe(400);
    expect((await claim(machine.credential.token, 'cht_1')).status).toBe(200);
    await store.db.write(async tx => machines.revoke(tx, admin.principal, machine.machine.id));
    // The revoked machine's claim is released, so another chat can take the task once re-paired.
    const detail = (await call(alice.token, 'GET', `spaces/${space.id}/tasks/${task.key}`)).body as BackendTaskDetail;
    expect(detail.task.claim).toBeNull();
    const repaired = await store.db.write(async tx =>
        machines.pair(tx, {
            code: (await machines.createPairing(tx, admin.principal, aliceUser.id)).code,
            machineKey: 'laptop-key',
            name: 'Laptop',
            platform: 'linux',
            arch: 'x64',
        })
    );
    expect((await claim(repaired.credential.token, 'cht_2')).status).toBe(200);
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
    const { call, alice, space, machine, url, pin } = await fixture();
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
    const created = await cli(
        'task',
        'create',
        '--title',
        'Made by the CLI',
        '--references',
        '[CLI build](https://example.com/build)'
    );
    expect(created.code).toBe(0);
    const key = JSON.parse(created.stdout).task.key;
    expect((await cli('task', 'claim', key)).code).toBe(0);
    const board = (await call(alice.token, 'GET', `spaces/${space.id}/tasks`)).body as BackendTaskBoard;
    expect(board.tasks.find(task => task.key === key)?.claim).toMatchObject({ state: 'accepted', chatId: 'cht_cli' });
    expect(board.tasks.find(task => task.key === key)?.references).toEqual([
        { kind: 'url', url: 'https://example.com/build', title: 'CLI build' },
    ]);
    expect(
        (
            await cli(
                'task',
                'update',
                key,
                '--add-references',
                'https://example.com/docs',
                '--remove-references',
                '[CLI build](https://example.com/build)'
            )
        ).code
    ).toBe(0);
    expect((await cli('task', 'release', key)).code).toBe(0);
    const released = (await call(alice.token, 'GET', `spaces/${space.id}/tasks/${key}`)).body as BackendTaskDetail;
    expect(released.task.claim).toBeNull();
    expect(released.task.references).toEqual([{ kind: 'url', url: 'https://example.com/docs' }]);
});
test('the execution daemon refuses local task commands for linked and unlinked projects', async () => {
    const harness: Harness = await startHarness();
    cleanup.push(() => harness.stop());
    // The daemon's own worker store: a membership and a link, as the worker CLI writes them.
    const worker = workerStoreFor(harness.config.dataDir);
    worker.saveMembership({ backendId: 'b', url: 'http://127.0.0.1:9', machineId: 'm', token: 't', ca: null });
    worker.link(harness.personal.id, 'b', 's');
    const services = harness.daemon.services as Services;
    const create = () =>
        executeCommand(services, {
            type: 'task.create',
            requestId: crypto.randomUUID(),
            projectId: harness.personal.id,
            title: 'Local',
        } as never);
    expect(create()).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    worker.unlink(harness.personal.id);
    expect(create()).toMatchObject({ ok: false, error: { code: 'unavailable' } });
});
test('archive takes closed batches off the board, refuses open or claimed ones, pages the archive and restores a batch', async () => {
    const { call, alice, space, machine, pin } = await fixture();
    const path = (rest = '') => `spaces/${space.id}/${rest}`;
    const make = async (title: string, extra = {}) =>
        (await call(alice.token, 'POST', path('tasks'), { title, ...extra })).body as BackendTask;
    const epic = await make('Epic');
    const stage = await make('Stage', { parent: epic.key, status: 'done' });
    expect((await call(alice.token, 'POST', path(`tasks/${epic.key}/archive`), {})).status).toBe(400);
    // A claim held by a chat refuses the archive, cancel or not.
    pin('cht_a', 'cht_b');
    const header = (chat: string) => ({ 'x-clowdy-chat': chat });
    expect(
        (await call(machine.credential.token, 'POST', path(`tasks/${stage.key}/claims`), undefined, header('cht_a')))
            .status
    ).toBe(409);
    const claimed = await make('Claimed');
    await call(machine.credential.token, 'POST', path(`tasks/${claimed.key}/claims`), undefined, header('cht_a'));
    expect((await call(alice.token, 'POST', path(`tasks/${claimed.key}/archive`), { cancel: true })).status).toBe(409);
    // Another chat on the same machine is refused too; the claiming chat archives and its claim is released.
    expect(
        (
            await call(
                machine.credential.token,
                'POST',
                path(`tasks/${claimed.key}/archive`),
                { cancel: true },
                header('cht_b')
            )
        ).status
    ).toBe(409);
    const own = await call(
        machine.credential.token,
        'POST',
        path(`tasks/${claimed.key}/archive`),
        { cancel: true },
        header('cht_a')
    );
    expect(own.status).toBe(200);
    expect(own.body.task.claim).toBeNull();
    const archived = await call(alice.token, 'POST', path(`tasks/${epic.key}/archive`), { cancel: true });
    expect(archived.body.archived).toEqual([epic.id, stage.id]);
    expect(archived.body.canceled).toEqual([epic.id]);
    const board = (await call(alice.token, 'GET', path('tasks'))).body as BackendTaskBoard;
    expect(board.tasks).toEqual([]);
    expect((await call(alice.token, 'GET', path(`tasks/${stage.key}`))).body.task.archivedAt).toBe(
        archived.body.task.archivedAt
    );
    // New work, links and children are refused on archived tasks.
    expect((await call(alice.token, 'POST', path('tasks'), { title: 'Under', parent: epic.key })).status).toBe(400);
    expect(
        (await call(machine.credential.token, 'POST', path(`tasks/${epic.key}/claims`), undefined, header('cht_b')))
            .status
    ).toBe(409);
    expect(
        (await call(machine.credential.token, 'POST', path(`tasks/${epic.key}/local-chats`), {}, header('cht_a')))
            .status
    ).toBe(400);
    // The archive pages latest batch first; a cursor continues it.
    const first = await call(alice.token, 'GET', path('archive?limit=2'));
    expect(first.body.tasks.map((task: BackendTask) => task.key)).toEqual([epic.key, stage.key]);
    const second = await call(alice.token, 'GET', path(`archive?limit=2&after=${first.body.nextCursor}`));
    expect(second.body).toMatchObject({ nextCursor: null });
    expect(second.body.tasks.map((task: BackendTask) => task.key)).toEqual([claimed.key]);
    expect((await call(alice.token, 'GET', path('archive?after=bad'))).status).toBe(400);
    // The child cannot come back before its parent; the parent brings the whole batch.
    expect((await call(alice.token, 'POST', path(`tasks/${stage.key}/unarchive`))).status).toBe(400);
    const restored = await call(alice.token, 'POST', path(`tasks/${epic.key}/unarchive`));
    expect(restored.body.restored).toEqual([epic.id, stage.id]);
    // Every step names who made it, down to the worker's chat.
    await call(machine.credential.token, 'POST', path(`tasks/${claimed.key}/unarchive`), undefined, header('cht_b'));
    const { events } = (await call(alice.token, 'GET', path(`tasks/${claimed.key}`))).body as BackendTaskDetail;
    expect(events!.map(event => [event.kind, event.actor.kind === 'agent' ? event.actor.chatId : 'user'])).toEqual([
        ['created', 'user'],
        ['edited', 'cht_a'],
        ['archived', 'cht_a'],
        ['restored', 'cht_b'],
    ]);
    await call(alice.token, 'POST', path(`tasks/${claimed.key}/archive`), {});
    // Archiving and restoring change the task, so a stale expectedRevision no longer applies.
    expect(restored.body.task.revision).toBeGreaterThan(archived.body.task.revision);
    expect(archived.body.task.revision).toBeGreaterThan(epic.revision);
    expect(
        ((await call(alice.token, 'GET', path('tasks'))).body as BackendTaskBoard).tasks.map(task => task.key)
    ).toEqual([epic.key, stage.key]);
});
test('delete, comment edit and delete, labels and chat task lists keep their rules', async () => {
    const { call, alice, bob, space, machine, pin } = await fixture();
    const path = (rest = '') => `spaces/${space.id}/${rest}`;
    pin('cht_a');
    const make = async (title: string, extra = {}) =>
        (await call(alice.token, 'POST', path('tasks'), { title, ...extra })).body as BackendTask;
    const top = await make('Top');
    const middle = await make('Middle', { parent: top.key, labels: ['ui'] });
    const child = await make('Child', { parent: middle.key });
    const dependent = await make('Dependent', { dependsOn: [middle.key] });
    await call(
        machine.credential.token,
        'POST',
        path(`tasks/${middle.key}/local-chats`),
        {},
        { 'x-clowdy-chat': 'cht_a' }
    );
    const comment = (
        await call(bob.credential.token, 'POST', path(`tasks/${middle.key}/comments`), { body: 'Bob says' })
    ).body;
    // Only the author edits; the author or a team admin deletes; Bob is a member, Alice an admin.
    expect(
        (await call(alice.token, 'PATCH', path(`tasks/${middle.key}/comments/${comment.id}`), { body: 'x' })).status
    ).toBe(403);
    const edited = await call(bob.credential.token, 'PATCH', path(`tasks/${middle.key}/comments/${comment.id}`), {
        body: 'Bob edits',
    });
    const editedAt = edited.body.editedAt;
    expect(edited.body).toMatchObject({ body: 'Bob edits', editedAt: expect.any(Number) });
    // Saving the same body again changes nothing and still reports the earlier edit.
    const again = await call(bob.credential.token, 'PATCH', path(`tasks/${middle.key}/comments/${comment.id}`), {
        body: 'Bob edits',
    });
    expect(again.body.editedAt).toBe(editedAt);
    const alices = (await call(alice.token, 'POST', path(`tasks/${middle.key}/comments`), { body: 'Alice says' })).body;
    expect((await call(bob.credential.token, 'DELETE', path(`tasks/${middle.key}/comments/${alices.id}`))).status).toBe(
        403
    );
    expect((await call(alice.token, 'DELETE', path(`tasks/${middle.key}/comments/${comment.id}`))).status).toBe(200);
    const comments = (await call(alice.token, 'GET', path(`tasks/${middle.key}`))).body.comments;
    expect(comments.map((item: { body: string }) => item.body)).toEqual(['Alice says']);
    // Labels: unique names, palette colors, deletion takes them off tasks; workers cannot curate labels.
    const label = (await call(alice.token, 'POST', path('labels'), { name: 'Backend' })).body;
    expect((await call(alice.token, 'POST', path('labels'), { name: 'backend' })).status).toBe(400);
    expect((await call(alice.token, 'PATCH', path(`labels/${label.id}`), { color: '#nope' })).status).toBe(400);
    expect((await call(machine.credential.token, 'POST', path('labels'), { name: 'X' })).status).toBe(403);
    const ui = ((await call(alice.token, 'GET', path('tasks'))).body as BackendTaskBoard).labels.find(
        item => item.name === 'ui'
    )!;
    expect((await call(alice.token, 'PATCH', path(`labels/${ui.id}`), { name: 'Frontend' })).body.name).toBe(
        'Frontend'
    );
    await call(alice.token, 'DELETE', path(`labels/${ui.id}`));
    expect((await call(alice.token, 'GET', path(`tasks/${middle.key}`))).body.task.labelIds).toEqual([]);
    // The chat task list: its owner and its worker machine read it; other members do not.
    expect(
        (await call(alice.token, 'GET', path('chats/cht_a/tasks'))).body.map((task: BackendTask) => task.key)
    ).toEqual([middle.key]);
    expect((await call(bob.credential.token, 'GET', path('chats/cht_a/tasks'))).status).toBe(404);
    expect(
        (
            await call(machine.credential.token, 'GET', path('chats/cht_a/tasks'), undefined, {
                'x-clowdy-chat': 'cht_a',
            })
        ).status
    ).toBe(200);
    // Delete: workers cannot; a claimed task is refused; children move up, dependents lose the dependency, links go.
    expect((await call(machine.credential.token, 'DELETE', path(`tasks/${middle.key}`))).status).toBe(403);
    const claim = (
        await call(machine.credential.token, 'POST', path(`tasks/${middle.key}/claims`), undefined, {
            'x-clowdy-chat': 'cht_a',
        })
    ).body;
    expect((await call(alice.token, 'DELETE', path(`tasks/${middle.key}`))).status).toBe(409);
    await call(
        machine.credential.token,
        'POST',
        path(`claims/${claim.id}`),
        { state: 'released' },
        { 'x-clowdy-chat': 'cht_a' }
    );
    expect((await call(alice.token, 'DELETE', path(`tasks/${middle.key}`))).body).toEqual({ taskId: middle.id });
    expect((await call(alice.token, 'GET', path(`tasks/${middle.key}`))).status).toBe(404);
    expect((await call(alice.token, 'GET', path(`tasks/${child.key}`))).body.task.parentId).toBe(top.id);
    expect((await call(alice.token, 'GET', path(`tasks/${dependent.key}`))).body.task.dependsOn).toEqual([]);
    expect((await call(alice.token, 'GET', path('chats/cht_a/tasks'))).body).toEqual([]);
});
test('agent tools link, archive, restore and move locations through the backend', async () => {
    const { call, alice, space, machine, url, pin } = await fixture();
    pin('cht_t');
    const link = { projectId: 'prj_local', url, token: machine.credential.token, spaceId: space.id };
    const tools = backendTaskTools(
        new BackendTaskClient(link, { chatId: 'cht_t', runId: 'run_t' }),
        run('cht_t', 'run_t')
    );
    const created = (await tool(tools, 'task_create').execute({ title: 'Linked' }, signal)) as {
        task: {
            key: string;
        };
        linked?: boolean;
    };
    expect(created.linked).toBeUndefined();
    const other = (await call(alice.token, 'POST', `spaces/${space.id}/tasks`, { title: 'Other', status: 'done' }))
        .body as BackendTask;
    await tool(tools, 'task_link').execute({ taskId: other.key }, signal);
    const mine = (await tool(tools, 'task_list').execute({ mine: true, all: true }, signal)) as {
        tasks: {
            key: string;
        }[];
    };
    expect(mine.tasks.map(task => task.key)).toEqual([created.task.key, other.key]);
    const location = (await tool(tools, 'task_location_add').execute(
        { taskId: created.task.key, path: '/tmp/a', prUrl: 'https://github.com/o/r/pull/1' },
        signal
    )) as {
        location: {
            id: string;
        };
    };
    const moved = (await tool(tools, 'task_location_update').execute(
        { taskId: created.task.key, locationId: location.location.id, path: '/tmp/b', clearPr: true },
        signal
    )) as {
        location: {
            path: string;
            prUrl?: string;
        };
    };
    expect(moved.location).toMatchObject({ path: '/tmp/b' });
    expect(moved.location.prUrl).toBeUndefined();
    await expect(
        tool(tools, 'task_archive').execute({ taskId: [other.key, created.task.key] }, signal)
    ).rejects.toThrow(`already archived: ${other.key}`);
    const archived = (await tool(tools, 'task_archive').execute(
        { taskId: [created.task.key], cancel: true },
        signal
    )) as {
        archived: string[];
        canceled: string[];
    };
    expect(archived).toEqual({ archived: [created.task.key], canceled: [created.task.key] });
    const page = (await tool(tools, 'task_list').execute({ archived: true }, signal)) as {
        tasks: {
            key: string;
        }[];
    };
    expect(page.tasks.map(task => task.key)).toEqual([created.task.key, other.key]);
    expect(await tool(tools, 'task_unarchive').execute({ taskId: [other.key] }, signal)).toEqual({
        restored: [other.key],
    });
    // A run without a chat gets explicit answers, not a silent local list.
    const stray = backendTaskTools(new BackendTaskClient(link, { runId: 'run_x' }), {
        id: 'run_x',
        projectId: 'prj_local',
    } as Run);
    const strayTask = (await tool(stray, 'task_create').execute({ title: 'Stray' }, signal)) as {
        linked?: boolean;
        reason?: string;
    };
    expect(strayTask.linked).toBe(false);
    await expect(tool(stray, 'task_list').execute({ mine: true }, signal)).rejects.toThrow('This run has no chat');
});
test('a newly added linked project has one task authority and switching keeps both backend boards', async () => {
    const local = await fixture();
    const remote = await fixture();
    const harness = await startHarness();
    cleanup.push(() => harness.stop());
    const worker = workerStoreFor(harness.config.dataDir);
    for (const backend of [local, remote]) {
        worker.saveMembership({
            backendId: backend.store.backendId,
            url: backend.url,
            machineId: backend.machine.machine.id,
            token: backend.machine.credential.token,
            ca: null,
        });
    }
    expect(
        harness.send('project.add', { name: 'Unavailable', backend: { backendId: 'missing', spaceId: 'missing' } })
    ).toMatchObject({ ok: false });
    const { project } = harness.ok('project.add', {
        name: 'Fresh linked Space',
        backend: { backendId: local.store.backendId, spaceId: local.space.id },
    });
    expect(worker.links()).toEqual([
        { projectId: project.id, backendId: local.store.backendId, spaceId: local.space.id },
    ]);
    expect(harness.send('task.create', { projectId: project.id, title: 'Not local' })).toMatchObject({ ok: false });
    expect(
        (await local.call(local.alice.token, 'POST', `spaces/${local.space.id}/tasks`, { title: 'Local backend task' }))
            .status
    ).toBe(200);
    worker.link(project.id, remote.store.backendId, remote.space.id);
    expect(harness.send('task.create', { projectId: project.id, title: 'Still not local' })).toMatchObject({
        ok: false,
    });
    expect(
        (
            await remote.call(remote.alice.token, 'POST', `spaces/${remote.space.id}/tasks`, {
                title: 'Remote backend task',
            })
        ).status
    ).toBe(200);
    const board = async (backend: Awaited<ReturnType<typeof fixture>>) =>
        (await backend.call(backend.alice.token, 'GET', `spaces/${backend.space.id}/tasks`)).body;
    expect(await board(local)).toMatchObject({ tasks: [{ title: 'Local backend task' }] });
    expect(await board(remote)).toMatchObject({ tasks: [{ title: 'Remote backend task' }] });
    expect(harness.store.db.query('SELECT count(*) AS count FROM tasks WHERE project_id=?').get(project.id)).toEqual({
        count: 0,
    });
});
test('priority and estimate persist on the backend and null clears them', async () => {
    const { call, alice, space } = await fixture();
    const base = `spaces/${space.id}/tasks`;
    const created = await call(alice.token, 'POST', base, {
        title: 'Estimate backend work',
        priority: 'urgent',
        estimate: 'xl',
    });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({ priority: 'urgent', estimate: 'xl' });
    const updated = await call(alice.token, 'PATCH', `${base}/${created.body.id}`, {
        priority: 'low',
        estimate: 'xs',
    });
    expect(updated.status).toBe(200);
    expect((await call(alice.token, 'GET', base)).body.tasks[0]).toMatchObject({
        priority: 'low',
        estimate: 'xs',
    });
    const cleared = await call(alice.token, 'PATCH', `${base}/${created.body.id}`, {
        priority: null,
        estimate: null,
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body.priority).toBeUndefined();
    expect(cleared.body.estimate).toBeUndefined();
    expect((await call(alice.token, 'PATCH', `${base}/${created.body.id}`, { priority: 'none' })).status).toBe(400);
});
test('a private chat snapshot and event feed include its backend task links', async () => {
    const { call, alice, bob, space, other, machine, url, store } = await fixture();
    const harness = await startHarness();
    cleanup.push(() => harness.stop());
    const worker = workerStoreFor(harness.config.dataDir);
    const backendId = store.backendId;
    worker.saveMembership({ backendId, url, machineId: machine.machine.id, token: machine.credential.token, ca: null });
    const projectId = harness.personal.id;
    worker.link(projectId, backendId, space.id);
    const chat = createChat(harness.store, { projectId, title: 'Private work' });
    const saved = (await call(alice.token, 'POST', `spaces/${space.id}/tasks`, { title: 'Already linked' }))
        .body as BackendTask;
    worker.recordLocalTask(backendId, space.id, chat.id, saved.id);
    worker.recordLocalTask(backendId, other.id, chat.id, 'tsk_wrong_space');

    const snapshot = async () => {
        const response = await harness.fetch(`/v1/projects/${projectId}/snapshot`);
        expect(response.status).toBe(200);
        return (await response.json()) as ProjectSnapshot;
    };
    const before = await snapshot();
    expect(before.chatTaskLinks).toEqual([{ chatId: chat.id, taskId: saved.id }]);

    const tools = toolsFor(toolDeps(harness.daemon.services), { ...run(chat.id), projectId }, 'default');
    const { task } = (await tool(tools, 'task_create').execute({ title: 'New link' }, signal)) as {
        task: { id: string; key: string };
    };
    const existing = (await call(alice.token, 'POST', `spaces/${space.id}/tasks`, { title: 'Link from the board' }))
        .body as BackendTask;
    await tool(tools, 'task_link').execute({ taskId: existing.key }, signal);
    await tool(tools, 'task_link').execute({ taskId: existing.key }, signal);
    const newLinks = [task.id, existing.id].map(taskId => ({ chatId: chat.id, taskId }));
    const isTaskLink = (event: ClowdyEvent) => event.data.type === 'link.chatTask';
    expect(
        harness
            .published(before.cursor)
            .filter(isTaskLink)
            .map(event => event.data)
    ).toEqual(newLinks.map(link => ({ type: 'link.chatTask', link, present: true })));
    expect((await snapshot()).chatTaskLinks).toEqual([{ chatId: chat.id, taskId: saved.id }, ...newLinks]);

    const teammate = memberActor(backendId, bob.user.id, new Set([projectId]));
    expect(projectSnapshot(harness.store, projectId, teammate, worker).chatTaskLinks).toEqual([]);
    expect(harness.store.eventsAfter(before.cursor, projectId, 100, teammate).filter(isTaskLink)).toEqual([]);
});

test('starting a shared task chat waits on a cache miss and refreshes a cached task without waiting', async () => {
    const { call, alice, space, evesSpace, machine, url, store, raw } = await fixture();
    const path = `spaces/${space.id}/tasks`;
    const task = (await call(alice.token, 'POST', path, { title: 'Cloud task' })).body as BackendTask;
    const taskPath = `${path}/${task.id}`;

    let gate = Promise.withResolvers<void>();
    let arrived = Promise.withResolvers<void>();
    const proxy = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(request) {
            const path = new URL(request.url).pathname;
            if (request.method === 'GET' && path === `/v1/${taskPath}`) {
                arrived.resolve();
                await gate.promise;
            } else if (path.endsWith('/settings/resolved')) {
                await gate.promise;
            }
            // Pass a compressed body through as it is: fetch would unpack it and keep the gzip header.
            return fetch(new Request(`${url}${path}`, request), { decompress: false });
        },
    });
    cleanup.push(() => {
        gate.resolve();
        proxy.stop(true);
    });
    const harness = await startHarness({}, { backendWorker: { rescanMs: 30 } });
    cleanup.push(() => harness.stop());
    const worker = workerStoreFor(harness.config.dataDir);
    const membership = {
        backendId: store.backendId,
        url: `http://127.0.0.1:${proxy.port}`,
        machineId: machine.machine.id,
        token: machine.credential.token,
        ca: null,
    };
    worker.saveMembership(membership);
    const projectId = harness.openRepo('shared-task').id;
    worker.link(projectId, store.backendId, space.id);

    const snapshot = async () =>
        (await (await harness.fetch(`/v1/projects/${projectId}/snapshot`)).json()) as ProjectSnapshot;
    const command = async (fields: Record<string, unknown>, requestId: string = crypto.randomUUID()) => {
        const response = await harness.fetch('/v1/commands', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...fields, requestId }),
        });
        return (await response.json()) as CommandResult;
    };
    const start = (requestId?: string, workspace?: object) =>
        command({ type: 'chat.create', projectId, taskId: task.id, workspace }, requestId);
    const cold = start();
    await arrived.promise;
    expect((await snapshot()).chats).toEqual([]);
    gate.resolve();
    const result = await cold;
    expect(result).toMatchObject({ ok: true, data: { chat: { title: 'Cloud task' } } });
    if (!result.ok) throw new Error('Expected the task chat to exist');
    const { chat } = result.data as { chat: { id: string } };
    expect((await snapshot()).chatTaskLinks).toEqual([{ chatId: chat.id, taskId: task.id }]);
    expect((await call(alice.token, 'PATCH', taskPath, { title: 'Renamed in the cloud' })).status).toBe(200);
    gate = Promise.withResolvers<void>();
    arrived = Promise.withResolvers<void>();
    const requestId = crypto.randomUUID();
    const workspace = { mode: 'new' };
    const warm = await start(requestId, workspace);
    await arrived.promise;
    expect(warm).toMatchObject({ ok: true, data: { chat: { title: 'Cloud task', workspace: { managed: true } } } });
    if (!warm.ok) throw new Error('Expected a chat from the cache');
    const warmChat = (warm.data as { chat: { id: string } }).chat;
    expect(await start(requestId, workspace)).toEqual(warm);
    expect((await snapshot()).chats).toHaveLength(2);
    gate.resolve();
    await waitFor(
        () => worker.cachedTask([store.backendId, space.id, 'owner'], task.id)?.title === 'Renamed in the cloud',
        'the background refresh to update the task'
    );
    expect(await start()).toMatchObject({ ok: true, data: { chat: { title: 'Renamed in the cloud' } } });
    expect(await command({ type: 'chat.send', chatId: chat.id, text: 'Please take a look' })).toMatchObject({
        ok: true,
        data: { chatId: chat.id },
    });

    worker.link(projectId, store.backendId, evesSpace.id);
    expect(await start()).toMatchObject({ ok: false });
    expect(await command({ type: 'chat.send', chatId: warmChat.id, text: 'Start the task' })).toMatchObject({
        ok: false,
        error: { code: 'unavailable' },
    });
    expect((await snapshot()).chats).toHaveLength(3);

    worker.link(projectId, store.backendId, space.id);
    worker.saveMembership({ ...membership, url });
    await waitFor(
        () => raw.query('SELECT 1 FROM machine_chat_tasks WHERE "chatId"=? AND "taskId"=?').get(chat.id, task.id),
        'the task link to reach the backend after reconnecting'
    );
    expect((await call(alice.token, 'GET', `spaces/${space.id}/chats/${chat.id}/tasks`)).body).toMatchObject([
        { id: task.id },
    ]);
    const canceled = (await call(alice.token, 'POST', path, { title: 'Canceled task', status: 'canceled' }))
        .body as BackendTask;
    const startCanceled = () => command({ type: 'chat.create', projectId, taskId: canceled.id });
    expect(await startCanceled()).toMatchObject({
        ok: false,
        error: { code: 'invalid' },
    });
    const setStatus = (status: string) => call(alice.token, 'PATCH', `${path}/${canceled.id}`, { status });
    expect((await setStatus('todo')).status).toBe(200);
    const pending = await startCanceled();
    if (!pending.ok) throw new Error('Expected a chat for the reopened task');
    const pendingId = (pending.data as { chat: { id: string } }).chat.id;
    const send = () => command({ type: 'chat.send', chatId: pendingId, text: 'Start the task' });
    const cachedStatus = () => worker.cachedTask([store.backendId, space.id, 'owner'], canceled.id)?.canceled;
    expect((await setStatus('canceled')).status).toBe(200);
    await startCanceled();
    await waitFor(() => cachedStatus() === 1, 'the cached task to become canceled');
    expect((await setStatus('todo')).status).toBe(200);
    expect(await send()).toMatchObject({ ok: false, error: { code: 'invalid' } });
    await waitFor(() => cachedStatus() === 0, 'the first send to refresh the reopened task');
    expect(await send()).toMatchObject({ ok: true, data: { chatId: pendingId } });
});

test('agent status updates publish the pending status and their result to the local user', async () => {
    const { call, alice, bob, space, machine, url, store } = await fixture();
    const harness = await startHarness();
    cleanup.push(() => harness.stop());
    const worker = workerStoreFor(harness.config.dataDir);
    const backendId = store.backendId;
    worker.saveMembership({ backendId, url, machineId: machine.machine.id, token: machine.credential.token, ca: null });
    const projectId = harness.personal.id;
    worker.link(projectId, backendId, space.id);
    const chat = createChat(harness.store, { projectId, title: 'Update a task' });
    const { runs } = harness.daemon.services;
    const execution = runs.createRun({
        project: runs.projectOf({ projectId } as Run),
        role: 'orchestrator',
        chatId: chat.id,
        summary: 'Update a task',
    });
    const tools = toolsFor(toolDeps(harness.daemon.services), execution, 'default');
    const created = (await call(alice.token, 'POST', `spaces/${space.id}/tasks`, { title: 'Move this task' }))
        .body as BackendTask;
    const board = (await call(alice.token, 'GET', `spaces/${space.id}/tasks`)).body as BackendTaskBoard;
    const done = board.statuses.find(status => status.category === 'done')!;
    const before = harness.store.headCursor();
    const update = tool(tools, 'task_update');
    await update.execute({ taskId: created.key, status: 'Done' }, signal);
    await expect(update.execute({ taskId: created.key, status: 'Todo', expectedRevision: 0 }, signal)).rejects.toThrow(
        'Task changed'
    );
    const updates = harness
        .published(before)
        .flatMap(event => (event.data.type === 'backend.taskUpdate' ? [event.data] : []));
    expect(updates).toMatchObject([
        { backendId, spaceId: space.id, update: { phase: 'pending', taskRef: created.key, status: 'Done' } },
        {
            operationId: updates[0]?.operationId,
            update: { phase: 'committed', task: { id: created.id, statusId: done.id } },
        },
        { update: { phase: 'pending', taskRef: created.key, status: 'Todo' } },
        { operationId: updates[2]?.operationId, update: { phase: 'failed' } },
    ]);
    const teammate = memberActor(backendId, bob.user.id, new Set([projectId]));
    expect(harness.store.eventsAfter(before, projectId, 100, teammate).map(event => event.data.type)).not.toContain(
        'backend.taskUpdate'
    );
});
test('an ordinary local chat records its task work as private activity, claims tasks natively, and lists its own tasks', async () => {
    const { call, alice, bob, space, machine, url } = await fixture();
    const link = { projectId: 'prj_local', url, token: machine.credential.token, spaceId: space.id };
    const recorded: string[] = [];
    const tools = backendTaskTools(
        new BackendTaskClient(link, { chatId: 'cht_local', runId: 'run_local' }),
        run('cht_local', 'run_local'),
        { record: taskId => recorded.push(taskId), taskIds: () => [...recorded] }
    );
    const created = (await tool(tools, 'task_create').execute({ title: 'Local work' }, signal)) as {
        task: {
            key: string;
        };
        linked?: false;
    };
    expect(created.linked).toBeUndefined();
    const other = (await call(alice.token, 'POST', `spaces/${space.id}/tasks`, { title: 'Other' })).body as BackendTask;
    await tool(tools, 'task_link').execute({ taskId: other.key }, signal);
    expect(recorded).toHaveLength(2);
    const mine = (await tool(tools, 'task_list').execute({ mine: true }, signal)) as {
        tasks: {
            key: string;
        }[];
    };
    expect(mine.tasks.map(task => task.key).sort()).toEqual([created.task.key, other.key].sort());
    const claimed = (await tool(tools, 'task_claim').execute({ taskId: other.key }, signal)) as {
        claim: {
            state: string;
            chatId: string;
        };
    };
    expect(claimed.claim).toMatchObject({ state: 'accepted', chatId: 'cht_local' });
    // Bob sees that someone works on it and holds the claim, not where or what.
    const activity = (await call(bob.credential.token, 'GET', `spaces/${space.id}/tasks/${other.key}/chats`)).body;
    expect(activity).toEqual([
        {
            readable: false,
            visibility: 'private',
            creatorUserId: machine.machine.ownerUserId,
            state: 'ready',
            runStatus: 'running',
            claim: true,
            local: true,
        },
    ]);
    const detail = (await call(bob.credential.token, 'GET', `spaces/${space.id}/tasks/${other.key}`)).body;
    expect(detail.task.claim).toMatchObject({ state: 'accepted', chatId: 'cht_local' });
});
test('task attachments support HTTP upload/download, undo attach/detach, agent tools, and cleanup on task delete', async () => {
    const { call, alice, space, machine, url, pin } = await fixture();
    pin('cht_att');
    const created = (await call(alice.token, 'POST', `spaces/${space.id}/tasks`, { title: 'Has files' }))
        .body as BackendTask;
    const uploadResponse = await fetch(`${url}/v1/spaces/${space.id}/tasks/${created.key}/attachments?name=note.txt`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${alice.token}`,
            'x-clowdy-backend-protocol': '1',
            'content-type': 'text/plain',
        },
        body: 'hello attachment',
    });
    expect(uploadResponse.status).toBe(200);
    const uploaded = (await uploadResponse.json()) as {
        id: string;
        name: string;
        mediaType: string;
        size: number;
    };
    expect(uploaded).toMatchObject({ name: 'note.txt', mediaType: 'text/plain', size: 16 });
    const detail = (await call(alice.token, 'GET', `spaces/${space.id}/tasks/${created.key}`)).body;
    expect(detail.attachments).toHaveLength(1);
    expect(detail.attachments[0].id).toBe(uploaded.id);
    const largeBytes = new Uint8Array(300 * 1024).fill(65);
    const largeUpload = await fetch(`${url}/v1/spaces/${space.id}/tasks/${created.key}/attachments?name=large.bin`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${alice.token}`,
            'x-clowdy-backend-protocol': '1',
            'content-type': 'application/octet-stream',
        },
        body: largeBytes,
    });
    expect(largeUpload.status).toBe(200);
    const largeRecord = (await largeUpload.json()) as {
        id: string;
    };
    expect(
        (await call(alice.token, 'DELETE', `spaces/${space.id}/tasks/${created.key}/attachments/${largeRecord.id}`))
            .status
    ).toBe(200);
    const download = await fetch(`${url}/v1/spaces/${space.id}/tasks/${created.key}/attachments/${uploaded.id}`, {
        headers: { authorization: `Bearer ${alice.token}`, 'x-clowdy-backend-protocol': '1' },
    });
    expect(download.status).toBe(200);
    expect(await download.text()).toBe('hello attachment');
    // Detach and re-attach (undo flow).
    expect(
        (await call(alice.token, 'DELETE', `spaces/${space.id}/tasks/${created.key}/attachments/${uploaded.id}`)).status
    ).toBe(200);
    expect((await call(alice.token, 'GET', `spaces/${space.id}/tasks/${created.key}`)).body.attachments).toEqual([]);
    expect(
        (await call(alice.token, 'POST', `spaces/${space.id}/tasks/${created.key}/attachments/${uploaded.id}/attach`))
            .status
    ).toBe(200);
    expect((await call(alice.token, 'GET', `spaces/${space.id}/tasks/${created.key}`)).body.attachments).toHaveLength(
        1
    );
    // Agent tools upload and detach files natively on a linked project.
    const tmpDir = mkdtempSync(join(tmpdir(), 'clowdy-att-tool-'));
    cleanup.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const filePath = join(tmpDir, 'spec.md');
    writeFileSync(filePath, '# spec');
    const link = { projectId: 'prj_att', url, token: machine.credential.token, spaceId: space.id };
    const tools = backendTaskTools(
        new BackendTaskClient(link, { chatId: 'cht_att', runId: 'run_att' }),
        run('cht_att', 'run_att')
    );
    const withAttach = (await tool(tools, 'task_create').execute(
        { title: 'Attached', attach: [filePath] },
        signal
    )) as {
        task: {
            key: string;
            attachments?: {
                id: string;
                name: string;
            }[];
        };
    };
    expect(withAttach.task.attachments?.map(a => a.name)).toEqual(['spec.md']);
    await tool(tools, 'task_detach').execute({ taskId: withAttach.task.key, attachment: 'spec.md' }, signal);
    const afterDetach = (await tool(tools, 'task_get').execute({ taskId: withAttach.task.key }, signal)) as {
        task: {
            attachments: unknown[];
        };
    };
    expect(afterDetach.task.attachments).toEqual([]);
    // Deleting the task removes its files cleanly.
    expect((await call(alice.token, 'DELETE', `spaces/${space.id}/tasks/${created.key}`)).status).toBe(200);
    const afterDelete = await fetch(`${url}/v1/spaces/${space.id}/tasks/${created.key}/attachments/${uploaded.id}`, {
        headers: { authorization: `Bearer ${alice.token}`, 'x-clowdy-backend-protocol': '1' },
    });
    expect(afterDelete.status).toBe(404);
});
test('serves Organization usage and frees a detached file only when its task is deleted', async () => {
    const limitBytes = 12 * 1024;
    const { call, alice, bob, eve, space, url } = await fixture({ limitBytes, reserveBytes: 0 });
    const path = `spaces/${space.id}`;
    const first = (await call(alice.token, 'POST', `${path}/tasks`, { title: 'First task' })).body;
    const second = (await call(alice.token, 'POST', `${path}/tasks`, { title: 'Second task' })).body;
    const upload = (token: string, id: string) =>
        fetch(`${url}/v1/${path}/tasks/${id}/attachments?name=small.txt`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'x-clowdy-backend-protocol': '1' },
            body: 'x',
        });
    const initial = await upload(alice.token, first.id);
    expect(initial.status).toBe(200);
    const attachment = await initial.json();
    expect((await call(alice.token, 'DELETE', `${path}/tasks/${first.id}/attachments/${attachment.id}`)).status).toBe(
        200
    );
    expect(await call(bob.credential.token, 'GET', `${path}/task-attachment-usage`)).toEqual({
        status: 200,
        body: { usedBytes: limitBytes, limitBytes },
    });
    expect((await call(eve.credential.token, 'GET', `${path}/task-attachment-usage`)).status).toBe(403);
    expect((await upload(bob.credential.token, second.id)).status).toBe(413);
    expect((await call(alice.token, 'DELETE', `${path}/tasks/${first.id}`)).status).toBe(200);
    expect((await call(bob.credential.token, 'GET', `${path}/task-attachment-usage`)).body.usedBytes).toBe(0);
    expect((await upload(bob.credential.token, second.id)).status).toBe(200);
});

test('resumes a shared Space transfer after a quota failure without charging a successful upload twice', async () => {
    const limitBytes = 24 * 1024;
    const { call, alice, space, url } = await fixture({ limitBytes, reserveBytes: 0 });
    const source = `spaces/${space.id}`;
    const createDestination = () =>
        call(alice.token, 'POST', 'spaces/transfer', {
            teamId: space.teamId,
            name: space.name,
            sourceBackendId: 'back_source',
            sourceSpaceId: 'space_source',
        });
    const destination = (await createDestination()).body;
    expect(destination.id).not.toBe(space.id);
    const base = `spaces/${destination.id}`;
    const filler = (await call(alice.token, 'POST', `${source}/tasks`, { title: 'Filler' })).body;
    const upload = (taskId: string, name: string, sourceId?: string, contents = 'x') => {
        const query = new URLSearchParams({ name });
        if (sourceId) query.set('sourceAttachmentId', sourceId);
        const spacePath = taskId === filler.id ? source : base;
        return fetch(`${url}/v1/${spacePath}/tasks/${taskId}/attachments?${query}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${alice.token}`, 'x-clowdy-backend-protocol': '1' },
            body: contents,
        });
    };
    const importTasks = () =>
        call(alice.token, 'POST', `${base}/import`, {
            mode: 'merge',
            includeAttachmentTaskIds: true,
            prefix: 'IMP',
            nextNumber: 2,
            statuses: [{ id: 'st_todo', name: 'Todo', category: 'todo', position: 0 }],
            tasks: [
                {
                    id: 'tsk_source',
                    number: 1,
                    title: 'Imported task',
                    references: [{ kind: 'url', url: 'https://example.com/merged', title: 'Merged' }],
                    description: '',
                    statusId: 'st_todo',
                    createdAt: 1,
                    updatedAt: 1,
                    labelIds: [],
                    dependsOn: [],
                },
            ],
        });
    expect((await upload(filler.id, 'filler.txt')).status).toBe(200);
    expect((await importTasks()).body).toMatchObject({ imported: 1, attachmentTaskIds: ['tsk_source'] });
    expect((await call(alice.token, 'GET', `${base}/tasks/tsk_source`)).body.task.references).toEqual([
        { kind: 'url', url: 'https://example.com/merged', title: 'Merged' },
    ]);
    const initial = await upload('tsk_source', 'one.txt', 'att_source_one');
    expect(initial.status).toBe(200);
    const firstFile = await initial.json();
    expect((await upload('tsk_source', 'two.txt', 'att_source_two')).status).toBe(413);
    expect((await call(alice.token, 'DELETE', `${source}/tasks/${filler.id}`)).status).toBe(200);

    const retriedDestination = await createDestination();
    const resumed = await importTasks();
    const repeated = await upload('tsk_source', 'one.txt', 'att_source_one');
    const pending = await upload('tsk_source', 'two.txt', 'att_source_two');
    const collision = await upload('tsk_source', 'one.txt', 'att_source_one', 'y');
    const detail = await call(alice.token, 'GET', `${base}/tasks/tsk_source`);
    await call(alice.token, 'DELETE', `${base}/tasks/tsk_source/attachments/${firstFile.id}`);
    const detachedRetry = await upload('tsk_source', 'one.txt', 'att_source_one');
    expect({
        reusedDestination: retriedDestination.body.id,
        resumed: resumed.body,
        repeated: await repeated.json(),
        pending: pending.status,
        collision: collision.status,
        detachedRetry: detachedRetry.status,
        names: detail.body.attachments.map((attachment: { name: string }) => attachment.name).sort(),
    }).toEqual({
        reusedDestination: destination.id,
        resumed: { imported: 0, skipped: false, merged: true, importedTaskIds: [], attachmentTaskIds: ['tsk_source'] },
        repeated: firstFile,
        pending: 200,
        collision: 409,
        detachedRetry: 409,
        names: ['one.txt', 'two.txt'],
    });
});

// Break: let an import into an own Space write into tasks, labels or comments of a Space the caller cannot open.
test('an import touches only what it brings, never the tasks of another Space', async () => {
    const { call, alice, eve, space, evesSpace, machine, raw } = await fixture();
    const team = `spaces/${space.id}`;
    const create = async (path: string, body: unknown) => {
        const made = await call(alice.token, 'POST', `${team}/${path}`, body);
        expect(made.status).toBe(200);
        return made.body;
    };
    const task = await create('tasks', { title: 'Private task', labels: ['Private label'] });
    const label = { id: task.labelIds[0] as string };
    const comment = await create(`tasks/${task.id}/comments`, { body: 'Private note' });
    const before = (await call(alice.token, 'GET', `${team}/tasks/${task.id}`)).body;
    const item = {
        number: 1,
        description: '',
        statusId: 'sts_own',
        createdAt: 1,
        updatedAt: 1,
        labelIds: [label.id],
        dependsOn: [task.id],
        parentId: task.id,
    };
    const payload = (id: string, commentId: string) => ({
        prefix: 'OWN',
        nextNumber: 2,
        statuses: [{ id: 'sts_own', name: 'Todo', category: 'todo', position: 0 }],
        labels: [{ id: label.id, name: 'Own label', color: '#eb5757' }],
        tasks: [{ ...item, id, title: 'Own task' }],
        comments: [
            { id: `${commentId}_foreign`, taskId: task.id, body: 'Injected', createdAt: 1 },
            { id: commentId, taskId: id, body: 'Own note', createdAt: 1, editedAt: 2 },
        ],
        locations: [{ id: `loc_${id}`, taskId: id, machineId: machine.machine.id, chatId: 'chat', path: '/work' }],
        localChats: [{ taskId: id, machineId: machine.machine.id, localChatId: 'chat', createdAt: 1, updatedAt: 1 }],
    });
    const token = eve.credential.token;
    const own = `spaces/${evesSpace.id}`;
    const badStatus = payload('tsk_bad', 'tcm_bad');
    badStatus.tasks[0]!.statusId = (await call(alice.token, 'GET', `${team}/tasks`)).body.statuses[0].id;
    expect(await call(token, 'POST', `${own}/import`, badStatus)).toMatchObject({
        status: 400,
        body: { message: 'An imported task names an unknown status' },
    });
    expect((await call(token, 'POST', `${own}/import`, payload('tsk_own', 'tcm_own'))).body).toEqual({
        imported: 1,
        skipped: false,
    });
    // The merge names a comment of the other Space as its own.
    expect(
        (await call(token, 'POST', `${own}/import`, { ...payload('tsk_merged', comment.id), mode: 'merge' })).body
    ).toMatchObject({ imported: 1, merged: true });
    for (const id of ['tsk_own', 'tsk_merged']) {
        const { body } = await call(token, 'GET', `${own}/tasks/${id}`);
        expect(body.task.parentId ?? null).toBeNull();
        expect(body.task.dependsOn).toEqual([]);
        expect(body.task.labelIds).toHaveLength(1);
        expect(body.task.labelIds).not.toContain(label.id);
    }
    expect((await call(token, 'GET', `${own}/tasks/tsk_own`)).body.comments).toMatchObject([
        { id: 'tcm_own', body: 'Own note', editedAt: 2 },
    ]);
    expect((await call(alice.token, 'GET', `${team}/tasks/${task.id}`)).body).toEqual(before);
    // The machine is Alice's: Eve's tasks get no place of work on it.
    for (const table of ['task_locations', 'task_local_chats'])
        expect(raw.query(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
});

// Break: store parents or dependencies in a cycle, or walk up a stored cycle without an end.
test('an import keeps the task graph free of cycles and too deep trees, and a stored cycle ends a parent change', async () => {
    const { call, eve, evesSpace, raw } = await fixture();
    const own = `spaces/${evesSpace.id}`;
    const token = eve.credential.token;
    const item = (id: string, number: number, parentId?: string, dependsOn: string[] = []) => ({
        id,
        number,
        title: id,
        description: '',
        statusId: 'sts_own',
        createdAt: 1,
        updatedAt: 1,
        labelIds: [],
        dependsOn,
        ...(parentId && { parentId }),
    });
    const load = (prefix: string, first: number) => ({
        mode: 'merge',
        prefix: 'OWN',
        nextNumber: first,
        statuses: [{ id: 'sts_own', name: 'Todo', category: 'todo', position: 0 }],
        tasks: [
            item(`${prefix}a`, first, `${prefix}b`, [`${prefix}b`]),
            item(`${prefix}b`, first + 1, `${prefix}a`, [`${prefix}a`, `${prefix}c`]),
            item(`${prefix}c`, first + 2, `${prefix}c`, [`${prefix}c`]),
            ...Array.from({ length: 10 }, (_, i) =>
                item(`${prefix}deep${i}`, first + 3 + i, i === 0 ? undefined : `${prefix}deep${i - 1}`)
            ),
        ],
    });
    const parentOf = async (id: string) => (await call(token, 'GET', `${own}/tasks/${id}`)).body.task.parentId ?? null;
    // The first import finds an empty Space, the second one merges.
    for (const [prefix, first] of [
        ['one_', 1],
        ['two_', 50],
    ] as const) {
        expect((await call(token, 'POST', `${own}/import`, load(prefix, first))).body.imported).toBe(13);
        expect([await parentOf(`${prefix}a`), await parentOf(`${prefix}b`)].filter(Boolean)).toHaveLength(1);
        expect(await parentOf(`${prefix}c`)).toBeNull();
        expect(await parentOf(`${prefix}deep7`)).toBe(`${prefix}deep6`);
        expect(await parentOf(`${prefix}deep8`)).toBeNull();
        expect(await parentOf(`${prefix}deep9`)).toBe(`${prefix}deep8`);
        const dependencies = raw
            .query('SELECT taskId, dependsOnId FROM task_deps WHERE taskId LIKE ? ORDER BY taskId')
            .all(`${prefix}%`);
        expect(dependencies).toEqual([
            { taskId: `${prefix}a`, dependsOnId: `${prefix}b` },
            { taskId: `${prefix}b`, dependsOnId: `${prefix}c` },
        ]);
    }
    // Rows an older import may have left behind.
    raw.run("UPDATE tasks SET parentId='one_b' WHERE id='one_a'");
    raw.run("UPDATE tasks SET parentId='one_a' WHERE id='one_b'");
    expect((await call(token, 'PATCH', `${own}/tasks/one_c`, { parent: 'one_a' })).status).toBe(400);
    expect((await call(token, 'PATCH', `${own}/tasks/one_a`, { parent: 'one_c' })).status).toBe(400);
    expect((await call(token, 'PATCH', `${own}/tasks/one_a`, { parent: null })).status).toBe(200);
    expect((await call(token, 'PATCH', `${own}/tasks/one_a`, { parent: 'one_c' })).status).toBe(200);
});

test('importSpace preserves prefix, numbering, custom statuses, comments, archive and stays idempotent', async () => {
    const { call, admin, alice, url } = await fixture();
    const freshSpace = (
        await call(alice.token, 'POST', 'spaces', {
            teamId: (await call(alice.token, 'GET', 'teams')).body[0].id,
            name: 'Imported',
        })
    ).body;
    const imported = await call(alice.token, 'POST', `spaces/${freshSpace.id}/import`, {
        prefix: 'IMP',
        nextNumber: 42,
        statuses: [
            { id: 'sts_custom_1', name: 'Backlog', category: 'todo', position: 0 },
            { id: 'sts_custom_2', name: 'Shipped', category: 'done', position: 1 },
        ],
        labels: [{ id: 'lbl_1', name: 'Urgent', color: '#eb5757' }],
        tasks: [
            {
                id: 'tsk_41',
                number: 41,
                title: 'Migrated parent',
                references: [
                    { folderId: 'app', path: 'dist/' },
                    { kind: 'url', url: 'https://example.com/import', title: 'Imported build' },
                ],
                description: 'Kept number',
                statusId: 'sts_custom_1',
                createdAt: 100,
                updatedAt: 200,
                labelIds: ['lbl_1'],
                dependsOn: [],
            },
            {
                id: 'tsk_40',
                number: 40,
                title: 'Old archived task',
                description: '',
                statusId: 'sts_custom_2',
                createdAt: 10,
                updatedAt: 20,
                closedAt: 15,
                archivedAt: 20,
                labelIds: [],
                dependsOn: [],
            },
        ],
        comments: [{ id: 'tcm_1', taskId: 'tsk_41', body: 'Old comment', createdAt: 150 }],
        locations: [],
        localChats: [],
    });
    expect(imported.status).toBe(200);
    expect(imported.body).toEqual({ imported: 2, skipped: false });
    const second = await call(alice.token, 'POST', `spaces/${freshSpace.id}/import`, {
        prefix: 'NOPE',
        nextNumber: 1,
        statuses: [{ id: 'sts_x', name: 'X', category: 'todo', position: 0 }],
        labels: [],
        tasks: [],
        comments: [],
        locations: [],
        localChats: [],
    });
    expect(second.body).toEqual({ imported: 0, skipped: true });
    const board = (await call(alice.token, 'GET', `spaces/${freshSpace.id}/tasks`)).body as BackendTaskBoard;
    expect(board.prefix).toBe('IMP');
    expect(board.statuses.map(s => s.id)).toEqual(['sts_custom_1', 'sts_custom_2']);
    expect(board.tasks.map(t => t.key)).toEqual(['IMP-41']);
    expect(board.tasks[0].references).toEqual([
        { folderId: 'app', path: 'dist/' },
        { kind: 'url', url: 'https://example.com/import', title: 'Imported build' },
    ]);
    expect((await call(alice.token, 'GET', `spaces/${freshSpace.id}/archive`)).body.tasks).toMatchObject([
        { key: 'IMP-40', archivedAt: 20 },
    ]);
    expect((await call(alice.token, 'GET', `spaces/${freshSpace.id}/task-retention`)).body).toMatchObject({
        archiveAfterDays: 14,
        deleteAfterDays: 'never',
    });
    const largeSpace = (
        await call(alice.token, 'POST', 'spaces', {
            teamId: (await call(alice.token, 'GET', 'teams')).body[0].id,
            name: 'Large Imported',
        })
    ).body;
    const bulkBody = 'x'.repeat(2000);
    const largeComments = Array.from({ length: 180 }, (_, index) => ({
        id: `tcm_big_${index}`,
        taskId: 'tsk_big_1',
        body: bulkBody,
        createdAt: 100 + index,
    }));
    const largeImport = await call(alice.token, 'POST', `spaces/${largeSpace.id}/import`, {
        prefix: 'BIG',
        nextNumber: 2,
        statuses: [{ id: 'sts_big_1', name: 'Todo', category: 'todo', position: 0 }],
        labels: [],
        tasks: [
            {
                id: 'tsk_big_1',
                number: 1,
                title: 'Heavy task',
                description: 'Over 256 KB payload',
                statusId: 'sts_big_1',
                createdAt: 100,
                updatedAt: 100,
                labelIds: [],
                dependsOn: [],
            },
        ],
        comments: largeComments,
        locations: [],
        localChats: [],
    });
    expect(largeImport.status).toBe(200);
    expect(largeImport.body).toEqual({ imported: 1, skipped: false });
    const next = (await call(alice.token, 'POST', `spaces/${freshSpace.id}/tasks`, { title: 'After' }))
        .body as BackendTask;
    expect(next.key).toBe('IMP-42');
    const detail = (await call(alice.token, 'GET', `spaces/${freshSpace.id}/tasks/IMP-41`)).body;
    expect(detail.comments.map((c: { body: string }) => c.body)).toEqual(['Old comment']);
    void admin;
    void url;
});
test('task_location_add and task_location_update on a Space task link prUrl to the root chat', async () => {
    const { store: backendStore, space, machine, admin, url, machines, store } = await fixture();
    const harness: Harness = await startHarness();
    cleanup.push(() => harness.stop());
    const worker = workerStoreFor(harness.config.dataDir);
    worker.saveMembership({
        backendId: backendStore.backendId,
        url,
        machineId: machine.machine.id,
        token: machine.credential.token,
        ca: null,
    });
    const mainFolder = tempDir();
    const secondFolder = tempDir();
    const { project: repo } = harness.ok('project.add', {
        name: 'Flexbe',
        folders: [mainFolder, secondFolder],
    }) as {
        project: {
            id: string;
            folders: Array<{
                id: string;
                path: string;
            }>;
        };
    };
    const flexbeFolder = repo.folders[0]!;
    const mindFolder = repo.folders[1]!;
    const mindWorktree = tempDir();
    insertWorkspace(harness.store.db, {
        id: 'wks_mind_wt',
        projectId: repo.id,
        folderId: mindFolder.id,
        path: mindWorktree,
        branch: 'feat/mind-wt',
        managed: true,
        ready: true,
        createdAt: Date.now(),
    });
    worker.link(repo.id, backendStore.backendId, space.id);
    const root = createChat(harness.store, { projectId: repo.id, title: 'Coordinator' });
    const child = createChat(harness.store, { projectId: repo.id, title: 'Worker', parentChatId: root.id });
    const { runs } = harness.daemon.services;
    const childRun = runs.createRun({
        project: runs.projectOf({ projectId: repo.id } as Run),
        role: 'orchestrator',
        chatId: child.id,
        summary: 'Ship MR',
    });
    const tools = toolsFor(toolDeps(harness.daemon.services), childRun, 'default');
    const created = (await tool(tools, 'task_create').execute({ title: 'Space PR link' }, signal)) as {
        task: {
            key: string;
        };
    };
    const added = (await tool(tools, 'task_location_add').execute(
        {
            taskId: created.task.key,
            path: mindWorktree,
            prUrl: 'https://git.flexbe.net/flexbe/mind/-/merge_requests/230',
        },
        signal
    )) as {
        location: {
            id: string;
        };
    };
    let links = listChatPullRequestLinks(harness.store.db, root.id);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
        chatId: root.id,
        sourceChatId: child.id,
        folderId: mindFolder.id,
        provider: 'gitlab',
        repo: 'flexbe/mind',
        number: 230,
        url: 'https://git.flexbe.net/flexbe/mind/-/merge_requests/230',
    });
    await tool(tools, 'task_location_update').execute(
        {
            taskId: created.task.key,
            locationId: added.location.id,
            path: join(flexbeFolder.path, 'apps/api'),
            prUrl: 'https://git.flexbe.net/flexbe/flexbe/-/merge_requests/127',
        },
        signal
    );
    links = listChatPullRequestLinks(harness.store.db, root.id);
    expect(links).toHaveLength(2);
    expect(links.find(l => l.number === 127)?.folderId).toBe(flexbeFolder.id);
    // Path-only update must not re-link or emit chat.pullRequests.changed.
    const eventsBefore = harness
        .events()
        .filter(e => e.data.type === 'chat.pullRequests.changed' && e.data.chatId === root.id).length;
    await tool(tools, 'task_location_update').execute(
        {
            taskId: created.task.key,
            locationId: added.location.id,
            path: join(flexbeFolder.path, 'apps/web'),
        },
        signal
    );
    expect(
        harness.events().filter(e => e.data.type === 'chat.pullRequests.changed' && e.data.chatId === root.id)
    ).toHaveLength(eventsBefore);
    // Clearing a location PR must not add or fail.
    await tool(tools, 'task_location_update').execute(
        {
            taskId: created.task.key,
            locationId: added.location.id,
            clearPr: true,
        },
        signal
    );
    expect(listChatPullRequestLinks(harness.store.db, root.id)).toHaveLength(2);
    // Failed backend call must not link the PR locally.
    await store.db.write(async tx => machines.revoke(tx, admin.principal, machine.machine.id));
    await expect(
        tool(tools, 'task_location_add').execute(
            {
                taskId: created.task.key,
                path: flexbeFolder.path,
                prUrl: 'https://git.flexbe.net/flexbe/flexbe/-/merge_requests/999',
            },
            signal
        )
    ).rejects.toThrow();
    expect(listChatPullRequestLinks(harness.store.db, root.id)).toHaveLength(2);
});
test('GET task endpoints run in read transactions without write locks and lazily initialize fresh Spaces once', async () => {
    const { store, alice, eve, team, url, call, machine } = await fixture();
    const freshSpace = await store.db.write(tx => store.createSpace(tx, alice.principal, team.id, 'Fresh'));

    let readCount = 0;
    let writeCount = 0;
    const origRead = store.db.read.bind(store.db);
    const origWrite = store.db.write.bind(store.db);
    store.db.read = <T>(work: Parameters<typeof origRead<T>>[0]) => {
        readCount++;
        return origRead(work);
    };
    store.db.write = <T>(work: Parameters<typeof origWrite<T>>[0]) => {
        writeCount++;
        return origWrite(work);
    };
    const resetCounts = () => {
        readCount = 0;
        writeCount = 0;
    };

    // Unauthorized caller fails before any write transaction or Space initialization.
    resetCounts();
    expect((await call(eve.credential.token, 'GET', `spaces/${freshSpace.id}/tasks`)).status).toBe(403);
    expect(writeCount).toBe(0);
    expect(readCount).toBeGreaterThan(0);

    // Folders and assignees never need task_spaces init even on a brand-new Space.
    resetCounts();
    expect((await call(alice.token, 'GET', `spaces/${freshSpace.id}/folders`)).status).toBe(200);
    expect((await call(alice.token, 'GET', `spaces/${freshSpace.id}/assignees`)).status).toBe(200);
    expect(writeCount).toBe(0);

    // Concurrent first GET /tasks initializes task_spaces cleanly and both succeed.
    resetCounts();
    const [first, second] = await Promise.all([
        call(alice.token, 'GET', `spaces/${freshSpace.id}/tasks`),
        call(alice.token, 'GET', `spaces/${freshSpace.id}/tasks`),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body.prefix).toBe('FRE');
    expect(writeCount).toBeGreaterThanOrEqual(1);

    // Seed one task, chat link, and attachment to cover all remaining GET task endpoints.
    const created = (await call(alice.token, 'POST', `spaces/${freshSpace.id}/tasks`, { title: 'Read me' }))
        .body as BackendTask;
    await call(
        machine.credential.token,
        'POST',
        `spaces/${freshSpace.id}/tasks/${created.key}/local-chats`,
        {},
        { 'x-clowdy-chat': 'cht_ro' }
    );
    const uploaded = (await (
        await fetch(`${url}/v1/spaces/${freshSpace.id}/tasks/${created.key}/attachments?name=hello.txt`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${alice.token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'text/plain',
            },
            body: 'hi',
        })
    ).json()) as { id: string };

    // Every task GET endpoint now runs exclusively in store.db.read() with zero write transactions.
    resetCounts();
    expect((await call(alice.token, 'GET', `spaces/${freshSpace.id}/tasks`)).status).toBe(200);
    expect((await call(alice.token, 'GET', `spaces/${freshSpace.id}/revision`)).status).toBe(200);
    expect((await call(alice.token, 'GET', `spaces/${freshSpace.id}/archive`)).status).toBe(200);
    expect((await call(alice.token, 'GET', `spaces/${freshSpace.id}/chats/cht_ro/tasks`)).status).toBe(200);
    expect((await call(alice.token, 'GET', `spaces/${freshSpace.id}/tasks/${created.key}`)).status).toBe(200);
    expect((await call(alice.token, 'GET', `spaces/${freshSpace.id}/tasks/${created.key}/chats`)).status).toBe(200);
    expect((await call(alice.token, 'GET', `spaces/${freshSpace.id}/folders`)).status).toBe(200);
    expect((await call(alice.token, 'GET', `spaces/${freshSpace.id}/assignees`)).status).toBe(200);
    const attRes = await fetch(`${url}/v1/spaces/${freshSpace.id}/tasks/${created.key}/attachments/${uploaded.id}`, {
        headers: { authorization: `Bearer ${alice.token}`, 'x-clowdy-backend-protocol': '1' },
    });
    expect(attRes.status).toBe(200);
    expect(await attRes.text()).toBe('hi');
    expect(writeCount).toBe(0);
    expect(readCount).toBeGreaterThanOrEqual(10);
});
test('JSON responses >= 1024 bytes gzip when Accept-Encoding includes gzip and stay plain JSON otherwise', async () => {
    const { call, alice, space, url } = await fixture();
    for (let i = 1; i <= 12; i++) {
        await call(alice.token, 'POST', `spaces/${space.id}/tasks`, {
            title: `Compressible task ${i}`,
            description: 'Repeated payload content for gzip compression verification. '.repeat(8),
        });
    }

    const rawGet = (path: string, acceptEncoding?: string) =>
        new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>(
            (resolvePromise, rejectPromise) => {
                const target = new URL(`${url}/v1/${path}`);
                const req = httpRequest(
                    {
                        hostname: target.hostname,
                        port: target.port,
                        path: target.pathname + target.search,
                        method: 'GET',
                        headers: {
                            authorization: `Bearer ${alice.token}`,
                            'x-clowdy-backend-protocol': '1',
                            ...(acceptEncoding !== undefined && { 'accept-encoding': acceptEncoding }),
                        },
                    },
                    res => {
                        const chunks: Buffer[] = [];
                        res.on('data', chunk => chunks.push(Buffer.from(chunk)));
                        res.on('end', () =>
                            resolvePromise({
                                status: res.statusCode ?? 0,
                                headers: res.headers,
                                body: Buffer.concat(chunks),
                            })
                        );
                    }
                );
                req.on('error', rejectPromise);
                req.end();
            }
        );

    const plain = await rawGet(`spaces/${space.id}/tasks`);
    expect(plain.status).toBe(200);
    expect(plain.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.body.byteLength).toBeGreaterThanOrEqual(1024);
    const plainBoard = JSON.parse(plain.body.toString('utf8')) as BackendTaskBoard;
    expect(plainBoard.tasks).toHaveLength(12);

    const gzipped = await rawGet(`spaces/${space.id}/tasks`, 'gzip, deflate');
    expect(gzipped.status).toBe(200);
    expect(gzipped.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(gzipped.headers['content-encoding']).toBe('gzip');
    expect(String(gzipped.headers.vary)).toContain('Accept-Encoding');
    expect(gzipped.body[0]).toBe(0x1f);
    expect(gzipped.body[1]).toBe(0x8b);
    expect(gzipped.body.byteLength).toBeLessThan(plain.body.byteLength);
    expect(JSON.parse(Buffer.from(Bun.gunzipSync(new Uint8Array(gzipped.body))).toString('utf8'))).toEqual(plainBoard);

    // Explicit q=0 disables gzip.
    const refusedGzip = await rawGet(`spaces/${space.id}/tasks`, 'gzip;q=0');
    expect(refusedGzip.status).toBe(200);
    expect(refusedGzip.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(refusedGzip.body.toString('utf8'))).toEqual(plainBoard);

    // Small JSON responses (< 1024 bytes) are not gzipped even when Accept-Encoding includes gzip.
    const small = await rawGet(`spaces/${space.id}/revision`, 'gzip');
    expect(small.status).toBe(200);
    expect(small.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(small.body.toString('utf8'))).toEqual({ revision: plainBoard.revision });

    // Standard fetch with Accept-Encoding: gzip decodes cleanly.
    const fetched = await fetch(`${url}/v1/spaces/${space.id}/tasks`, {
        headers: {
            authorization: `Bearer ${alice.token}`,
            'x-clowdy-backend-protocol': '1',
            'accept-encoding': 'gzip',
        },
    });
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get('content-encoding')).toBe('gzip');
    expect(fetched.headers.get('vary')).toContain('Accept-Encoding');
    expect(await fetched.json()).toEqual(plainBoard);
});

test('POST /v1/spaces/:space/tasks/archive archives multiple closed subtrees atomically with one archivedAt', async () => {
    const { call, alice, space, machine, pin } = await fixture();
    const path = (rest = '') => `spaces/${space.id}/${rest}`;
    const make = async (title: string, extra = {}) =>
        (await call(alice.token, 'POST', path('tasks'), { title, ...extra })).body as BackendTask;

    pin('cht_a', 'cht_b');
    const header = (chat: string) => ({ 'x-clowdy-chat': chat });

    const doneRootA = await make('Done A', { status: 'done' });
    const doneChildA = await make('Done A child', { parent: doneRootA.id, status: 'canceled' });
    const doneRootB = await make('Done B', { status: 'done' });
    const alreadyArchived = await make('Already archived', { status: 'done' });
    const openParent = await make('Open parent');
    const doneChildOfOpen = await make('Done child of open', { parent: openParent.id, status: 'done' });
    const claimedTask = await make('Claimed task');

    // Archive one task ahead of time so batch can verify idempotent skipping.
    const solo = await call(alice.token, 'POST', path(`tasks/${alreadyArchived.id}/archive`), {});
    expect(solo.status).toBe(200);

    // Input validation.
    expect((await call(alice.token, 'POST', path('tasks/archive'), { taskIds: [] })).status).toBe(400);
    expect(
        (
            await call(alice.token, 'POST', path('tasks/archive'), {
                taskIds: Array.from({ length: 1001 }, (_, i) => `tsk_${i}`),
            })
        ).status
    ).toBe(400);
    expect(
        (await call(alice.token, 'POST', path('tasks/archive'), { taskIds: [doneRootA.id], cancel: 'yes' })).status
    ).toBe(400);

    // Unknown task rolls back atomically: nothing is archived.
    expect(
        (await call(alice.token, 'POST', path('tasks/archive'), { taskIds: [doneRootA.id, 'tsk_missing'] })).status
    ).toBe(404);
    expect(((await call(alice.token, 'GET', path('tasks'))).body as BackendTaskBoard).tasks).toHaveLength(6);

    // Open task in the batch without cancel fails atomically: nothing is archived.
    expect(
        (await call(alice.token, 'POST', path('tasks/archive'), { taskIds: [doneRootA.id, openParent.id] })).status
    ).toBe(400);
    expect(((await call(alice.token, 'GET', path('tasks'))).body as BackendTaskBoard).tasks).toHaveLength(6);

    // Live claim refuses atomically (even with cancel: true).
    await call(machine.credential.token, 'POST', path(`tasks/${claimedTask.id}/claims`), undefined, header('cht_a'));
    expect(
        (
            await call(alice.token, 'POST', path('tasks/archive'), {
                taskIds: [doneRootA.id, claimedTask.id],
                cancel: true,
            })
        ).status
    ).toBe(409);
    expect(((await call(alice.token, 'GET', path('tasks'))).body as BackendTaskBoard).tasks).toHaveLength(6);

    // Worker's own claiming chat can archive with cancel: true, releasing its claim.
    const workerBatch = await call(
        machine.credential.token,
        'POST',
        path('tasks/archive'),
        { taskIds: [claimedTask.id], cancel: true },
        header('cht_a')
    );
    expect(workerBatch.status).toBe(200);
    expect(workerBatch.body.archived).toEqual([claimedTask.id]);
    expect(workerBatch.body.canceled).toEqual([claimedTask.id]);
    expect(workerBatch.body.archivedAt).toBeGreaterThan(solo.body.task.archivedAt);
    expect((await call(alice.token, 'GET', path(`tasks/${claimedTask.id}`))).body.task.claim).toBeNull();

    // Atomic batch archive of multiple completed roots (including duplicate/overlapping child & already-archived task).
    const batch = await call(alice.token, 'POST', path('tasks/archive'), {
        taskIds: [doneRootA.id, doneChildA.id, doneRootB.key, alreadyArchived.id, doneRootA.id],
    });
    expect(batch.status).toBe(200);
    expect(batch.body.archived).toEqual([doneRootA.id, doneChildA.id, doneRootB.id]);
    expect(batch.body.canceled).toEqual([]);
    expect(batch.body.archivedAt).toBeGreaterThan(workerBatch.body.archivedAt);

    // Every task in the batch shares the exact same archivedAt.
    for (const id of [doneRootA.id, doneChildA.id, doneRootB.id]) {
        const detail = await call(alice.token, 'GET', path(`tasks/${id}`));
        expect(detail.body.task.archivedAt).toBe(batch.body.archivedAt);
    }

    // Open parent and its closed child stay on the board untouched.
    const board = (await call(alice.token, 'GET', path('tasks'))).body as BackendTaskBoard;
    expect(board.tasks.map(t => t.id)).toEqual([openParent.id, doneChildOfOpen.id]);

    // All-already-archived batch is idempotent and returns empty lists.
    const repeat = await call(alice.token, 'POST', path('tasks/archive'), {
        taskIds: [doneRootA.id, doneRootB.id],
    });
    expect(repeat.status).toBe(200);
    expect(repeat.body).toEqual({ archived: [], canceled: [], archivedAt: 0 });

    // Archive pagination paginates deterministically across tasks sharing one archivedAt.
    const page1 = await call(alice.token, 'GET', path('archive?limit=2'));
    expect(page1.body.tasks.map((t: BackendTask) => t.id)).toEqual([doneRootA.id, doneChildA.id]);
    expect(page1.body.nextCursor).toBe(`${batch.body.archivedAt}.${doneChildA.number}`);

    const page2 = await call(alice.token, 'GET', path(`archive?limit=2&after=${page1.body.nextCursor}`));
    expect(page2.body.tasks.map((t: BackendTask) => t.id)).toEqual([doneRootB.id, claimedTask.id]);

    // Unarchiving one root from the batch restores only that root and its child, leaving other batch roots archived.
    const restoredA = await call(alice.token, 'POST', path(`tasks/${doneRootA.id}/unarchive`));
    expect(restoredA.status).toBe(200);
    expect(restoredA.body.restored).toEqual([doneRootA.id, doneChildA.id]);
    expect((await call(alice.token, 'GET', path(`tasks/${doneRootB.id}`))).body.task.archivedAt).toBe(
        batch.body.archivedAt
    );
});

test.each([
    { kind: 'url', url: 'https://name:secret@example.com/build' },
    { kind: 'url', url: 'javascript:alert(1)' },
    { kind: 'url', url: 'https://example.com/' + 'a'.repeat(2048) },
    { kind: 'url', url: 'https://example.com', title: 'a'.repeat(201) },
])('rejects an invalid URL output without replacing existing outputs: %j', async output => {
    const { call, alice, space } = await fixture();
    const base = `spaces/${space.id}/tasks`;
    const created = await call(alice.token, 'POST', base, {
        title: 'Outputs',
        references: [{ folderId: 'app', path: 'src/' }],
    });
    expect((await call(alice.token, 'PATCH', `${base}/${created.body.id}`, { references: [output] })).status).toBe(400);
    expect((await call(alice.token, 'GET', `${base}/${created.body.id}`)).body.task.references).toEqual([
        { folderId: 'app', path: 'src/' },
    ]);
});

test('agent output edits preserve titled links, deduplicate URLs, and remove files or URLs', async () => {
    const { machine, space, url, alice, call } = await fixture();
    const tools = backendTaskTools(
        new BackendTaskClient(
            { projectId: 'prj_local', url, token: machine.credential.token, spaceId: space.id },
            { chatId: 'cht_outputs', runId: 'run_outputs' }
        ),
        run('cht_outputs', 'run_outputs')
    );
    const created = (await tool(tools, 'task_create').execute(
        {
            title: 'Outputs',
            references: ['app:dist/', '[Build](https://example.com/build)'],
        },
        signal
    )) as { task: { key: string } };
    const taskId = created.task.key;
    await tool(tools, 'task_update').execute(
        {
            taskId,
            addReferences: [
                'https://EXAMPLE.com:443/build',
                { kind: 'url', url: 'https://example.com/docs', title: 'Docs' },
            ],
        },
        signal
    );
    expect(
        ((await tool(tools, 'task_get').execute({ taskId }, signal)) as { task: { references: unknown[] } }).task
            .references
    ).toEqual(['app:dist/', '[Build](https://example.com/build)', '[Docs](https://example.com/docs)']);
    await tool(tools, 'task_update').execute(
        { taskId, removeReferences: ['app:dist/', '[Other title](https://EXAMPLE.com:443/build)'] },
        signal
    );
    expect((await call(alice.token, 'GET', `spaces/${space.id}/tasks/${taskId}`)).body.task.references).toEqual([
        { kind: 'url', url: 'https://example.com/docs', title: 'Docs' },
    ]);
    await expect(
        tool(tools, 'task_update').execute({ taskId, references: [], addReferences: ['https://example.com'] }, signal)
    ).rejects.toThrow();
    await tool(tools, 'task_update').execute({ taskId, references: [] }, signal);
    expect((await call(alice.token, 'GET', `spaces/${space.id}/tasks/${taskId}`)).body.task.references).toEqual([]);
});

test('location PR updates add deduplicated outputs and leave them when cleared or removed', async () => {
    const { call, alice, machine, space } = await fixture();
    const base = `spaces/${space.id}/tasks`;
    const created = await call(alice.token, 'POST', base, {
        title: 'PR',
        references: [{ folderId: 'app', path: 'src/' }],
    });
    const path = `${base}/${created.body.id}`;
    const headers = { 'x-clowdy-chat': 'cht_pr' };
    const added = await call(
        machine.credential.token,
        'POST',
        `${path}/locations`,
        { path: '/tmp/checkout', prUrl: 'https://GITHUB.com:443/o/r/pull/1' },
        headers
    );
    expect(added.status).toBe(200);
    const locationPath = `${path}/locations/${added.body.id}`;
    expect(
        (
            await call(
                machine.credential.token,
                'PATCH',
                locationPath,
                { prUrl: 'https://github.com/o/r/pull/1' },
                headers
            )
        ).status
    ).toBe(200);
    expect(
        (
            await call(
                machine.credential.token,
                'PATCH',
                locationPath,
                { prUrl: 'https://github.com/o/r/pull/2' },
                headers
            )
        ).status
    ).toBe(200);
    const detail = (await call(alice.token, 'GET', path)).body.task;
    expect(detail.references).toEqual([
        { folderId: 'app', path: 'src/' },
        { kind: 'url', url: 'https://github.com/o/r/pull/1' },
        { kind: 'url', url: 'https://github.com/o/r/pull/2' },
    ]);
    expect(detail.revision).toBe(created.body.revision + 2);
    expect(
        (await call(alice.token, 'GET', path)).body.events.filter(
            (event: { field: string }) => event.field === 'references'
        )
    ).toMatchObject([
        { kind: 'edited', actor: { kind: 'agent', chatId: 'cht_pr', machineId: machine.machine.id } },
        { kind: 'edited', actor: { kind: 'agent', chatId: 'cht_pr', machineId: machine.machine.id } },
    ]);
    expect(
        (await call(alice.token, 'PATCH', path, { expectedRevision: created.body.revision, references: [] })).status
    ).toBe(409);
    await call(machine.credential.token, 'PATCH', locationPath, { prUrl: null }, headers);
    expect((await call(alice.token, 'GET', path)).body.task.locations[0].prUrl).toBeUndefined();
    await call(machine.credential.token, 'DELETE', locationPath, undefined, headers);
    expect((await call(alice.token, 'GET', path)).body.task).toMatchObject({
        references: detail.references,
        locations: [],
    });
});

test('a full output list keeps newly declared and updated PR work locations', async () => {
    const { call, alice, machine, space } = await fixture();
    const references = Array.from({ length: 50 }, (_, i) => ({ folderId: 'app', path: `file${i}` }));
    const base = `spaces/${space.id}/tasks`;
    const created = await call(alice.token, 'POST', base, { title: 'Full', references });
    const path = `${base}/${created.body.id}`;
    const headers = { 'x-clowdy-chat': 'cht_full' };
    const added = await call(
        machine.credential.token,
        'POST',
        `${path}/locations`,
        { path: '/tmp/full', prUrl: 'https://example.com/pr/1' },
        headers
    );
    expect(added.status).toBe(200);
    expect(
        (
            await call(
                machine.credential.token,
                'PATCH',
                `${path}/locations/${added.body.id}`,
                { prUrl: 'https://example.com/pr/2' },
                headers
            )
        ).status
    ).toBe(200);
    const detail = (await call(alice.token, 'GET', path)).body;
    expect(detail.task).toMatchObject({
        references,
        revision: created.body.revision,
        locations: [{ path: '/tmp/full', prUrl: 'https://example.com/pr/2' }],
    });
    expect(detail.events.filter((event: { field: string }) => event.field === 'references')).toEqual([]);
});

test('agent outputs normalize files, update URL titles and accept local HTTP previews', async () => {
    const { machine, space, url, alice, call } = await fixture();
    const tools = backendTaskTools(
        new BackendTaskClient(
            { projectId: 'prj_local', url, token: machine.credential.token, spaceId: space.id },
            { chatId: 'cht_norm' }
        ),
        run('cht_norm')
    );
    const created = (await tool(tools, 'task_create').execute(
        { title: 'Preview', references: ['app:src', 'http://localhost:3000'] },
        signal
    )) as { task: { key: string } };
    const taskId = created.task.key;
    await tool(tools, 'task_update').execute(
        { taskId, addReferences: ['app:./src', '[Preview](http://LOCALHOST:3000)'] },
        signal
    );
    expect((await call(alice.token, 'GET', `spaces/${space.id}/tasks/${taskId}`)).body.task.references).toEqual([
        { folderId: 'app', path: 'src' },
        { kind: 'url', url: 'http://localhost:3000/', title: 'Preview' },
    ]);
    await tool(tools, 'task_update').execute(
        { taskId, addReferences: ['[Updated preview](http://localhost:3000)'], removeReferences: ['app:./src'] },
        signal
    );
    expect((await call(alice.token, 'GET', `spaces/${space.id}/tasks/${taskId}`)).body.task.references).toEqual([
        { kind: 'url', url: 'http://localhost:3000/', title: 'Updated preview' },
    ]);
    const refused = await call(
        machine.credential.token,
        'POST',
        `spaces/${space.id}/tasks/${taskId}/locations`,
        { path: '/tmp/http', prUrl: 'http://localhost:3000' },
        { 'x-clowdy-chat': 'cht_norm' }
    );
    expect(refused.status).toBe(400);
});

test.each(['bad URL', 'https://name:secret@example.com', 'file:///tmp/output'])(
    'agent object URLs fail with actionable errors: %s',
    async urlValue => {
        const { machine, space, url } = await fixture();
        const tools = backendTaskTools(
            new BackendTaskClient(
                { projectId: 'prj_local', url, token: machine.credential.token, spaceId: space.id },
                { chatId: 'cht_invalid' }
            ),
            run('cht_invalid')
        );
        await expect(
            tool(tools, 'task_create').execute({ title: 'Bad', references: [{ kind: 'url', url: urlValue }] }, signal)
        ).rejects.toMatchObject({
            code: 'invalid',
            message: 'The output URL must use HTTP or HTTPS without credentials',
        });
        await expect(
            tool(tools, 'task_update').execute(
                { taskId: 'CLO-1', references: [{ kind: 'url', url: urlValue }] },
                signal
            )
        ).rejects.toMatchObject({
            code: 'invalid',
            message: 'The output URL must use HTTP or HTTPS without credentials',
        });
    }
);
