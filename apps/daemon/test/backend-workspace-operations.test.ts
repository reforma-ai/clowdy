import { afterAll, afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    BACKEND_WORKSPACE_BASE_OPERATIONS,
    BACKEND_WORKSPACE_CONFIRMATION,
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    MAX_BACKEND_WORKSPACE_JSON_BYTES,
} from '@clowdy/protocol';

import { connectWorkspace } from '../src/backend/worker/workspace';
import { encodeChunk } from '../src/backend/workspace/wire';
import { cleanup, closeFixtures, fixture } from './backend-workspace-fixture';
import { openFolder } from './fs-helpers';
import { cleanTempDirs, makeRepo, tempDir } from './helpers';

import type { BackendWorkspaceRoute, BackendWorkspaceSession } from '@clowdy/protocol';
import type { WorkerMembership } from '../src/backend/worker/store';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

type Fixture = Awaited<ReturnType<typeof fixture>>;
const post = (body: unknown) => ({
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
});

/** The same request remotely and natively: equal status, content type and JSON. */
async function same(f: Fixture, target: string, method = 'GET', init: RequestInit = {}) {
    const remote = await f.remote(f.client.token, f.session.id, target, method, init);
    const local = await f.h.fetch(`/v1/${target}`, { ...init, method });
    const remoteBody = await remote.text();
    const localBody = await local.text();
    expect({ target, status: remote.status, type: remote.headers.get('content-type') }).toEqual({
        target,
        status: local.status,
        type: local.headers.get('content-type'),
    });
    expect(JSON.parse(remoteBody)).toEqual(JSON.parse(localBody));
    return { status: remote.status, body: JSON.parse(remoteBody) };
}

test('find, search, folder creation, move, copy, delete and path resolution match the native daemon', async () => {
    const f = await fixture();
    const folder = openFolder(f.h, {
        'a.txt': 'alpha',
        'src/b.ts': 'const needle = 1;\n',
        'src/c.ts': 'export {};\n',
        'docs/readme.md': '# needle\n',
    });
    const p = folder.project.id;
    const at = { folderId: folder.folderId };
    const q = (params: Record<string, string>) => new URLSearchParams({ ...at, ...params });

    expect((await same(f, `projects/${p}/fs/find?${q({ query: 'b.ts' })}`)).body).toEqual(['src/b.ts']);
    const found = await same(f, `projects/${p}/fs/search`, 'POST', post({ ...at, query: 'needle' }));
    expect(found.body.files.map((file: { path: string }) => file.path)).toEqual(['docs/readme.md', 'src/b.ts']);
    expect((await same(f, `projects/${p}/path/resolve?${q({ path: 'src/b.ts' })}`)).body).toMatchObject({
        kind: 'file',
        relative: 'src/b.ts',
    });
    await same(f, `projects/${p}/path/resolve?${q({ path: '' })}`);
    await same(f, `projects/${p}/path/resolve?${q({ path: 'missing/x.ts' })}`);

    const op = (name: string, body: unknown) =>
        f.remote(f.client.token, f.session.id, `projects/${p}/fs/${name}`, 'POST', post(body));
    const ok = async (response: Response) => {
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ok: true });
    };
    await ok(await op('folder', { ...at, path: 'made/deep' }));
    expect(existsSync(join(folder.dir, 'made/deep'))).toBe(true);
    await ok(await op('copy', { ...at, copies: [{ from: 'src', to: 'src2' }] }));
    expect(readFileSync(join(folder.dir, 'src2/b.ts'), 'utf8')).toBe('const needle = 1;\n');
    await ok(await op('move', { ...at, moves: [{ from: 'a.txt', to: 'moved/a.txt' }] }));
    expect(existsSync(join(folder.dir, 'a.txt'))).toBe(false);
    expect(readFileSync(join(folder.dir, 'moved/a.txt'), 'utf8')).toBe('alpha');

    // Refusals that change nothing come back with the native status and body.
    const conflict = await same(
        f,
        `projects/${p}/fs/move`,
        'POST',
        post({ ...at, moves: [{ from: 'src/c.ts', to: 'src2/c.ts' }] })
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.details).toMatchObject({ reason: 'exists' });
    const missing = await same(f, `projects/${p}/fs/copy`, 'POST', post({ ...at, copies: [{ from: 'no', to: 'x' }] }));
    expect(missing.status).toBe(404);

    await ok(await op('delete', { ...at, paths: ['src2', 'moved/a.txt'] }));
    expect(existsSync(join(folder.dir, 'src2'))).toBe(false);
    expect(existsSync(join(folder.dir, 'moved/a.txt'))).toBe(false);

    // The remote policy refuses before the machine: nothing changes.
    for (const [name, body] of [
        ['delete', { ...at, paths: [''] }],
        ['delete', { ...at, paths: ['../outside'] }],
        ['move', { ...at, moves: [{ from: '/etc/hosts', to: 'hosts' }] }],
        ['copy', { ...at, copies: [{ from: 'src', to: 'src3' }], recursive: true }],
        ['folder', { ...at, path: '~/x', workspaceId: '../w' }],
        ['search', { ...at, query: '' }],
        ['delete', '{"folderId":'],
    ] as const)
        expect({ name, status: (await op(name, body)).status }).toEqual({ name, status: 400 });
    expect(existsSync(join(folder.dir, 'src/c.ts'))).toBe(true);
    expect(existsSync(join(folder.dir, 'src3'))).toBe(false);
    const huge = await op('delete', {
        ...at,
        paths: Array.from({ length: 300 }, (_, i) => `${'x'.repeat(4000)}${i}`),
    });
    expect(huge.status).toBe(413);
    expect(MAX_BACKEND_WORKSPACE_JSON_BYTES).toBeLessThan(300 * 4000);
    for (const target of [
        `projects/${p}/path/resolve?${q({ path: folder.dir.slice(1) })}`.replace('path=', 'path=%2F'),
        `projects/${p}/path/resolve?${q({ path: '~' })}`,
        `projects/${p}/fs/search?${q({ query: 'needle' })}`,
        // A targeted worktree read names an absolute path; a relative one or a path without its folder is refused.
        `projects/${p}/worktrees?folderId=${folder.folderId}&path=${encodeURIComponent(folder.dir.slice(1))}`,
        `projects/${p}/worktrees?path=${encodeURIComponent(folder.dir)}`,
    ])
        expect((await f.remote(f.client.token, f.session.id, target)).status).toBe(400);
});

