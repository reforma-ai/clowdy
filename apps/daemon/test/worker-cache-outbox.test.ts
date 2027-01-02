import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ASSIGNEES_WITH_ROLES } from '@clowdy/protocol';

import {
    BackendMemoryClient,
    BackendTaskClient,
    backendLinkOf,
    closeWorkerStore,
    flushWorkerOutbox,
    workerStoreFor,
} from '../src/backend/client';
import {
    cachedSpaceBranchPrefix,
    SpaceSettingsPolicies,
    settingsForProject,
    spaceBranchPrefix,
} from '../src/backend/worker/settings';
import { backendTaskTools } from '../src/runs/backend-task-tools';

import type { BackendTask, BackendTaskBoard, BackendTaskDetail, MemoryNote, Run } from '@clowdy/protocol';

const cleanups: (() => void)[] = [];
afterEach(() => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture() {
    const dataDir = mkdtempSync(join(tmpdir(), 'clowdy-worker-cache-'));
    let unavailable = false;
    let conflict = false;
    let revoked = false;
    let refusalBody: string | undefined;
    let refusalDelayMs = 0;
    let forbidden: string | undefined;
    let delayWrite = false;
    let writeDelayMs = 0;
    let writeStarted: (() => void) | undefined;
    let attempts = 0;
    let heldRead: { start: () => void; wait: Promise<void> } | undefined;
    const requests: { method: string; path: string; key: string | null; body: Record<string, unknown> }[] = [];
    const dedup = new Map<string, unknown>();
    const board = {
        space: { id: 'space' },
        prefix: 'CLO',
        revision: 1,
        statuses: [
            { id: 'todo', name: 'Todo', category: 'todo' },
            { id: 'done', name: 'Done', category: 'done' },
        ],
        labels: [],
        tasks: [],
    } as unknown as BackendTaskBoard;
    const notes: MemoryNote[] = [];
    const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(request) {
            attempts++;
            if (unavailable) return Response.json({ error: 'unavailable' }, { status: 503 });
            if (revoked) {
                if (refusalDelayMs) await new Promise(resolve => setTimeout(resolve, refusalDelayMs));
                return refusalBody === undefined
                    ? Response.json({ error: 'unauthorized' }, { status: 401 })
                    : new Response(refusalBody, { status: 401 });
            }
            const path = new URL(request.url).pathname;
            const body =
                request.method === 'GET' || request.method === 'DELETE'
                    ? {}
                    : ((await request.json()) as Record<string, unknown>);
            const key = request.headers.get('idempotency-key');
            requests.push({ method: request.method, path, key, body });
            if (request.method !== 'GET' && writeStarted) {
                const started = writeStarted;
                writeStarted = undefined;
                started();
            }
            if (request.method !== 'GET' && conflict)
                return Response.json({ error: 'conflict', message: 'Revision changed' }, { status: 409 });
            if (request.method !== 'GET' && forbidden !== undefined && body.title === forbidden) {
                if (writeDelayMs) await new Promise(resolve => setTimeout(resolve, writeDelayMs));
                return Response.json({ error: 'forbidden' }, { status: 403 });
            }
            if (key && dedup.has(key)) return Response.json(dedup.get(key));
            if (path.includes('/assignees')) return Response.json([]);
            if (path.endsWith('/local-chats'))
                return Response.json({ taskId: path.split('/').at(-2), localChatId: 'chat', runStatus: 'running' });
            if (path.endsWith('/settings/resolved'))
                return Response.json({ values: { branchPrefix: 'team', archiveRetention: 30 } });
            if (path.endsWith('/memory') && request.method === 'GET') return Response.json({ notes });
            if (path.includes('/memory')) {
                let result: unknown;
                const noteId = path.split('/').at(-1)!;
                if (request.method === 'POST') {
                    const note = {
                        ...body,
                        id: 'note-server',
                        author: { kind: 'user', userId: 'owner' },
                        revision: 1,
                        createdAt: 1,
                        updatedAt: 1,
                    } as unknown as MemoryNote;
                    notes.push(note);
                    result = note;
                } else if (request.method === 'DELETE') {
                    notes.splice(
                        notes.findIndex(note => note.id === noteId),
                        1
                    );
                    result = { noteId };
                } else result = notes.find(note => note.id === noteId);
                if (key) dedup.set(key, result);
                return Response.json(result);
            }
            if (request.method === 'GET') {
                if (heldRead) {
                    const held = heldRead;
                    heldRead = undefined;
                    const snapshot = structuredClone(board);
                    held.start();
                    await held.wait;
                    return Response.json(snapshot);
                }
                return Response.json(board);
            }
            let task: BackendTask;
            if (request.method === 'POST') {
                task = {
                    ...body,
                    id: 'server-task',
                    number: 7,
                    key: 'CLO-7',
                    backendId: 'backend',
                    spaceId: 'space',
                    title: String(body.title),
                    description: '',
                    statusId: 'todo',
                    parentId: null,
                    dependsOn: [],
                    labelIds: [],
                    references: [],
                    assignees: [],
                    assigneeUserId: null,
                    createdBy: { kind: 'user', userId: 'owner' },
                    createdAt: 1,
                    updatedAt: 1,
                    closedAt: null,
                    archivedAt: null,
                    revision: 1,
                    claim: null,
                    locations: [],
                };
                board.tasks.push(task);
            } else {
                task = board.tasks.find(task => task.id === path.split('/').at(-1))!;
                Object.assign(task, body, { revision: task.revision + 1 });
            }
            if (key) dedup.set(key, structuredClone(task));
            if (writeDelayMs) await new Promise(resolve => setTimeout(resolve, writeDelayMs));
            if (delayWrite) {
                delayWrite = false;
                return Response.json({ error: 'unavailable' }, { status: 503 });
            }
            return Response.json(task);
        },
    });
    const pair = () => {
        const store = workerStoreFor(dataDir);
        if (!store.membership('backend'))
            store.saveMembership({
                backendId: 'backend',
                machineId: 'machine',
                url: `http://127.0.0.1:${server.port}`,
                token: 'credential',
                ca: null,
            });
        store.link('project', 'backend', 'space');
        return store;
    };
    pair();
    cleanups.push(() => {
        closeWorkerStore(dataDir);
        server.stop(true);
        rmSync(dataDir, { recursive: true, force: true });
    });
    return {
        dataDir,
        attempts: () => attempts,
        slowWrites: (delayMs: number) => {
            writeDelayMs = delayMs;
        },
        nextWrite: () =>
            new Promise<void>(resolve => {
                writeStarted = resolve;
            }),
        holdRead: () => {
            let start!: () => void;
            let release!: () => void;
            const started = new Promise<void>(resolve => {
                start = resolve;
            });
            const wait = new Promise<void>(resolve => {
                release = resolve;
            });
            heldRead = { start, wait };
            return { started, release };
        },
        requests,
        board,
        notes,
        pair,
        client: () =>
            new BackendTaskClient(backendLinkOf(dataDir, 'project')!, {
                chatId: 'chat',
                runId: 'run',
                ownerUserId: 'owner',
            }),
        offline: () => {
            unavailable = true;
        },
        online: () => {
            unavailable = false;
        },
        refuse: () => {
            conflict = true;
        },
        revoke: (value: boolean, options: { body?: string; delayMs?: number } = {}) => {
            revoked = value;
            refusalBody = options.body;
            refusalDelayMs = options.delayMs ?? 0;
        },
        forbid: (title: string) => {
            forbidden = title;
        },
        delay: () => {
            delayWrite = true;
        },
    };
}

