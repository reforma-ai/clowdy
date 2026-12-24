import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { WebSocketServer } from 'ws';

import { InteractiveBackendPool } from './interactive';

const cleanup: (() => void)[] = [];
afterEach(() => {
    for (const close of cleanup.splice(0).reverse()) close();
});
async function fixture(drop = false, tls?: { cert: string; key: string }, isolate = false) {
    const handler = (_req: unknown, res: import('node:http').ServerResponse) => {
        res.writeHead(404);
        res.end();
    };
    const server = tls ? createTlsServer(tls, handler) : createServer(handler);
    const ws = new WebSocketServer({ server });
    let requests = 0;
    let connections = 0;
    ws.on('connection', (socket, req) => {
        connections++;
        socket.send(JSON.stringify({ v: 1, type: 'ready', protocol: 1, session: 'test', limits: {} }));
        socket.on('message', raw => {
            const frame = JSON.parse(String(raw));
            if (frame.type !== 'request') return;
            requests++;
            if (isolate && frame.path === '/v1/drop') {
                socket.terminate();
                return;
            }
            if (isolate && frame.path === '/v1/slow') {
                setTimeout(
                    () =>
                        socket.readyState === socket.OPEN &&
                        socket.send(JSON.stringify({ v: 1, type: 'response', id: frame.id, status: 200, body: {} })),
                    100
                );
                return;
            }
            if (drop) {
                socket.terminate();
                return;
            }
            socket.send(
                JSON.stringify({
                    v: 1,
                    type: 'response',
                    id: frame.id,
                    status: 200,
                    body: { path: frame.path, token: req.headers.authorization },
                })
            );
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => {
        for (const socket of ws.clients) socket.terminate();
        ws.close();
        server.close();
    });
    const pool = new InteractiveBackendPool();
    cleanup.push(() => pool.dispose());
    const target = {
        url: `${tls ? 'https' : 'http'}://127.0.0.1:${(server.address() as { port: number }).port}`,
        token: 'first',
        scope: 'account',
    };
    return { pool, target, requests: () => requests, connections: () => connections };
}

test('multiplexes main requests, separates background capacity and replaces credential scopes', async () => {
    const f = await fixture();
    const responses = await Promise.all([
        f.pool.call(f.target, { method: 'GET', path: '/v1/identity' }),
        f.pool.call(f.target, { method: 'PATCH', path: '/v1/tasks/one', body: { title: 'changed' } }),
        f.pool.call(f.target, { method: 'GET', path: '/v1/spaces', lane: 'background' }),
    ]);
    expect(responses).toMatchObject([
        { ok: true, body: { path: '/v1/identity', token: 'Bearer first' } },
        { ok: true, body: { path: '/v1/tasks/one' } },
        { ok: true, body: { path: '/v1/spaces' } },
    ]);
    expect(f.connections()).toBe(2);
    expect(await f.pool.call({ ...f.target, token: 'second' }, { method: 'GET', path: '/v1/identity' })).toMatchObject({
        ok: true,
        body: { token: 'Bearer second' },
    });
    expect(f.connections()).toBe(4);
});

test('a failed background connection does not interrupt an in-flight foreground mutation', async () => {
    const f = await fixture(false, undefined, true);
    await f.pool.call(f.target, { method: 'GET', path: '/v1/identity' });
    const mutation = f.pool.call(f.target, { method: 'POST', path: '/v1/slow' });
    await f.pool.call(f.target, { method: 'GET', path: '/v1/drop', lane: 'background' });
    expect(await f.pool.call(f.target, { method: 'GET', path: '/v1/identity', lane: 'background' })).toMatchObject({
        ok: true,
    });
    expect(await mutation).toMatchObject({ ok: true });
});

test('a lost mutation answer is unknown and is never replayed', async () => {
    const f = await fixture(true);
    expect(await f.pool.call(f.target, { method: 'POST', path: '/v1/spaces', body: { name: 'one' } })).toMatchObject({
        ok: false,
        status: 0,
        error: 'unknown_outcome',
    });
    expect(f.requests()).toBe(1);
});

test('refuses excess bytes before sending and closes pending work when its scope ends', async () => {
    const f = await fixture();
    expect(
        await f.pool.call(f.target, { method: 'POST', path: '/v1/spaces', body: 'x'.repeat(1024 * 1024) })
    ).toMatchObject({ ok: false, error: 'unreachable' });
    expect(f.requests()).toBe(0);
    f.pool.dispose();
    expect(await f.pool.call(f.target, { method: 'GET', path: '/v1/identity' })).toMatchObject({
        ok: false,
        error: 'unreachable',
    });
});

test('uses the pinned CA and refuses the same self-signed server without it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'interactive-tls-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const key = join(dir, 'key.pem');
    const cert = join(dir, 'cert.pem');
    execFileSync(
        'openssl',
        [
            'req',
            '-x509',
            '-newkey',
            'ec',
            '-pkeyopt',
            'ec_paramgen_curve:prime256v1',
            '-nodes',
            '-keyout',
            key,
            '-out',
            cert,
            '-days',
            '1',
            '-subj',
            '/CN=127.0.0.1',
            '-addext',
            'subjectAltName=IP:127.0.0.1',
        ],
        { stdio: 'ignore' }
    );
    const ca = readFileSync(cert, 'utf8');
    const f = await fixture(false, { cert: ca, key: readFileSync(key, 'utf8') });
    expect(await f.pool.call({ ...f.target, ca }, { method: 'GET', path: '/v1/identity' })).toMatchObject({ ok: true });
    expect(await f.pool.call(f.target, { method: 'GET', path: '/v1/identity' })).toMatchObject({
        ok: false,
        status: 0,
        error: 'unreachable',
    });
    expect(f.requests()).toBe(1);
});

test('an HTTP-only backend fails without retrying the request over HTTP', async () => {
    const httpPaths: string[] = [];
    const server = createServer((_req, res) => {
        httpPaths.push(_req.url ?? '');
        res.writeHead(404);
        res.end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => {
        server.closeAllConnections();
        server.close();
    });
    const pool = new InteractiveBackendPool();
    cleanup.push(() => pool.dispose());
    expect(
        await pool.call(
            { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: 'client' },
            { method: 'POST', path: '/v1/spaces', body: {} }
        )
    ).toMatchObject({ ok: false, status: 404, error: 'protocol_mismatch' });
    expect(httpPaths).toContain('/v1/interactive');
    expect(httpPaths).not.toContain('/v1/spaces');
});

test('bounds background work, yields to foreground and aborts queued work without sending', async () => {
    const f = await fixture(false, undefined, true);
    await f.pool.call(f.target, { method: 'GET', path: '/v1/identity' });
    const foreground = f.pool.call(f.target, { method: 'POST', path: '/v1/slow' });
    const background = f.pool.call(f.target, { method: 'GET', path: '/v1/slow', lane: 'background' });
    const abort = new AbortController();
    const queued = f.pool.call(
        { ...f.target, signal: abort.signal },
        {
            method: 'GET',
            path: '/v1/identity',
            lane: 'background',
        }
    );
    await vi.waitFor(() => expect(f.requests()).toBe(3));
    abort.abort();
    expect(await queued).toMatchObject({ ok: false, error: 'unreachable' });
    expect(await foreground).toMatchObject({ ok: true });
    expect(await background).toMatchObject({ ok: true });
    expect(f.requests()).toBe(3);
});

test('refuses a full background queue and ends its waiters when the scope closes', async () => {
    const f = await fixture(false, undefined, true);
    const active = Array.from({ length: 2 }, () =>
        f.pool.call(f.target, { method: 'GET', path: '/v1/slow', lane: 'background' })
    );
    const queued = Array.from({ length: 16 }, () =>
        f.pool.call(f.target, { method: 'GET', path: '/v1/identity', lane: 'background' })
    );
    expect(await f.pool.call(f.target, { method: 'GET', path: '/v1/identity', lane: 'background' })).toMatchObject({
        ok: false,
        error: 'busy',
    });
    f.pool.close(f.target.scope);
    expect(await Promise.all(queued)).toEqual(
        Array.from({ length: 16 }, () =>
            expect.objectContaining({
                ok: false,
                error: 'unreachable',
            })
        )
    );
    await Promise.all(active);
});

test('queued background deadlines include admission time and do not block another target', async () => {
    const f = await fixture(false, undefined, true);
    const active = Array.from({ length: 2 }, () =>
        f.pool.call(f.target, { method: 'GET', path: '/v1/slow', lane: 'background' })
    );
    const queued = f.pool.call(f.target, {
        method: 'POST',
        path: '/v1/identity',
        lane: 'background',
        timeoutMs: 20,
    });
    expect(
        await f.pool.call(
            { ...f.target, scope: 'other' },
            {
                method: 'GET',
                path: '/v1/identity',
                lane: 'background',
            }
        )
    ).toMatchObject({ ok: true });
    expect(await queued).toMatchObject({ ok: false, error: 'unreachable' });
    await Promise.all(active);
    expect(f.requests()).toBe(3);
});

test.each([
    ['/v1/spaces/s1/import', { tasks: [{ title: 'x'.repeat(1_200_000) }] }],
    ['/v1/machines/m1/spaces/s1/ensure', { folderIds: ['f1'] }],
])('sends POST %s over authenticated HTTP', async (path, body) => {
    const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(chunk as Buffer));
        req.on('end', () => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
                JSON.stringify({
                    path: req.url,
                    method: req.method,
                    auth: req.headers.authorization,
                    body: JSON.parse(Buffer.concat(chunks).toString()),
                })
            );
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => {
        server.closeAllConnections();
        server.close();
    });
    const pool = new InteractiveBackendPool();
    cleanup.push(() => pool.dispose());

    const response = await pool.call(
        { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: 'client' },
        { method: 'POST', path, body }
    );

    expect(response).toEqual({ ok: true, status: 200, body: { path, method: 'POST', auth: 'Bearer client', body } });
});

test('retries a GET request on a fresh socket when an idle reused socket drops', async () => {
    let connections = 0;
    let firstDropped = false;
    const server = createServer((_req, res) => {
        res.writeHead(404);
        res.end();
    });
    const ws = new WebSocketServer({ server });
    ws.on('connection', socket => {
        const index = ++connections;
        socket.send(JSON.stringify({ v: 1, type: 'ready', protocol: 1, session: `s_${index}`, limits: {} }));
        socket.on('message', raw => {
            const frame = JSON.parse(String(raw));
            if (frame.type !== 'request') return;
            if (index === 1 && frame.path === '/v1/spaces' && !firstDropped) {
                firstDropped = true;
                socket.terminate();
                return;
            }
            socket.send(JSON.stringify({ v: 1, type: 'response', id: frame.id, status: 200, body: { conn: index } }));
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => {
        for (const socket of ws.clients) socket.terminate();
        ws.close();
        server.close();
    });
    const pool = new InteractiveBackendPool();
    cleanup.push(() => pool.dispose());
    const target = {
        url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        token: 'client',
        scope: 'retry-get',
    };

    expect(await pool.call(target, { method: 'GET', path: '/v1/identity' })).toMatchObject({
        ok: true,
        body: { conn: 1 },
    });
    expect(await pool.call(target, { method: 'GET', path: '/v1/spaces' })).toMatchObject({
        ok: true,
        body: { conn: 3 },
    });
    expect(connections).toBe(3);
});

test('falls back to HTTP when a GET answer hits response_too_large on the interactive socket', async () => {
    const httpCalls: string[] = [];
    const server = createServer((req, res) => {
        httpCalls.push(`${req.method} ${req.url}`);
        if (req.url === '/v1/spaces/s1/tasks') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ tasks: [1, 2, 3] }));
            return;
        }
        res.writeHead(404);
        res.end();
    });
    const ws = new WebSocketServer({ server });
    ws.on('connection', socket => {
        socket.send(JSON.stringify({ v: 1, type: 'ready', protocol: 1, session: 's1', limits: {} }));
        socket.on('message', raw => {
            const frame = JSON.parse(String(raw));
            if (frame.type !== 'request') return;
            socket.send(
                JSON.stringify({
                    v: 1,
                    type: 'error',
                    id: frame.id,
                    code: 'response_too_large',
                    message: 'Too large',
                    outcome: 'completed',
                })
            );
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => {
        for (const socket of ws.clients) socket.terminate();
        ws.close();
        server.close();
    });
    const pool = new InteractiveBackendPool();
    cleanup.push(() => pool.dispose());

    const response = await pool.call(
        {
            url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
            token: 'client',
            scope: 'http-fallback',
        },
        { method: 'GET', path: '/v1/spaces/s1/tasks' }
    );
    expect(response).toEqual({ ok: true, status: 200, body: { tasks: [1, 2, 3] } });
    expect(httpCalls).toContain('GET /v1/spaces/s1/tasks');
});

test('falls back to HTTP when a retried GET hits response_too_large on the fresh socket', async () => {
    let connections = 0;
    const httpCalls: string[] = [];
    const server = createServer((req, res) => {
        httpCalls.push(`${req.method} ${req.url}`);
        if (req.url === '/v1/spaces/s1/tasks') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ tasks: [4, 5] }));
            return;
        }
        res.writeHead(404);
        res.end();
    });
    const ws = new WebSocketServer({ server });
    ws.on('connection', socket => {
        const index = ++connections;
        socket.send(JSON.stringify({ v: 1, type: 'ready', protocol: 1, session: `s_${index}`, limits: {} }));
        socket.on('message', raw => {
            const frame = JSON.parse(String(raw));
            if (frame.type !== 'request') return;
            if (index === 1 && frame.path === '/v1/spaces/s1/tasks') {
                socket.terminate();
                return;
            }
            if (index === 3 && frame.path === '/v1/spaces/s1/tasks') {
                socket.send(
                    JSON.stringify({
                        v: 1,
                        type: 'error',
                        id: frame.id,
                        code: 'response_too_large',
                        message: 'Too large',
                        outcome: 'completed',
                    })
                );
                return;
            }
            socket.send(JSON.stringify({ v: 1, type: 'response', id: frame.id, status: 200, body: {} }));
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => {
        for (const socket of ws.clients) socket.terminate();
        ws.close();
        server.close();
    });
    const pool = new InteractiveBackendPool();
    cleanup.push(() => pool.dispose());
    const target = {
        url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        token: 'client',
        scope: 'retry-http-fallback',
    };

    expect(await pool.call(target, { method: 'GET', path: '/v1/identity' })).toMatchObject({ ok: true });
    expect(await pool.call(target, { method: 'GET', path: '/v1/spaces/s1/tasks' })).toEqual({
        ok: true,
        status: 200,
        body: { tasks: [4, 5] },
    });
    expect(httpCalls).toContain('GET /v1/spaces/s1/tasks');
});

test('sends machine daemon tunnel requests over HTTP instead of the interactive socket', async () => {
    const httpCalls: string[] = [];
    const wsCalls: string[] = [];
    const server = createServer((req, res) => {
        httpCalls.push(`${req.method} ${req.url}`);
        if (req.url === '/v1/machines/m1/daemon/v1/server-auto-update') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ enabled: req.method !== 'POST' }));
            return;
        }
        res.writeHead(404);
        res.end();
    });
    const ws = new WebSocketServer({ server });
    ws.on('connection', socket => {
        socket.send(JSON.stringify({ v: 1, type: 'ready', protocol: 1, session: 's1', limits: {} }));
        socket.on('message', raw => {
            const frame = JSON.parse(String(raw));
            if (frame.type !== 'request') return;
            wsCalls.push(`${frame.method} ${frame.path}`);
            socket.send(JSON.stringify({ v: 1, type: 'response', id: frame.id, status: 200, body: {} }));
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => {
        for (const socket of ws.clients) socket.terminate();
        ws.close();
        server.close();
    });
    const pool = new InteractiveBackendPool();
    cleanup.push(() => pool.dispose());
    const target = {
        url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        token: 'client',
        scope: 'daemon-tunnel-http',
    };

    expect(await pool.call(target, { method: 'GET', path: '/v1/machines/m1/daemon/v1/server-auto-update' })).toEqual({
        ok: true,
        status: 200,
        body: { enabled: true },
    });
    expect(
        await pool.call(target, {
            method: 'POST',
            path: '/v1/machines/m1/daemon/v1/server-auto-update',
            body: { enabled: false },
        })
    ).toEqual({
        ok: true,
        status: 200,
        body: { enabled: false },
    });
    expect(httpCalls).toEqual([
        'GET /v1/machines/m1/daemon/v1/server-auto-update',
        'POST /v1/machines/m1/daemon/v1/server-auto-update',
    ]);
    expect(wsCalls).toEqual([]);
});