test('project, worktree, document, chat, task and git reads match the native daemon', async () => {
    const f = await fixture();
    const repo = makeRepo(tempDir('repo'));
    writeFileSync(join(repo, 'README.md'), '# Test\n\nChanged\n');
    writeFileSync(join(repo, 'new.ts'), 'export const x = 1;\n');
    const { project } = f.h.ok('project.add', { folders: [repo] });
    const p = project.id;
    const folderId = project.folders[0].id;
    const { chat } = f.h.ok('chat.create', { projectId: p });
    const { task } = f.h.ok('task.create', { projectId: p, title: 'Remote read' });
    f.h.ok('task.comment.add', { taskId: task.id, body: 'Seen remotely' });
    const g = (path: string, params: Record<string, string> = {}) =>
        `projects/${p}/git${path}?${new URLSearchParams({ folderId, ...params })}`;

    const targets = [
        `projects/${p}/snapshot`,
        `projects/${p}/worktrees`,
        `projects/${p}/worktrees?fresh=1`,
        `projects/${p}/docs`,
        `projects/${p}/files?query=READ&limit=10`,
        `chats/${chat.id}/items`,
        `chats/${chat.id}/items?after=0`,
        `tasks/${task.id}/detail`,
        `projects/${p}/tasks/${task.key}/detail`,
        `tasks/${task.id}/comments?limit=5`,
        `projects/${p}/archived-tasks?limit=5`,
        g(''),
        g('/head'),
        g('/status'),
        g('/changes', { scope: 'uncommitted' }),
        g('/changes', { scope: 'all' }),
        g('/branches'),
        g('/file', { scope: 'uncommitted', path: 'README.md' }),
        g('/viewed', { scope: 'uncommitted' }),
        // Native refusals keep their status and body.
        `tasks/tsk_missing/detail`,
        g('/file', { scope: 'commit:0000000', path: 'README.md' }),
    ];
    for (const target of targets) await same(f, target);
    const status = await same(f, g('/status'));
    expect(JSON.stringify(status.body)).toContain('new.ts');
    const file = await same(f, g('/file', { scope: 'uncommitted', path: 'README.md' }));
    expect(JSON.stringify(file.body)).toContain('Changed');
    const comments = await same(f, `tasks/${task.id}/comments?limit=5`);
    expect(JSON.stringify(comments.body)).toContain('Seen remotely');
});