test('board and optimistic queue survive restart and flush in order with provisional ID reconciliation', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    f.offline();
    const created = await f.client().request<BackendTask>('POST', '/tasks', { title: 'Offline task' });
    expect(created.id.startsWith('pending_')).toBe(true);
    await f.client().request('PATCH', `/tasks/${created.id}`, { title: 'Updated offline', expectedRevision: 1 });
    expect(f.pair().queuedWrites()).toHaveLength(2);
    closeWorkerStore(f.dataDir);
    const store = f.pair();
    expect((await f.client().request<BackendTaskBoard>('GET', '/tasks')).tasks[0].title).toBe('Updated offline');
    f.online();
    await flushWorkerOutbox(store);
    expect(store.queuedWrites()).toHaveLength(0);
    expect(f.board.tasks).toHaveLength(1);
    expect(f.board.tasks[0].title).toBe('Updated offline');
    const writes = f.requests.filter(request => request.method !== 'GET');
    expect(writes.map(request => request.method)).toEqual(['POST', 'PATCH']);
    expect(writes[1].path).toEndWith('/server-task');
    expect(writes.every(request => Boolean(request.key) && !('idempotencyKey' in request.body))).toBe(true);
    expect(store.taskBoard('backend', 'space', 'owner')?.tasks[0].key).toBe('CLO-7');
});