/** A worker socket the test drives by hand, on a machine paired with the fixture's backend. */
async function handWorker(f: Fixture, operations: readonly string[] | 'echo') {
    const paired = f.machines.pair({
        code: f.machines.createPairing(f.client.principal).code,
        machineKey: `hand-${crypto.randomUUID()}`,
        name: 'Hand worker',
        platform: 'darwin',
        arch: 'arm64',
    });
    const frames: Record<string, unknown>[] = [];
    const socket = new WebSocket(`${f.url.replace('http:', 'ws:')}/v1/workspace-worker/connect`, {
        headers: { authorization: `Bearer ${paired.credential.token}`, 'x-clowdy-backend-protocol': '1' },
    } as unknown as string[]);
    cleanup.push(() => socket.close());
    let bound: Record<string, unknown> | undefined;
    const send = (message: Record<string, unknown>) =>
        socket.send(JSON.stringify({ ...message, backendId: f.store.backendId, machineId: paired.machine.id }));
    socket.onmessage = event => {
        if (typeof event.data !== 'string') return;
        const message = JSON.parse(event.data);
        frames.push(message);
        if (message.type === 'bound') {
            bound = message;
            send({ type: 'ready', operations: operations === 'echo' ? message.operations : operations });
        }
    };
    let opened: Response | undefined;
    for (let i = 0; i < 100; i++) {
        opened = await f.call(f.client.token, `/v1/machines/${paired.machine.id}/workspace-sessions`, 'POST');
        if (opened.ok) break;
        await Bun.sleep(10);
    }
    expect(opened!.status).toBe(200);
    const session = (await opened!.json()) as BackendWorkspaceSession;
    return { session, frames, send, socket, bound: () => bound };
}

test('a worker from before negotiation keeps the base operations, and newer ones never reach it', async () => {
    const f = await fixture();
    const old = await handWorker(f, BACKEND_WORKSPACE_BASE_OPERATIONS);
    expect(old.bound()?.operations).toEqual([...BACKEND_WORKSPACE_LIVE_OPERATIONS]);
    expect(old.session.operations).toEqual([...BACKEND_WORKSPACE_BASE_OPERATIONS]);
    const refused = [
        await f.remote(
            f.client.token,
            old.session.id,
            'projects/prj_1/fs/delete',
            'POST',
            post({ folderId: 'fld_1', paths: ['a'] })
        ),
        await f.remote(f.client.token, old.session.id, 'projects/prj_1/git/status?folderId=fld_1'),
        await f.remote(
            f.client.token,
            old.session.id,
            'commands',
            'POST',
            post({
                type: 'project.add',
                requestId: 'old-worker-command',
                name: 'Refused',
            })
        ),
    ];
    for (const response of refused) {
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
            error: 'invalid',
            message: 'This machine does not support this workspace request',
        });
    }
    expect(old.frames.some(frame => frame.type === 'request')).toBe(false);

    // A base operation still goes through to the old worker.
    const health = f.remote(f.client.token, old.session.id, 'health');
    for (let i = 0; i < 100 && !old.frames.some(frame => frame.type === 'request'); i++) await Bun.sleep(10);
    const request = old.frames.find(frame => frame.type === 'request')!;
    expect(request).toMatchObject({ operation: 'health', method: 'GET', target: '/v1/health', body: false });
    old.send({ type: 'response', id: request.id, status: 200, headers: { 'content-type': 'application/json' } });
    old.socket.send(encodeChunk(request.id as string, new TextEncoder().encode('{"ok":true}')));
    old.send({ type: 'end', id: request.id });
    expect(await (await health).json()).toEqual({ ok: true });
});

test('a worker offering an unknown operation is disconnected', async () => {
    const f = await fixture();
    const paired = f.machines.pair({
        code: f.machines.createPairing(f.client.principal).code,
        machineKey: 'unknown-op',
        name: 'Unknown',
        platform: 'darwin',
        arch: 'arm64',
    });
    const socket = new WebSocket(`${f.url.replace('http:', 'ws:')}/v1/workspace-worker/connect`, {
        headers: { authorization: `Bearer ${paired.credential.token}`, 'x-clowdy-backend-protocol': '1' },
    } as unknown as string[]);
    const closed = new Promise<number>(resolve => {
        socket.onclose = event => resolve(event.code);
    });
    socket.onmessage = event => {
        if (JSON.parse(String(event.data)).type === 'bound')
            socket.send(
                JSON.stringify({
                    type: 'ready',
                    backendId: f.store.backendId,
                    machineId: paired.machine.id,
                    operations: ['health', 'commands'],
                })
            );
    };
    expect(await closed).toBe(4002);
    expect((await f.call(f.client.token, `/v1/machines/${paired.machine.id}/workspace-sessions`, 'POST')).status).toBe(
        409
    );
});