test('dropped response after commit retries the same idempotency key without duplicate creation', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    f.delay();
    await f.client().request('POST', '/tasks', { title: 'Once' });
    expect(f.pair().queuedWrites()).toHaveLength(1);
    await flushWorkerOutbox(f.pair());
    expect(f.board.tasks).toHaveLength(1);
    const writes = f.requests.filter(request => request.method === 'POST');
    expect(writes).toHaveLength(2);
    expect(writes[0].key).toBe(writes[1].key);
    expect(f.pair().queuedWrites()).toHaveLength(0);
});

test('409 stops retries, invalidates optimistic cache and retains failed dependent writes', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    f.offline();
    const created = await f.client().request<BackendTask>('POST', '/tasks', { title: 'Refused' });
    f.pair().recordLocalTask('backend', 'space', 'chat', created.id);
    await f.client().request('PATCH', `/tasks/${created.id}`, { title: 'Dependent' });
    f.online();
    f.refuse();
    await flushWorkerOutbox(f.pair());
    await flushWorkerOutbox(f.pair());
    expect(f.pair().queuedWrites()).toHaveLength(0);
    expect(
        f
            .pair()
            .queuedWrites('backend', true)
            .map(write => write.state)
    ).toEqual(['failed', 'failed']);
    expect(f.pair().taskBoard('backend', 'space', 'owner')).toBeUndefined();
    expect(f.pair().localTasks('backend', 'chat', 'space')).toHaveLength(0);
    expect(f.requests.filter(request => request.method === 'POST')).toHaveLength(1);
});

test('a setting nobody chose for a Space leaves the choice of this computer', async () => {
    const f = fixture();
    const store = f.pair();
    const policies = new SpaceSettingsPolicies(f.dataDir).policies;
    const answer = (sources: Record<string, string>) =>
        store.cacheResponse('backend', 'space', '', '/v1/spaces/space/settings/resolved', {
            values: { branchPrefix: 'clowdy', archiveRetention: 30 },
            sources,
        });
    answer({ branchPrefix: 'default', archiveRetention: 'default' });
    expect(cachedSpaceBranchPrefix(f.dataDir, 'project')).toBeUndefined();
    expect(policies.of('project')).toBeUndefined();
    expect(policies.all()).toEqual([]);

    answer({ branchPrefix: 'space', archiveRetention: 'team' });
    expect(cachedSpaceBranchPrefix(f.dataDir, 'project')).toBe('clowdy');
    expect(policies.of('project')).toBe(30);

    answer({ branchPrefix: 'default', archiveRetention: 'default' });
    store.releaseSpace('backend', 'space');
    expect(policies.atLeast('project')).toBeUndefined();
});

test('memory index and bodies, queued create/delete and resolved settings survive restart', async () => {
    const f = fixture();
    await settingsForProject(f.dataDir, 'project');
    const memory = () =>
        BackendMemoryClient.personal(f.pair().membership('backend')!, { ownerUserId: 'owner' }, f.pair(), 'backend');
    await memory().list();
    f.offline();
    const note = await memory().create({
        name: 'Preference',
        description: 'Style',
        type: 'feedback',
        body: 'Keep it plain',
    });
    closeWorkerStore(f.dataDir);
    f.pair();
    expect((await memory().list()).notes[0].name).toBe('Preference');
    expect((await memory().read(note.id)).body).toBe('Keep it plain');
    expect(cachedSpaceBranchPrefix(f.dataDir, 'project')).toBe('team');
    expect(new SpaceSettingsPolicies(f.dataDir).policies.of('project')).toBe(30);
    await memory().remove(note.id);
    expect((await memory().list()).notes).toHaveLength(0);
    f.online();
    await flushWorkerOutbox(f.pair());
    expect(f.notes).toHaveLength(0);
    expect(f.pair().queuedWrites()).toHaveLength(0);
});

test('cache is scoped to the chat owner and cleared on pairing credential changes', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    const store = f.pair();
    expect(store.taskBoard('backend', 'space', 'other-user')).toBeUndefined();
    store.saveMembership({ ...store.membership('backend')!, token: 'replacement' });
    expect(store.taskBoard('backend', 'space', 'owner')).toBeUndefined();
});

test('task_create tool works completely offline from durable board and assignee cache after restart', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    await f.client().request('GET', ASSIGNEES_WITH_ROLES);
    f.offline();
    closeWorkerStore(f.dataDir);
    const store = f.pair();
    const run = { id: 'run', chatId: 'chat' } as Run;
    const tools = backendTaskTools(f.client(), run, {
        record: taskId => {
            store.recordLocalTask('backend', 'space', 'chat', taskId);
        },
        taskIds: () => store.localTasks('backend', 'chat', 'space'),
    });
    const create = tools.find(tool => tool.name === 'task_create')!;
    const before = f.attempts();
    const result = (await create.execute({ title: 'Offline from tool' }, new AbortController().signal)) as {
        task: BackendTask;
        linked?: unknown;
    };
    expect(result.task.title).toBe('Offline from tool');
    expect(result.linked).toBeUndefined();
    expect(f.attempts() - before).toBe(1);
    expect(store.localTasks('backend', 'chat', 'space')).toEqual([result.task.id]);
    f.online();
    await flushWorkerOutbox(store);
    expect(store.localTasks('backend', 'chat', 'space')).toEqual(['server-task']);
    await f.client().request('PATCH', `/tasks/${result.task.id}`, { title: 'Alias survived' });
    expect(f.board.tasks[0].title).toBe('Alias survived');
});

test('a read started before an acknowledged write cannot overwrite the updated cache', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    const hold = f.holdRead();
    const staleRead = f.client().request<BackendTaskBoard>('GET', '/tasks');
    await hold.started;
    await f.client().request('POST', '/tasks', { title: 'Newer write' });
    hold.release();
    expect((await staleRead).tasks[0].title).toBe('Newer write');
    expect(f.pair().taskBoard('backend', 'space', 'owner')?.tasks[0].title).toBe('Newer write');
});

test('offline archive removes a subtree from the board and unarchive restores its entire batch', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    const root = await f.client().request<BackendTask>('POST', '/tasks', { title: 'Root' });
    const child = { ...root, id: 'child', key: 'CLO-8', number: 8, title: 'Child', parentId: root.id };
    f.board.tasks.push(child);
    await f.client().request('GET', '/tasks');
    f.offline();
    const archived = await f
        .client()
        .request<{ archived: string[] }>('POST', `/tasks/${root.id}/archive`, { cancel: true });
    expect(archived.archived).toEqual([root.id, child.id]);
    expect((await f.client().request<BackendTaskBoard>('GET', '/tasks')).tasks).toHaveLength(0);
    expect((await f.client().request<BackendTaskDetail>('GET', `/tasks/${child.id}`)).task.archivedAt).not.toBeNull();
    const restored = await f.client().request<{ restored: string[] }>('POST', `/tasks/${root.id}/unarchive`);
    expect(restored.restored.sort()).toEqual([root.id, child.id].sort());
    expect((await f.client().request<BackendTaskBoard>('GET', '/tasks')).tasks).toHaveLength(2);
});

test('repeating a queued idempotency key replays optimism once and rejects changed payloads', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    f.offline();
    const body = { title: 'Only once', idempotencyKey: 'same-key' };
    const first = await f.client().request<BackendTask>('POST', '/tasks', body);
    const repeated = await f
        .client()
        .request<BackendTask>('POST', '/tasks', { idempotencyKey: 'same-key', title: 'Only once' });
    expect(repeated.id).toBe(first.id);
    expect(f.pair().queuedWrites()).toHaveLength(1);
    expect(f.pair().taskBoard('backend', 'space', 'owner')?.tasks).toHaveLength(1);
    await expect(f.client().request('POST', '/tasks', { ...body, title: 'Different' })).rejects.toMatchObject({
        code: 'conflict',
    });
});

test('identical supplied keys in different actor scopes cannot collide or remap each other', async () => {
    const f = fixture();
    const other = new BackendTaskClient(backendLinkOf(f.dataDir, 'project')!, { ownerUserId: 'other' });
    await f.client().request('GET', '/tasks');
    await other.request('GET', '/tasks');
    f.offline();
    const first = await f
        .client()
        .request<BackendTask>('POST', '/tasks', { title: 'Owner', idempotencyKey: 'shared-key' });
    const second = await other.request<BackendTask>('POST', '/tasks', { title: 'Other', idempotencyKey: 'shared-key' });
    expect(first.id).not.toBe(second.id);
    const store = f.pair();
    store.remapCachedId('backend', first.id, 'canonical-owner');
    expect(store.taskBoard('backend', 'space', 'owner')?.tasks[0].id).toBe('canonical-owner');
    expect(store.taskBoard('backend', 'space', 'other')?.tasks[0].id).toBe(second.id);
    expect(store.queuedWrites()).toHaveLength(2);
});