test('a client that gives up on a slow operation cancels it on the worker and frees its slot', async () => {
    const f = await fixture();
    const worker = await handWorker(f, 'echo');
    expect(worker.session.operations).toEqual([...BACKEND_WORKSPACE_LIVE_OPERATIONS]);
    const abort = new AbortController();
    const search = f.remote(f.client.token, worker.session.id, 'projects/prj_1/fs/search', 'POST', {
        ...post({ folderId: 'fld_1', query: 'slow' }),
        signal: abort.signal,
    });
    for (let i = 0; i < 100 && !worker.frames.some(frame => frame.type === 'end'); i++) await Bun.sleep(10);
    const request = worker.frames.find(frame => frame.type === 'request')!;
    expect(request).toMatchObject({ operation: 'fs-search', method: 'POST', body: true });
    // The canonical body arrived on the worker and ended; the worker never answers.
    expect(worker.frames.some(frame => frame.type === 'end' && frame.id === request.id)).toBe(true);
    // Past the 15 s of a fast read the backend still waits: a search may run for a minute.
    abort.abort();
    await expect(search).rejects.toThrow();
    for (let i = 0; i < 100 && !worker.frames.some(frame => frame.type === 'cancel'); i++) await Bun.sleep(10);
    expect(worker.frames.find(frame => frame.type === 'cancel')).toMatchObject({ id: request.id });
});

test('revoking access while a file operation body is still arriving forwards nothing', async () => {
    const f = await fixture();
    const member = f.store.createUser(f.admin.principal, 'Member');
    const team = f.store.createTeam(f.admin.principal, 'Team', f.user.id);
    f.store.setMembership(f.admin.principal, team.id, member.user.id, 'member');
    f.machines.update(f.client.principal, f.machine.id, { teamId: team.id }, false);
    const grantPath = `/v1/machines/${f.machine.id}/workspace-grants/${member.user.id}`;
    expect(
        (
            await f.call(f.client.token, grantPath, 'PUT', {
                body: JSON.stringify({ confirmation: BACKEND_WORKSPACE_CONFIRMATION }),
                headers: { 'content-type': 'application/json' },
            })
        ).status
    ).toBe(200);
    const session = (await (await f.open(member.credential.token)).json()) as BackendWorkspaceSession;
    const folder = openFolder(f.h, { 'keep.txt': 'keep' });
    const body = JSON.stringify({ folderId: folder.folderId, paths: ['keep.txt'] });
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
        release = resolve;
    });
    const slow = new ReadableStream<Uint8Array>({
        async start(controller) {
            controller.enqueue(new TextEncoder().encode(body.slice(0, 10)));
            await gate;
            controller.enqueue(new TextEncoder().encode(body.slice(10)));
            controller.close();
        },
    });
    const pending = f.remote(member.credential.token, session.id, `projects/${folder.project.id}/fs/delete`, 'POST', {
        body: slow,
        headers: { 'content-type': 'application/json' },
        duplex: 'half',
    } as RequestInit);
    await Bun.sleep(100);
    expect((await f.call(f.client.token, grantPath, 'DELETE')).status).toBe(200);
    release();
    expect((await pending).status).toBe(404);
    expect(readFileSync(join(folder.dir, 'keep.txt'), 'utf8')).toBe('keep');
});

/** A backend from before or after negotiation, as far as the worker's side of the channel goes. */
function handBackend() {
    const backendId = 'bck_hand';
    const machineId = 'mch_hand';
    const received: (Record<string, unknown> | Uint8Array)[] = [];
    let socket: Bun.ServerWebSocket<unknown> | undefined;
    let closedWith: number | undefined;
    const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: (request, srv) => (srv.upgrade(request) ? undefined : new Response('no', { status: 400 })),
        websocket: {
            open: ws => {
                socket = ws;
            },
            message: (_ws, raw) => {
                received.push(typeof raw === 'string' ? JSON.parse(raw) : new Uint8Array(raw));
            },
            close: (_ws, code) => {
                closedWith = code;
            },
        },
    });
    cleanup.push(() => server.stop(true));
    const send = (message: Record<string, unknown>) =>
        socket!.send(JSON.stringify({ ...message, backendId, machineId }));
    const membership: WorkerMembership = {
        backendId: backendId as WorkerMembership['backendId'],
        machineId: machineId as WorkerMembership['machineId'],
        url: `http://127.0.0.1:${server.port}`,
        token: 'hand-token',
        ca: null,
        createdAt: 0,
    };
    const until = async <T>(read: () => T | undefined): Promise<T> => {
        for (let i = 0; i < 200; i++) {
            const value = read();
            if (value !== undefined) return value;
            await Bun.sleep(10);
        }
        throw new Error('Timed out');
    };
    return {
        membership,
        received,
        send,
        sendChunk: (id: string, text: string) => socket!.send(encodeChunk(id, new TextEncoder().encode(text))),
        connected: () => until(() => socket),
        closed: () => until(() => closedWith),
        frame: (type: string) =>
            until(() => received.find(m => !(m instanceof Uint8Array) && m.type === type) as Record<string, unknown>),
    };
}