test('deleted notes return not_found offline and name reads follow cached bodies', async () => {
    const f = fixture();
    const memory = BackendMemoryClient.personal(
        f.pair().membership('backend')!,
        { ownerUserId: 'owner' },
        f.pair(),
        'backend'
    );
    await memory.list();
    f.offline();
    const note = await memory.create({ name: 'Name', description: '', type: 'feedback', body: 'Cached body' });
    expect((await memory.read('Name')).body).toBe('Cached body');
    await memory.remove(note.id);
    await expect(memory.read(note.id)).rejects.toMatchObject({ code: 'not_found' });
});

test('concurrent dependent callers receive the permanent error instead of discarded optimism', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    f.refuse();
    const results = await Promise.allSettled([
        f.client().request('POST', '/tasks', { title: 'First' }),
        f.client().request('POST', '/tasks', { title: 'Second' }),
    ]);
    expect(results.map(result => result.status)).toEqual(['rejected', 'rejected']);
    expect(f.pair().queuedWrites()).toHaveLength(0);
});

test('relinking a project never carries branch prefixes or retention from the previous Space or backend', async () => {
    const f = fixture();
    await settingsForProject(f.dataDir, 'project');
    const store = f.pair();
    const policies = new SpaceSettingsPolicies(f.dataDir).policies;
    expect(cachedSpaceBranchPrefix(f.dataDir, 'project')).toBe('team');
    expect(policies.of('project')).toBe(30);
    f.offline();
    store.link('project', 'backend', 'new-space');
    expect(cachedSpaceBranchPrefix(f.dataDir, 'project')).toBe('clowdy');
    expect(await spaceBranchPrefix(f.dataDir, 'project')).toBe('clowdy');
    expect(policies.of('project')).toBe('never');
    expect(policies.all()).toEqual(['never']);
    store.saveMembership({ ...store.membership('backend')!, backendId: 'other-backend' });
    store.link('project', 'other-backend', 'space');
    expect(cachedSpaceBranchPrefix(f.dataDir, 'project')).toBe('clowdy');
    expect(await spaceBranchPrefix(f.dataDir, 'project')).toBe('clowdy');
    expect(policies.of('project')).toBe('never');
    store.link('project', 'backend', 'space');
    expect(cachedSpaceBranchPrefix(f.dataDir, 'project')).toBe('team');
    expect(policies.of('project')).toBe(30);
    store.unlink('project');
    expect(cachedSpaceBranchPrefix(f.dataDir, 'project')).toBeUndefined();
    expect(policies.of('project')).toBeUndefined();
    expect(policies.all()).toEqual([]);
    expect(policies.atLeast('project')).toBeUndefined();

    // Deleted on the backend: its archived chats stay as long as the Space kept them, or for good when that was never read.
    store.link('project', 'backend', 'space');
    store.releaseSpace('backend', 'space');
    expect(policies.of('project')).toBeUndefined();
    expect(policies.atLeast('project')).toBe(30);
    store.link('project', 'backend', 'new-space');
    store.releaseSpace('backend', 'new-space');
    expect(policies.atLeast('project')).toBe('never');
});

test('an agent write waits at most one deadline while a slow older FIFO batch continues flushing', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    const task = await f.client().request<BackendTask>('POST', '/tasks', { title: 'Initial' });
    f.offline();
    for (const title of ['Older one', 'Older two', 'Older three'])
        await f.client().request('PATCH', `/tasks/${task.id}`, { title });
    f.online();
    f.slowWrites(700);
    const firstStarted = f.nextWrite();
    let flushFinished = false;
    const flushing = flushWorkerOutbox(f.pair()).then(result => {
        flushFinished = true;
        return result;
    });
    await firstStarted;
    const secondStarted = f.nextWrite();
    await secondStarted;
    const startedAt = performance.now();
    const newest = { title: 'Newest agent write', idempotencyKey: 'newest-write' };
    const [result, repeated] = await Promise.all([
        f.client().request<BackendTask>('PATCH', `/tasks/${task.id}`, newest),
        f.client().request<BackendTask>('PATCH', `/tasks/${task.id}`, newest),
    ]);
    expect(performance.now() - startedAt).toBeLessThan(1800);
    expect(result.title).toBe('Newest agent write');
    expect(repeated).toEqual(result);
    expect(flushFinished).toBe(false);
    expect(f.pair().queuedWrites().length).toBeGreaterThan(0);
    await flushing;
    expect(f.pair().queuedWrites()).toHaveLength(0);
    expect(f.board.tasks[0].title).toBe('Newest agent write');
});

test('unrelated writes and memory caches survive a 409, slow drains (>1.5s) finish, and 401 keeps pending writes', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    const memory = () =>
        BackendMemoryClient.personal(f.pair().membership('backend')!, { ownerUserId: 'owner' }, f.pair(), 'backend');
    await memory().list();

    // Queue a valid task creation first, then a slow link drain (> 1.5s) must finish cleanly.
    f.offline();
    const slowTask = await f.client().request<BackendTask>('POST', '/tasks', { title: 'Slow create' });
    expect(slowTask.id.startsWith('pending_')).toBe(true);
    f.online();
    f.slowWrites(1700);
    await flushWorkerOutbox(f.pair());
    expect(f.pair().queuedWrites()).toHaveLength(0);
    expect(f.board.tasks.some(item => item.title === 'Slow create')).toBe(true);

    // Re-pairing with a new token on the same URL must keep queued outbox writes.
    f.slowWrites(0);
    f.offline();
    const kept = await f.client().request<BackendTask>('POST', '/tasks', { title: 'Kept on re-pair' });
    f.pair().saveMembership({ ...f.pair().membership('backend')!, token: 'refreshed-token' });
    expect(
        f
            .pair()
            .queuedWrites()
            .some(item => item.optimistic && (item.optimistic as { id?: string }).id === kept.id)
    ).toBe(true);
    f.online();
    await flushWorkerOutbox(f.pair());
    expect(f.board.tasks.some(item => item.title === 'Kept on re-pair')).toBe(true);
});

test('refused credentials fail the write being made and keep the ones queued before', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    f.offline();
    await f.client().request<BackendTask>('POST', '/tasks', { title: 'Queued offline' });
    f.online();
    f.revoke(true);
    // The rest after the outage is over once the worker looks at the backend again.
    await flushWorkerOutbox(f.pair());

    const refused = f.client().request<BackendTask>('POST', '/tasks', { title: 'Refused' });
    await expect(refused).rejects.toMatchObject({ code: 'unauthorized' });
    expect(f.pair().queuedWrites('backend', true)).toMatchObject([{ body: { title: 'Queued offline' } }]);

    f.revoke(false);
    f.pair().saveMembership({ ...f.pair().membership('backend')!, token: 'paired-again' });
    await flushWorkerOutbox(f.pair());
    expect(f.board.tasks.map(task => task.title)).toEqual(['Queued offline']);
    const accepted = await f.client().request<BackendTask>('POST', '/tasks', { title: 'After pairing again' });
    expect(accepted.id).toBe('server-task');
});

test('credentials refused while the write is sent leave nothing of it behind', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    f.revoke(true);
    await expect(f.client().request('POST', '/tasks', { title: 'Refused' })).rejects.toMatchObject({
        code: 'unauthorized',
    });
    expect(f.pair().queuedWrites('backend', true)).toHaveLength(0);
    f.revoke(false);
    await flushWorkerOutbox(f.pair());
    expect(f.board.tasks).toHaveLength(0);
});

test('a write the backend forbids fails alone and does not hold the ones behind it', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    f.offline();
    await f.client().request<BackendTask>('POST', '/tasks', { title: 'Forbidden' });
    await f.client().request<BackendTask>('POST', '/tasks', { title: 'Allowed' });
    f.online();
    f.forbid('Forbidden');
    await flushWorkerOutbox(f.pair());
    expect(f.board.tasks.map(task => task.title)).toEqual(['Allowed']);
    expect(f.pair().queuedWrites('backend', true)).toMatchObject([{ state: 'failed', body: { title: 'Forbidden' } }]);
});

test('a 401 that is not JSON keeps the queue as well', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    f.offline();
    await f.client().request<BackendTask>('POST', '/tasks', { title: 'Queued offline' });
    f.online();
    f.revoke(true, { body: '<html>Sign in</html>' });
    await flushWorkerOutbox(f.pair());
    expect(f.pair().queuedWrites()).toHaveLength(1);
});