test('a current worker speaks only the base set to a backend from before negotiation', async () => {
    const backend = handBackend();
    const calls: BackendWorkspaceRoute[] = [];
    const stop = connectWorkspace(backend.membership, async route => {
        calls.push(route);
        return Response.json({ ok: true });
    });
    cleanup.push(stop);
    await backend.connected();
    backend.send({ type: 'bound' });
    expect((await backend.frame('ready')).operations).toEqual([...BACKEND_WORKSPACE_BASE_OPERATIONS]);
    // An operation outside the base set is a violation on this channel, never a native call.
    backend.send({
        type: 'request',
        id: crypto.randomUUID(),
        operation: 'fs-find',
        method: 'GET',
        target: '/v1/projects/prj_1/fs/find?folderId=fld_1&query=a',
        transport: 'http',
        headers: {},
        body: false,
    });
    expect(await backend.closed()).toBe(4002);
    expect(calls).toEqual([]);
});

test('the worker checks a file operation body again and forwards only its canonical JSON', async () => {
    const backend = handBackend();
    const calls: { route: BackendWorkspaceRoute; headers: Record<string, string>; body: unknown }[] = [];
    const stop = connectWorkspace(backend.membership, async (route, init) => {
        calls.push({ route, headers: init.headers, body: init.body });
        return Response.json({ ok: true });
    });
    cleanup.push(stop);
    await backend.connected();
    backend.send({ type: 'bound', operations: [...BACKEND_WORKSPACE_LIVE_OPERATIONS, 'from-the-future'] });
    expect((await backend.frame('ready')).operations).toEqual([...BACKEND_WORKSPACE_LIVE_OPERATIONS]);
    const request = (id: string, body: string) => {
        backend.send({
            type: 'request',
            id,
            operation: 'fs-delete',
            method: 'POST',
            target: '/v1/projects/prj_1/fs/delete',
            transport: 'http',
            headers: { 'if-match': 'x' },
            body: true,
        });
        backend.sendChunk(id, body);
        backend.send({ type: 'end', id });
    };
    const bad = crypto.randomUUID();
    request(bad, JSON.stringify({ folderId: 'fld_1', paths: ['../../etc'] }));
    expect(await backend.frame('error')).toMatchObject({ id: bad });
    expect(calls).toEqual([]);

    const good = crypto.randomUUID();
    request(good, ' { "paths": ["a.txt"], "folderId": "fld_1" } ');
    expect(await backend.frame('response')).toMatchObject({ id: good, status: 200 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.route.operation).toBe('fs-delete');
    expect(calls[0]!.headers).toEqual({ 'content-type': 'application/json' });
    expect(calls[0]!.body).toBe('{"folderId":"fld_1","paths":["a.txt"]}');
});

test('incomplete file operation bodies reserve session capacity and cancellation releases it', async () => {
    const f = await fixture();
    const controllers: AbortController[] = [];
    const pending: Promise<Response>[] = [];
    for (let i = 0; i < 8; i++) {
        const abort = new AbortController();
        controllers.push(abort);
        const body = new ReadableStream<Uint8Array>({
            start(c) {
                c.enqueue(new TextEncoder().encode('{'));
            },
        });
        pending.push(
            f.remote(f.client.token, f.session.id, 'projects/prj_1/fs/search', 'POST', {
                body,
                signal: abort.signal,
                duplex: 'half',
            } as RequestInit)
        );
    }
    const settled = Promise.allSettled(pending);
    await Bun.sleep(150);
    expect((await f.remote(f.client.token, f.session.id, 'health')).status).toBe(409);
    controllers[0]!.abort();
    await Bun.sleep(150);
    expect((await f.remote(f.client.token, f.session.id, 'health')).status).toBe(200);
    for (const controller of controllers) controller.abort();
    await settled;
});