test('recording a chat on a task created before a slow refusal leaves the task on the board', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    f.revoke(true, { delayMs: 1700 });
    const created = await f.client().request<BackendTask>('POST', '/tasks', { title: 'Answered late' });
    await expect(f.client().request('POST', `/tasks/${created.id}/local-chats`, {})).rejects.toMatchObject({
        code: 'unauthorized',
    });
    const board = await f.client().request<BackendTaskBoard>('GET', '/tasks');
    expect(board.tasks.map(task => task.title)).toEqual(['Answered late']);
    expect(f.pair().queuedWrites()).toHaveLength(1);
});

test('an outage after a refusal queues writes again', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    f.revoke(true);
    await expect(f.client().request('POST', '/tasks', { title: 'Refused' })).rejects.toThrow();
    f.revoke(false);
    f.offline();
    const realNow = Date.now;
    // Past the rest that followed the refusal, so the read asks the backend and meets the outage.
    Date.now = () => realNow() + 31_000;
    try {
        await expect(f.client().request('GET', '/tasks')).rejects.toMatchObject({ code: 'unavailable' });
        f.pair().cacheResponse('backend', 'space', 'owner', '/v1/spaces/space/tasks', f.board);
        const queued = await f.client().request<BackendTask>('POST', '/tasks', { title: 'Queued' });
        expect(queued.id.startsWith('pending_')).toBe(true);
    } finally {
        Date.now = realNow;
    }
});

test('a write forbidden to the old credentials is tried again with the new ones', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    f.offline();
    await f.client().request<BackendTask>('POST', '/tasks', { title: 'Forbidden' });
    f.online();
    f.forbid('Forbidden');
    f.slowWrites(200);
    const started = f.nextWrite();
    const flight = flushWorkerOutbox(f.pair());
    await started;
    f.pair().saveMembership({ ...f.pair().membership('backend')!, token: 'paired-again' });
    await flight;
    expect(f.pair().queuedWrites()).toHaveLength(1);
});

test('two calls with one key are both refused', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    f.revoke(true);
    const create = () => f.client().request('POST', '/tasks', { title: 'Once', idempotencyKey: 'key-1' });
    const answers = await Promise.allSettled([create(), create()]);
    expect(answers.map(answer => answer.status)).toEqual(['rejected', 'rejected']);
    expect(f.pair().queuedWrites('backend', true)).toHaveLength(0);
});

test('offline changes of the assignees show at once, with the names the device knows, and keep who is on the task', async () => {
    const f = fixture();
    await f.client().request('GET', '/tasks');
    const ada = { kind: 'user' as const, id: 'ada', name: 'Ada' };
    f.board.tasks.push({ ...(await f.client().request<BackendTask>('POST', '/tasks', { title: 'Docs' })) });
    f.board.tasks = [{ ...f.board.tasks[0], assignees: [ada] }];
    await f.client().request('GET', '/tasks');
    f.offline();
    const { id } = f.board.tasks[0];
    const added = await f.client().request<BackendTask>('PATCH', `/tasks/${id}`, {
        addAssignees: [{ kind: 'role', id: 'writer' }],
    });
    expect(added.assignees).toEqual([ada, { kind: 'role', id: 'writer', name: 'writer' }]);
    expect(added.assigneeUserId).toBe('ada');
    const left = await f.client().request<BackendTask>('PATCH', `/tasks/${id}`, { removeAssignees: [ada] });
    expect(left.assignees.map(item => item.id)).toEqual(['writer']);
    expect(left.assigneeUserId).toBeNull();
});

test('an offline change of the one person of a task on an older server shows at once', async () => {
    const f = fixture();
    const { assignees: _none, ...older } = await f.client().request<BackendTask>('POST', '/tasks', { title: 'Docs' });
    f.board.tasks = [{ ...older, assigneeUserId: 'ada' } as BackendTask];
    await f.client().request('GET', '/tasks');
    f.offline();
    const change = (body: object) => f.client().request<BackendTask>('PATCH', `/tasks/${older.id}`, body);
    expect((await change({ title: 'Renamed' })).assignees.map(({ id }) => id)).toEqual(['ada']);
    expect((await change({ assigneeUserId: 'bob' })).assignees.map(({ id }) => id)).toEqual(['bob']);
    expect(await change({ assigneeUserId: null })).toMatchObject({ assignees: [], assigneeUserId: null });
});
