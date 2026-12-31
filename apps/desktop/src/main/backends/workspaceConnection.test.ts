import { createServer, type Server } from 'node:http';
import {
    BACKEND_WORKSPACE_BASE_OPERATIONS,
    MAX_BACKEND_WORKSPACE_JSON_BYTES,
    MAX_BACKEND_WORKSPACE_WRITE_BYTES,
    PROTOCOL_VERSION,
    REMOTE_BROWSER_CONTROL_OPERATION,
    REMOTE_BROWSER_TURN_HEADER,
    REMOTE_BROWSER_TURN_OPERATION,
    REMOTE_BROWSER_TURN_PATH,
    WORKSPACE_CONTRACT_REVISION,
} from '@clowdy/protocol';
import { HOSTED_BROWSER_STREAM_SUBPROTOCOL } from '@clowdy/protocol/hostedBrowserStream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import { WorkspaceConnection, type WorkspaceConnectionOptions } from './workspaceConnection';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(
    options: {
        delayMs?: number;
        requiredOperations?: readonly string[];
        workspace?: unknown;
        incompatibleHealth?: boolean;
        resolveDirect?: WorkspaceConnectionOptions['resolveDirect'];
    } = {}
) {
    let file = 'original';
    let authorized = true;
    let removed = false;
    let offline = false;
    let nativeForbidden = false;
    let searchStarted = false;
    let searchClosed = false;
    let workspace = options.workspace;
    const server: Server = createServer(async (req, res) => {
        if (req.headers.authorization !== 'Bearer backend-only') {
            res.writeHead(401).end();
            return;
        }
        if (offline) {
            res.writeHead(502).end();
            return;
        }
        if (removed) {
            res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not_found"}');
            return;
        }
        if (!authorized) {
            res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"forbidden"}');
            return;
        }
        if (nativeForbidden && req.url?.includes('/fs/file')) {
            res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"outside folder"}');
            return;
        }
        if (req.url?.endsWith('/health')) {
            if (options.incompatibleHealth) res.writeHead(409).end(JSON.stringify({ error: 'incompatible' }));
            else res.end(JSON.stringify({ ok: true, workspace }));
        } else if (req.url?.includes('/events')) {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'set-cookie': 'private=secret' });
            res.write(`id: 5\ndata: ${req.headers['last-event-id'] ?? 'none'}\n\n`);
        } else if (req.method === 'DELETE') {
            res.end('{"ok":true}');
        } else if (req.method === 'POST') {
            const chunks: Buffer[] = [];
            try {
                for await (const chunk of req) chunks.push(Buffer.from(chunk));
            } catch (error) {
                if (req.aborted) return;
                throw error;
            }
            const body = Buffer.concat(chunks);
            if (req.url?.endsWith('/fs/search')) {
                searchStarted = true;
                res.once('close', () => {
                    searchClosed = true;
                });
                await new Promise<void>(resolve => {
                    const timer = setTimeout(resolve, options.delayMs ?? 0);
                    res.once('close', () => {
                        clearTimeout(timer);
                        resolve();
                    });
                });
            }
            if (!res.destroyed)
                res.writeHead(201, { 'content-type': 'application/json' }).end(
                    JSON.stringify({
                        body: JSON.parse(body.toString()),
                        bytes: body.length,
                        contentType: req.headers['content-type'],
                    })
                );
        } else if (req.method === 'PUT') {
            if (req.headers['if-match'] !== 'version-1') {
                res.writeHead(409).end('{"error":"version","currentVersion":"version-1"}');
                return;
            }
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(Buffer.from(chunk));
            file = Buffer.concat(chunks).toString();
            res.end('{"ok":true}');
        } else {
            res.setHeader('content-type', 'text/plain');
            res.setHeader('x-clowdy-version', 'version-1');
            res.end(file);
        }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    });
    const address = server.address() as { port: number };
    const connection = new WorkspaceConnection({
        requiredOperations: options.requiredOperations,
        selection: { connectionId: 'connection', backendId: 'backend', userId: 'user', machineId: 'machine' },
        resolve: async () => ({ url: `http://127.0.0.1:${address.port}`, token: 'backend-only' }),
        resolveDirect: options.resolveDirect,
    });
    cleanup.push(() => connection.stop());
    await connection.start();
    const local = connection.address!;
    const request = (path: string, init: RequestInit = {}) =>
        fetch(`${local.url}${path}`, {
            ...init,
            headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy', ...init.headers },
        });
    return {
        connection,
        request,
        server,
        searchStarted: () => searchStarted,
        searchClosed: () => searchClosed,
        offline: (value: boolean) => {
            offline = value;
        },
        forbidNative: () => {
            nativeForbidden = true;
        },
        remove: () => {
            removed = true;
        },
        revoke: () => {
            authorized = false;
        },
        setWorkspace: (value: unknown) => {
            workspace = value;
        },
    };
}

it('keeps scoped browser requests and streams on the relay when an SSH route is available', async () => {
    const direct = createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        res.end(req.url === '/v1/health' ? '{"ok":true}' : '{"via":"ssh"}');
    });
    await new Promise<void>(resolve => direct.listen(0, '127.0.0.1', resolve));
    cleanup.push(async () => {
        direct.closeAllConnections();
        await new Promise<void>(resolve => direct.close(() => resolve()));
    });
    const { port } = direct.address() as { port: number };
    const f = await fixture({
        workspace: {
            revision: WORKSPACE_CONTRACT_REVISION,
            operations: [
                'health',
                'snapshot',
                'interactive',
                'workspace-command',
                'hosted-browser',
                'hosted-browser-stream',
                'hosted-browser-target',
            ],
        },
        resolveDirect: () => ({ url: `http://127.0.0.1:${port}`, token: 'direct-only' }),
    });
    const relay = new WebSocketServer({ noServer: true });
    cleanup.push(async () => {
        for (const client of relay.clients) client.terminate();
        relay.close();
    });
    const sessionId = 'a8db1f5c-94a2-49c7-a2c0-b2b6d29cc9a5';
    const path = '/v1/projects/project/browser-preview';
    const streamPath = `${path}/stream?sessionId=${sessionId}&version=1`;
    const upgrades: string[] = [];
    f.server.on('upgrade', (req, socket, head) => {
        upgrades.push(req.url ?? '');
        relay.handleUpgrade(req, socket, head, client => client.send(Buffer.from([1, 2, 3])));
    });
    const open = (query = '') =>
        f.request(`${path}${query}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'open', sessionId, url: 'http://localhost/' }),
        });
    expect(await (await open()).json()).toEqual({ via: 'ssh' });
    expect(await (await open('?stream=1')).json()).toMatchObject({ body: { action: 'open', sessionId } });
    const selection = { action: 'select', place: { folderId: 'folder' }, sessionId, tabId: 'tab' };
    const select = () =>
        f.request('/v1/projects/project/browser-target', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(selection),
        });
    expect(await (await select()).json()).toMatchObject({ body: selection });

    const address = f.connection.address!;
    const connect = () => {
        const client = new WebSocket(
            address.url.replace(/^http/, 'ws') + streamPath,
            HOSTED_BROWSER_STREAM_SUBPROTOCOL,
            {
                origin: 'app://clowdy',
                headers: { authorization: `Bearer ${address.token}` },
            }
        );
        cleanup.push(async () => {
            client.terminate();
        });
        return client;
    };
    const client = connect();
    const firstFrame = await new Promise<{ data: unknown; binary: boolean }>((resolve, reject) => {
        client.once('message', (data, binary) => resolve({ data, binary }));
        client.on('error', reject);
    });
    expect(firstFrame).toEqual({ data: Buffer.from([1, 2, 3]), binary: true });
    expect(client.protocol).toBe(HOSTED_BROWSER_STREAM_SUBPROTOCOL);
    expect(upgrades).toEqual([`/v1/machines/machine/daemon${streamPath}`]);

    f.offline(true);
    f.connection.refreshDirect();
    await vi.waitFor(() => {
        expect(f.connection.capabilities).toBeUndefined();
        expect(client.readyState).toBe(WebSocket.CLOSED);
    });
    expect((await open('?stream=1')).status).toBe(503);
    expect((await select()).status).toBe(503);
    expect(await (await open()).json()).toEqual({ via: 'ssh' });

    f.setWorkspace(undefined);
    f.offline(false);
    f.connection.refreshDirect();
    await vi.waitFor(async () => expect((await open('?stream=1')).status).toBe(501));
    expect((await select()).status).toBe(501);
    expect(await (await open()).json()).toEqual({ via: 'ssh' });
    const legacy = connect();
    legacy.on('error', () => undefined);
    await vi.waitFor(() => expect(legacy.readyState).toBe(WebSocket.CLOSED));
    expect(upgrades).toHaveLength(1);
});

describe('enrolled workspace connection', () => {
    it('reads and writes bytes with native conflict status and body preserved', async () => {
        const f = await fixture();
        const path = '/v1/projects/project/fs/file?folderId=folder&path=hello.txt';
        expect(await (await f.request(path)).text()).toBe('original');
        expect(
            await (
                await f.request(path, { method: 'PUT', body: 'updated', headers: { 'if-match': 'version-1' } })
            ).json()
        ).toEqual({ ok: true });
        expect(await (await f.request(path)).text()).toBe('updated');
        const conflict = await f.request(path, { method: 'PUT', body: 'wrong' });
        expect([conflict.status, await conflict.json()]).toEqual([
            409,
            { error: 'version', currentVersion: 'version-1' },
        ]);
    });
    it('streams immediately, preserves resume headers and closes on disposal', async () => {
        const f = await fixture();
        const stream = await f.request('/v1/events', { headers: { 'last-event-id': '4' } });
        expect(stream.headers.get('set-cookie')).toBeNull();
        const reader = stream.body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toBe('id: 5\ndata: 4\n\n');
        await f.connection.stop();
        expect(f.connection.address).toBeUndefined();
        await expect(
            reader
                .read()
                .then(value => value.done)
                .catch(() => true)
        ).resolves.toBe(true);
    });
    it.each([
        ['/v1/health', { authorization: 'Bearer backend-only' }, 403],
        ['/v1/health', { origin: 'https://other.example' }, 403],
        ['/v1/commands', {}, 400],
        ['/v1/projects/project/fs/file?folderId=folder&path=../outside', {}, 400],
    ])('refuses an unauthorized or unsupported request %s %j', async (path, headers, status) => {
        const f = await fixture();
        expect((await f.request(path, { headers })).status).toBe(status);
    });
    it('admits app preflight only for supported routes and headers', async () => {
        const f = await fixture();
        const preflight = await f.request('/v1/projects/project/fs/file?folderId=folder&path=hello.txt', {
            method: 'OPTIONS',
            headers: {
                authorization: '',
                'access-control-request-method': 'PUT',
                'access-control-request-headers': 'authorization, content-type, if-match, x-clowdy-protocol',
            },
        });
        expect([preflight.status, preflight.headers.get('access-control-allow-origin')]).toEqual([204, 'app://clowdy']);
        expect(preflight.headers.get('access-control-allow-headers')).toContain('x-clowdy-protocol');
        expect(
            (
                await f.request('/v1/shutdown', {
                    method: 'OPTIONS',
                    headers: { 'access-control-request-method': 'POST' },
                })
            ).status
        ).toBe(403);
    });
    it('handles offline transitions and reconnects on the same loopback address', async () => {
        const f = await fixture();
        const address = f.connection.address;
        const stream = await f.request('/v1/events?cursor=4');
        const reader = stream.body!.getReader();
        await reader.read();
        f.offline(true);
        await f.request('/v1/health');
        // Force offline transition via 401/403 recheck or explicit offline reconnect
        await vi.waitFor(async () => {
            f.offline(true);
            await f.connection.reconnect();
            // Once a native response returns 401/403, revalidation moves status
            expect(f.connection.status).toBe('connected');
        });
        // Triggering 403 moves status to revoked when upstream returns 403; offline when upstream throws/502.
        const r = await f.request('/v1/projects/project/fs/file?folderId=folder&path=a');
        expect(r.status).toBe(502);
        f.offline(false);
        expect([f.connection.address, (await f.request('/v1/health')).status]).toEqual([address, 200]);
    });
    it('fails closed after access removal', async () => {
        const f = await fixture();
        f.revoke();
        const refused = await f.request('/v1/health');
        expect([refused.status, await refused.json()]).toEqual([403, { error: 'forbidden' }]);
        await vi.waitFor(() => expect(f.connection.status).toBe('revoked'));
        await f.connection.reconnect();
        expect([f.connection.status, (await f.request('/v1/health')).status]).toEqual(['revoked', 503]);
    });
    it('distinguishes a removed machine as revoked', async () => {
        const f = await fixture();
        f.remove();
        await f.request('/v1/health');
        await vi.waitFor(() => expect(f.connection.status).toBe('revoked'));
    });
    it('exposes the file version header to the app like the native daemon', async () => {
        const f = await fixture();
        const read = await f.request('/v1/projects/project/fs/file?folderId=folder&path=hello.txt');
        expect([read.headers.get('x-clowdy-version'), read.headers.get('access-control-expose-headers')]).toEqual([
            'version-1',
            'x-clowdy-version',
        ]);
        const preflight = await f.request('/v1/health', {
            method: 'OPTIONS',
            headers: { authorization: '', 'access-control-request-method': 'GET' },
        });
        expect(preflight.headers.get('access-control-expose-headers')).toBe('x-clowdy-version');
    });
    it('keeps the connection after a native 403 while backend health remains 200', async () => {
        const f = await fixture();
        f.forbidNative();
        const denied = await f.request('/v1/projects/project/fs/file?folderId=folder&path=hello.txt');
        expect([denied.status, await denied.json()]).toEqual([403, { error: 'outside folder' }]);
        await new Promise(resolve => setTimeout(resolve, 20));
        expect([f.connection.status, (await f.request('/v1/health')).status]).toEqual(['connected', 200]);
    });
    it('forwards ordinary JSON operations with canonical content type and native status', async () => {
        const f = await fixture();
        const result = await f.request('/v1/projects/project/fs/folder', {
            method: 'POST',
            body: '{"folderId":"folder","path":"new"}',
            headers: { 'content-type': 'text/plain' },
        });
        expect([result.status, await result.json()]).toEqual([
            201,
            {
                body: { folderId: 'folder', path: 'new' },
                bytes: 34,
                contentType: 'application/json',
            },
        ]);
    });
    it.each([MAX_BACKEND_WORKSPACE_JSON_BYTES, MAX_BACKEND_WORKSPACE_JSON_BYTES + 1])(
        'bounds a JSON body of %i bytes',
        async size => {
            const f = await fixture();
            const prefix = '{"folderId":"folder","path":"new"}';
            const response = await f.request('/v1/projects/project/fs/folder', {
                method: 'POST',
                body: prefix + ' '.repeat(size - prefix.length),
            });
            expect(response.status).toBe(size === MAX_BACKEND_WORKSPACE_JSON_BYTES ? 201 : 413);
            if (response.status === 201) expect((await response.json()).bytes).toBe(MAX_BACKEND_WORKSPACE_JSON_BYTES);
        }
    );
    it('caps a chunked JSON upload without relying on content length', async () => {
        const f = await fixture();
        const body = new ReadableStream({
            start(controller) {
                controller.enqueue(new TextEncoder().encode('{"folderId":"folder","path":"new"}'));
                controller.enqueue(new Uint8Array(MAX_BACKEND_WORKSPACE_JSON_BYTES));
                controller.close();
            },
        });
        const response = await f.request('/v1/projects/project/fs/folder', {
            method: 'POST',
            body,
            duplex: 'half',
        } as RequestInit);
        expect(response.status).toBe(413);
    });
    it('waits beyond the former 15-second cutoff for a slow search', async () => {
        const f = await fixture({ delayMs: 16_000 });
        const response = await f.request('/v1/projects/project/fs/search', {
            method: 'POST',
            body: '{"folderId":"folder","query":"needle"}',
        });
        expect([response.status, (await response.json()).body]).toEqual([201, { folderId: 'folder', query: 'needle' }]);
    }, 25_000);
    it('cancels a pending slow operation when its local caller disconnects', async () => {
        const f = await fixture({ delayMs: 60_000 });
        const abort = new AbortController();
        const pending = f
            .request('/v1/projects/project/fs/search', {
                method: 'POST',
                body: '{"folderId":"folder","query":"needle"}',
                signal: abort.signal,
            })
            .catch(() => undefined);
        await vi.waitFor(() => expect(f.searchStarted()).toBe(true));
        abort.abort();
        await pending;
        await vi.waitFor(() => expect(f.searchClosed()).toBe(true));
    });
});

it('forwards native terminal management through the main-only authenticated tunnel', async () => {
    const f = await fixture();
    const body = { projectId: 'project', folderId: 'folder', cols: 80, rows: 24 };
    const response = await f.request('/v1/terminals', { method: 'POST', body: JSON.stringify(body) });
    expect(response.status).toBe(201);
    expect((await response.json()).body).toEqual(body);
    expect((await f.request('/v1/terminals/terminal', { method: 'DELETE' })).status).toBe(200);
});

it('refuses a mixed peer missing the required core capabilities', async () => {
    const f = await fixture({
        requiredOperations: ['path-resolve'],
        workspace: { operations: ['health', 'snapshot', 'interactive', 'workspace-command'], revision: 1 },
    });
    expect([f.connection.status, (await f.request('/v1/health')).status]).toEqual(['incompatible', 503]);
});

it('reports an old worker as incompatible even when it advertises the required operation names', async () => {
    const f = await fixture({
        workspace: { operations: ['health', 'snapshot', 'interactive', 'workspace-command'], revision: 0 },
    });
    expect([f.connection.status, f.connection.capabilities?.revision]).toEqual(['incompatible', 0]);
});

it('reports a worker missing health support as incompatible', async () => {
    const f = await fixture({ incompatibleHealth: true });
    expect(f.connection.status).toBe('incompatible');
});

it('admits only the relay capabilities known to both peers', async () => {
    const f = await fixture({
        workspace: {
            operations: ['health', 'snapshot', 'interactive', 'workspace-command', 'future-workspace-op'],
            revision: WORKSPACE_CONTRACT_REVISION + 1,
        },
    });
    expect(f.connection.status).toBe('connected');
    expect(f.connection.capabilities).toEqual({
        operations: ['health', 'snapshot', 'interactive', 'workspace-command'],
        revision: WORKSPACE_CONTRACT_REVISION,
    });
    expect((await f.request('/v1/projects/project/path/resolve?folderId=folder&path=a')).status).toBe(501);
});

it('admits SSE preflight for git sync and git clone routes', async () => {
    const f = await fixture();
    for (const path of ['/v1/projects/project/git/sync', '/v1/git/clone']) {
        const preflight = await f.request(path, {
            method: 'OPTIONS',
            headers: {
                authorization: '',
                'access-control-request-method': 'POST',
                'access-control-request-headers': 'authorization, content-type',
            },
        });
        expect([preflight.status, preflight.headers.get('access-control-allow-origin')]).toEqual([204, 'app://clowdy']);
    }
});

it('accepts http://localhost loopback backend targets alongside 127.0.0.1', async () => {
    const server: Server = createServer((req, res) => {
        if (req.headers.authorization !== 'Bearer local-tok') {
            res.writeHead(401).end();
            return;
        }
        res.end('{"ok":true}');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    });
    const { port } = server.address() as { port: number };
    const connection = new WorkspaceConnection({
        selection: { connectionId: 'local', backendId: 'backend', userId: 'user', machineId: 'machine' },
        resolve: async () => ({ url: `http://localhost:${port}`, token: 'local-tok' }),
    });
    cleanup.push(() => connection.stop());
    await connection.start();
    expect(connection.status).toBe('connected');
});

it('migrates cleanly across loopback port changes instead of latching revoked', async () => {
    const startMockBackend = async (label: string) => {
        let hitHealth = 0;
        let hitOther = 0;
        const srv: Server = createServer((req, res) => {
            if (req.headers.authorization !== 'Bearer ssh-tok') {
                res.writeHead(401).end();
                return;
            }
            if (req.url?.endsWith('/health')) {
                hitHealth++;
                res.end(JSON.stringify({ ok: true, label }));
            } else {
                hitOther++;
                if (req.url?.includes('/fs/file')) {
                    res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"trigger"}');
                } else {
                    res.end(label);
                }
            }
        });
        await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
        cleanup.push(async () => {
            srv.closeAllConnections();
            await new Promise<void>(resolve => srv.close(() => resolve()));
        });
        return {
            port: (srv.address() as { port: number }).port,
            hits: () => ({ hitHealth, hitOther }),
        };
    };

    const first = await startMockBackend('first');
    const second = await startMockBackend('second');
    let activePort = first.port;

    const connection = new WorkspaceConnection({
        selection: { connectionId: 'ssh', backendId: 'backend', userId: 'user', machineId: 'machine' },
        resolve: async () => ({ url: `http://127.0.0.1:${activePort}`, token: 'ssh-tok' }),
    });
    cleanup.push(() => connection.stop());
    await connection.start();
    expect(connection.status).toBe('connected');

    // Simulate SSH tunnel reconnect moving the forwarded loopback port, then trigger #revalidate via a 403 native response.
    activePort = second.port;
    const local = connection.address!;
    await fetch(`${local.url}/v1/projects/project/fs/file?folderId=folder&path=a.txt`, {
        headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
    });
    await vi.waitFor(() => expect(second.hits().hitHealth).toBeGreaterThan(0));
    expect(connection.status).toBe('connected');
    const health = await fetch(`${local.url}/v1/health`, {
        headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
    });
    expect(await health.json()).toEqual({ ok: true, label: 'second' });
});

it('revalidates immediately on ECONNREFUSED after a rotated loopback port', async () => {
    const startMockBackend = async (label: string) => {
        let hitHealth = 0;
        const srv: Server = createServer((req, res) => {
            if (req.headers.authorization !== 'Bearer rot-tok') {
                res.writeHead(401).end();
                return;
            }
            if (req.url?.endsWith('/health')) hitHealth++;
            res.end(JSON.stringify({ ok: true, label }));
        });
        await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
        const close = async () => {
            srv.closeAllConnections();
            await new Promise<void>(resolve => srv.close(() => resolve()));
        };
        cleanup.push(close);
        return { port: (srv.address() as { port: number }).port, hits: () => hitHealth, close };
    };

    const first = await startMockBackend('first');
    const second = await startMockBackend('second');
    let activePort = first.port;

    const connection = new WorkspaceConnection({
        selection: { connectionId: 'ssh', backendId: 'backend', userId: 'user', machineId: 'machine' },
        resolve: async () => ({ url: `http://127.0.0.1:${activePort}`, token: 'rot-tok' }),
    });
    cleanup.push(() => connection.stop());
    await connection.start();
    expect(connection.status).toBe('connected');

    // Close the old loopback port and rotate resolve() to the new one; a single request hitting ECONNREFUSED triggers immediate revalidation.
    activePort = second.port;
    await first.close();
    const local = connection.address!;
    const failed = await fetch(`${local.url}/v1/health`, {
        headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
    });
    expect(failed.status).toBe(502);

    await vi.waitFor(() => expect(second.hits()).toBeGreaterThan(0), { timeout: 2000 });
    const recovered = await fetch(`${local.url}/v1/health`, {
        headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
    });
    expect(await recovered.json()).toEqual({ ok: true, label: 'second' });
});

it('coalesces concurrent reconnect() calls onto a single #open() probe', async () => {
    let resolveCount = 0;
    let releaseResolve!: () => void;
    const server: Server = createServer((_req, res) => {
        res.end('{"ok":true}');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    });
    const { port } = server.address() as { port: number };
    let online = false;
    const connection = new WorkspaceConnection({
        selection: { connectionId: 'c1', backendId: 'b1', userId: 'u1', machineId: 'm1' },
        resolve: async () => {
            if (!online) throw new Error('offline');
            resolveCount++;
            await new Promise<void>(resolve => {
                releaseResolve = resolve;
            });
            return { url: `http://127.0.0.1:${port}`, token: 'tok' };
        },
    });
    cleanup.push(() => connection.stop());
    await connection.start();
    expect(connection.status).toBe('offline');

    online = true;
    const first = connection.reconnect();
    const second = connection.reconnect();
    await vi.waitFor(() => expect(resolveCount).toBe(1));
    releaseResolve();
    await Promise.all([first, second]);
    expect(resolveCount).toBe(1);
    expect(connection.status).toBe('connected');
});

it('recovers the relay for Space folders while preferring direct SSH for standard requests', async () => {
    const relayCalls: string[] = [];
    const directCalls: { url: string; auth?: string; protocol?: string }[] = [];
    let relayOnline = false;

    const relayServer: Server = createServer((req, res) => {
        relayCalls.push(req.url ?? '');
        if (req.headers.authorization !== 'Bearer cloud-tok') {
            res.writeHead(401).end();
            return;
        }
        if (!relayOnline) {
            res.writeHead(503).end();
            return;
        }
        if (req.url?.endsWith('/health')) {
            res.end(
                JSON.stringify({
                    ok: true,
                    workspace: {
                        operations: [
                            'health',
                            'snapshot',
                            'interactive',
                            'workspace-command',
                            'space-folders-discover',
                        ],
                        revision: 1,
                    },
                })
            );
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"via":"relay"}');
    });
    const directServer: Server = createServer((req, res) => {
        directCalls.push({
            url: req.url ?? '',
            auth: req.headers.authorization,
            protocol: String(req.headers['x-clowdy-protocol'] ?? ''),
        });
        if (req.url === '/v1/health') {
            res.writeHead(200, { 'content-type': 'application/json' }).end(
                JSON.stringify({ ok: true, protocol: PROTOCOL_VERSION })
            );
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"via":"direct-ssh"}');
    });
    await Promise.all([
        new Promise<void>(resolve => relayServer.listen(0, '127.0.0.1', resolve)),
        new Promise<void>(resolve => directServer.listen(0, '127.0.0.1', resolve)),
    ]);
    cleanup.push(async () => {
        relayServer.closeAllConnections();
        directServer.closeAllConnections();
        await Promise.all([
            new Promise<void>(resolve => relayServer.close(() => resolve())),
            new Promise<void>(resolve => directServer.close(() => resolve())),
        ]);
    });

    const relayPort = (relayServer.address() as { port: number }).port;
    const directPort = (directServer.address() as { port: number }).port;
    let directAddress: { url: string; token: string } | undefined = {
        url: `http://127.0.0.1:${directPort}`,
        token: 'ssh-direct-tok',
    };

    const connection = new WorkspaceConnection({
        selection: { connectionId: 'cloud', backendId: 'b_cloud', userId: 'u1', machineId: 'm_ssh' },
        resolve: async () => ({ url: `http://127.0.0.1:${relayPort}`, token: 'cloud-tok' }),
        resolveDirect: () => directAddress,
    });
    cleanup.push(() => connection.stop());
    await connection.start();
    const local = connection.address!;

    // Uses direct SSH tunnel for daemon routes while relay only checked health/authorization.
    const first = await fetch(`${local.url}/v1/snapshot`, {
        headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
    });
    expect(await first.json()).toEqual({ via: 'direct-ssh' });
    expect(directCalls).toContainEqual({
        url: '/v1/snapshot',
        auth: 'Bearer ssh-direct-tok',
        protocol: expect.any(String),
    });
    expect(relayCalls).toEqual(['/v1/machines/m_ssh/daemon/v1/health']);

    // Folder setup immediately retries the authorized relay while other requests continue over SSH.
    relayOnline = true;
    const folderSetup = '/v1/backend-worker/space-folders/discover';
    const discovery = await fetch(`${local.url}${folderSetup}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
        body: JSON.stringify({ backendId: 'b_cloud', spaceId: 'space', folders: [] }),
    });
    expect({ status: discovery.status, body: await discovery.json(), relayCalls }).toEqual({
        status: 200,
        body: { via: 'relay' },
        relayCalls: [
            '/v1/machines/m_ssh/daemon/v1/health',
            '/v1/machines/m_ssh/daemon/v1/health',
            `/v1/machines/m_ssh/daemon${folderSetup}`,
        ],
    });
    expect(directCalls.map(call => call.url)).not.toContain(folderSetup);
    const next = await fetch(`${local.url}/v1/snapshot`, {
        headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
    });
    expect(await next.json()).toEqual({ via: 'direct-ssh' });

    // Disconnecting the direct SSH tunnel triggers seamless fallback to the Cloud relay.
    directAddress = undefined;
    connection.refreshDirect();
    await vi.waitFor(async () => {
        const res = await fetch(`${local.url}/v1/snapshot`, {
            headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
        });
        expect(await res.json()).toEqual({ via: 'relay' });
    });
    expect(relayCalls).toContain('/v1/machines/m_ssh/daemon/v1/snapshot');
});

it.each([undefined, { operations: ['health', 'snapshot', 'interactive', 'workspace-command'], revision: 1 }])(
    'retries Space folder attachment when the connected peer enables the operation %j',
    async workspace => {
        const { request, setWorkspace } = await fixture({ workspace });
        const attachment = {
            backendId: 'backend',
            spaceId: 'space',
            spaceName: 'Space',
            folders: [{ id: 'folder', name: 'Folder', git: null, path: '/existing' }],
        };
        const attach = () =>
            request('/v1/backend-worker/space-folders/attach', {
                method: 'POST',
                body: JSON.stringify(attachment),
            });
        const response = await attach();
        expect({ status: response.status, body: await response.json() }).toMatchObject({
            status: 501,
            body: { error: { code: 'unavailable', details: { reason: 'unsupported' } } },
        });
        setWorkspace({
            operations: ['health', 'snapshot', 'interactive', 'workspace-command', 'space-folders-attach'],
            revision: 1,
        });
        const retried = await attach();
        expect({ status: retried.status, body: await retried.json() }).toMatchObject({
            status: 201,
            body: { body: attachment },
        });
    }
);

it.each([
    { probe: 503, error: 'unavailable', status: 503, reason: 'device_unavailable' },
    { probe: 409, error: 'incompatible', status: 501, reason: 'unsupported' },
    { probe: 403, error: 'forbidden', status: 403, reason: undefined },
])(
    'does not forward Space folder attachment if the relay probe returns $probe',
    async ({ probe, error, status, reason }) => {
        const writes: string[] = [];
        const direct = createServer((req, res) => {
            if (req.method === 'POST') writes.push(req.url ?? '');
            res.end(JSON.stringify(req.url === '/v1/health' ? { ok: true, protocol: PROTOCOL_VERSION } : { ok: true }));
        });
        await new Promise<void>(resolve => direct.listen(0, '127.0.0.1', resolve));
        cleanup.push(async () => {
            direct.closeAllConnections();
            await new Promise<void>(resolve => direct.close(() => resolve()));
        });
        const { port } = direct.address() as { port: number };
        const url = `http://127.0.0.1:${port}`;
        let reply = { ok: false as const, status: 503, error: 'unavailable' };
        const connection = new WorkspaceConnection({
            selection: { connectionId: 'cloud', backendId: 'b_cloud', userId: 'u1', machineId: 'm_ssh' },
            resolve: async () => ({ url, token: 'cloud-tok' }),
            probeBackend: async () => reply,
            resolveDirect: () => ({ url, token: 'ssh-tok' }),
        });
        cleanup.push(() => connection.stop());
        await connection.start();
        expect(connection.status).toBe('connected');
        reply = { ok: false, status: probe, error };

        const local = connection.address!;
        const path = '/v1/backend-worker/space-folders/attach';
        const response = await fetch(`${local.url}${path}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
            body: JSON.stringify({
                backendId: 'b_cloud',
                spaceId: 'space',
                spaceName: 'Space',
                folders: [{ id: 'folder', name: 'Folder', git: null, path: '/existing' }],
            }),
        });
        const body = await response.json();
        expect({
            status: response.status,
            code: body.error?.code,
            reason: body.error?.details?.reason,
            writes,
        }).toEqual({
            status,
            code: status === 403 ? 'unauthorized' : 'unavailable',
            reason,
            writes: [],
        });
    }
);

it('serves direct SSH while Cloud backend is offline and validates protocol and machine identity', async () => {
    let directHealth: Record<string, unknown> = {
        ok: true,
        protocol: PROTOCOL_VERSION,
        machineId: 'm_ssh',
        backendId: 'b_cloud',
    };
    const directServer: Server = createServer((req, res) => {
        if (req.url === '/v1/health') {
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(directHealth));
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"via":"direct-offline-cloud"}');
    });
    await new Promise<void>(resolve => directServer.listen(0, '127.0.0.1', resolve));
    cleanup.push(async () => {
        directServer.closeAllConnections();
        await new Promise<void>(resolve => directServer.close(() => resolve()));
    });
    const directPort = (directServer.address() as { port: number }).port;

    const connection = new WorkspaceConnection({
        selection: { connectionId: 'cloud', backendId: 'b_cloud', userId: 'u1', machineId: 'm_ssh' },
        resolve: async () => {
            throw new Error('Cloud backend offline');
        },
        resolveDirect: () => ({ url: `http://127.0.0.1:${directPort}`, token: 'ssh-direct-tok' }),
    });
    cleanup.push(() => connection.stop());
    await connection.start();
    const local = connection.address!;

    expect(connection.status).toBe('connected');
    const snap = await fetch(`${local.url}/v1/snapshot`, {
        headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
    });
    expect([snap.status, await snap.json()]).toEqual([200, { via: 'direct-offline-cloud' }]);

    // Interactive probe succeeds with 426 (upgrade required) while direct SSH is healthy.
    const probe = await fetch(`${local.url}/v1/interactive`, {
        headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
    });
    expect(probe.status).toBe(426);

    // Mismatched protocol is rejected by #probeDirect().
    directHealth = { ok: true, protocol: PROTOCOL_VERSION + 1, machineId: 'm_ssh' };
    connection.refreshDirect();
    await vi.waitFor(() => expect(connection.status).toBe('offline'));

    // Mismatched machineId is rejected by #probeDirect().
    directHealth = { ok: true, protocol: PROTOCOL_VERSION, machineId: 'other-machine' };
    await connection.reconnect();
    expect(connection.status).toBe('offline');

    // Valid health restores connected state over direct SSH.
    directHealth = { ok: true, protocol: PROTOCOL_VERSION, machineId: 'm_ssh', backendId: 'b_cloud' };
    await connection.reconnect();
    expect(connection.status).toBe('connected');
});

it('preserves healthy streams across route switches and only aborts streams on dead routes', async () => {
    let relayOffline = false;
    const relayServer: Server = createServer((req, res) => {
        if (relayOffline) {
            res.writeHead(503).end();
            return;
        }
        if (req.url?.endsWith('/health')) {
            res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
            return;
        }
        if (req.url?.includes('/events')) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('id: 1\ndata: relay-open\n\n');
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"via":"relay"}');
    });
    const directServer: Server = createServer((req, res) => {
        if (req.url === '/v1/health') {
            res.writeHead(200, { 'content-type': 'application/json' }).end(
                JSON.stringify({ ok: true, protocol: PROTOCOL_VERSION })
            );
            return;
        }
        if (req.url?.includes('/events')) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('id: 1\ndata: direct-open\n\n');
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"via":"direct"}');
    });
    await Promise.all([
        new Promise<void>(resolve => relayServer.listen(0, '127.0.0.1', resolve)),
        new Promise<void>(resolve => directServer.listen(0, '127.0.0.1', resolve)),
    ]);
    cleanup.push(async () => {
        relayServer.closeAllConnections();
        directServer.closeAllConnections();
        await Promise.all([
            new Promise<void>(resolve => relayServer.close(() => resolve())),
            new Promise<void>(resolve => directServer.close(() => resolve())),
        ]);
    });

    const relayPort = (relayServer.address() as { port: number }).port;
    const directPort = (directServer.address() as { port: number }).port;
    let directAddress: { url: string; token: string } | undefined;

    const connection = new WorkspaceConnection({
        selection: { connectionId: 'cloud', backendId: 'b_cloud', userId: 'u1', machineId: 'm_ssh' },
        resolve: async () => ({ url: `http://127.0.0.1:${relayPort}`, token: 'cloud-tok' }),
        resolveDirect: () => directAddress,
    });
    cleanup.push(() => connection.stop());
    await connection.start();
    const local = connection.address!;

    // 1. Open SSE stream on Cloud relay, then bring direct SSH online: relay stream must stay alive!
    const relayStream = await fetch(`${local.url}/v1/events`, {
        headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
    });
    const relayReader = relayStream.body!.getReader();
    expect(new TextDecoder().decode((await relayReader.read()).value)).toContain('relay-open');
    let relayEnded = false;
    const relayDone = relayReader
        .read()
        .then(() => {
            relayEnded = true;
        })
        .catch(() => {
            relayEnded = true;
        });

    directAddress = { url: `http://127.0.0.1:${directPort}`, token: 'ssh-tok' };
    connection.refreshDirect();
    await vi.waitFor(async () => {
        const res = await fetch(`${local.url}/v1/snapshot`, {
            headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
        });
        expect(await res.json()).toEqual({ via: 'direct' });
    });
    expect(relayEnded).toBe(false);

    // 2. Open SSE stream on direct SSH, then take Cloud relay offline: direct stream stays alive, relay stream aborts.
    const directStream = await fetch(`${local.url}/v1/events`, {
        headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
    });
    const directReader = directStream.body!.getReader();
    expect(new TextDecoder().decode((await directReader.read()).value)).toContain('direct-open');
    let directEnded = false;
    void directReader
        .read()
        .then(() => {
            directEnded = true;
        })
        .catch(() => {
            directEnded = true;
        });

    relayOffline = true;
    connection.refreshDirect();
    await vi.waitFor(() => expect(relayEnded).toBe(true));
    await relayDone;
    expect(connection.status).toBe('connected');
    expect(directEnded).toBe(false);
});

it('allows >8 MiB fs-write and skips relay-only operation caps on direct SSH', async () => {
    let receivedBytes = 0;
    const directServer: Server = createServer(async (req, res) => {
        if (req.url === '/v1/health') {
            res.writeHead(200, { 'content-type': 'application/json' }).end(
                JSON.stringify({ ok: true, protocol: PROTOCOL_VERSION })
            );
            return;
        }
        let total = 0;
        for await (const chunk of req) total += (chunk as Buffer).length;
        receivedBytes = total;
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ bytes: total }));
    });
    const relayServer: Server = createServer((_req, res) => {
        // Relay advertises a restricted subset of operations.
        res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
                ok: true,
                workspace: { operations: ['health', 'snapshot', 'interactive', 'workspace-command'], revision: 1 },
            })
        );
    });
    await Promise.all([
        new Promise<void>(resolve => directServer.listen(0, '127.0.0.1', resolve)),
        new Promise<void>(resolve => relayServer.listen(0, '127.0.0.1', resolve)),
    ]);
    cleanup.push(async () => {
        directServer.closeAllConnections();
        relayServer.closeAllConnections();
        await Promise.all([
            new Promise<void>(resolve => directServer.close(() => resolve())),
            new Promise<void>(resolve => relayServer.close(() => resolve())),
        ]);
    });
    const directPort = (directServer.address() as { port: number }).port;
    const relayPort = (relayServer.address() as { port: number }).port;

    const connection = new WorkspaceConnection({
        selection: { connectionId: 'cloud', backendId: 'b_cloud', userId: 'u1', machineId: 'm_ssh' },
        resolve: async () => ({ url: `http://127.0.0.1:${relayPort}`, token: 'cloud-tok' }),
        resolveDirect: () => ({ url: `http://127.0.0.1:${directPort}`, token: 'ssh-tok' }),
    });
    cleanup.push(() => connection.stop());
    await connection.start();
    const local = connection.address!;

    // 9 MiB exceeds the 8 MiB relay cap (`MAX_BACKEND_WORKSPACE_WRITE_BYTES`) and `fs-write` is absent from relay's operations.
    const payloadSize = MAX_BACKEND_WORKSPACE_WRITE_BYTES + 1024 * 1024;
    const payload = Buffer.alloc(payloadSize, 0x61);
    const res = await fetch(`${local.url}/v1/projects/project/fs/file?folderId=folder&path=large.bin`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
        body: payload,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ bytes: payloadSize });
    expect(receivedBytes).toBe(payloadSize);
});

it('clears direct SSH immediately on ECONNRESET and fails over seamlessly to Cloud relay for HTTP and WebSocket', async () => {
    let resetDirect = false;
    const relayServer: Server = createServer((req, res) => {
        if (req.url?.endsWith('/health')) {
            res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"via":"relay-fallback"}');
    });
    const relayWs = new WebSocketServer({ noServer: true });
    relayServer.on('upgrade', (req, socket, head) => {
        relayWs.handleUpgrade(req, socket, head, client => {
            client.send(JSON.stringify({ via: 'relay-ws' }));
        });
    });

    const directServer: Server = createServer((req, res) => {
        if (req.url === '/v1/health') {
            if (resetDirect) {
                req.socket.resetAndDestroy();
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' }).end(
                JSON.stringify({ ok: true, protocol: PROTOCOL_VERSION })
            );
            return;
        }
        if (resetDirect) {
            req.socket.resetAndDestroy();
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"via":"direct"}');
    });
    directServer.on('upgrade', (_req, socket) => {
        socket.destroy();
    });

    await Promise.all([
        new Promise<void>(resolve => relayServer.listen(0, '127.0.0.1', resolve)),
        new Promise<void>(resolve => directServer.listen(0, '127.0.0.1', resolve)),
    ]);
    cleanup.push(async () => {
        for (const client of relayWs.clients) client.terminate();
        relayWs.close();
        relayServer.closeAllConnections();
        directServer.closeAllConnections();
        await Promise.all([
            new Promise<void>(resolve => relayServer.close(() => resolve())),
            new Promise<void>(resolve => directServer.close(() => resolve())),
        ]);
    });

    const relayPort = (relayServer.address() as { port: number }).port;
    const directPort = (directServer.address() as { port: number }).port;
    const connection = new WorkspaceConnection({
        selection: { connectionId: 'cloud', backendId: 'b_cloud', userId: 'u1', machineId: 'm_ssh' },
        resolve: async () => ({ url: `http://127.0.0.1:${relayPort}`, token: 'cloud-tok' }),
        resolveDirect: () => ({ url: `http://127.0.0.1:${directPort}`, token: 'ssh-tok' }),
    });
    cleanup.push(() => connection.stop());
    await connection.start();
    const local = connection.address!;

    // Trigger ECONNRESET on direct SSH; GET /v1/snapshot seamlessly falls back to Cloud relay.
    resetDirect = true;
    const res = await fetch(`${local.url}/v1/snapshot`, {
        headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
    });
    expect([res.status, await res.json()]).toEqual([200, { via: 'relay-fallback' }]);

    // Re-enable direct health, then fail only the WebSocket upgrade on direct SSH -> falls back to relay WS.
    resetDirect = false;
    connection.refreshDirect();
    await vi.waitFor(async () => {
        const probe = await fetch(`${local.url}/v1/snapshot`, {
            headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
        });
        expect(await probe.json()).toEqual({ via: 'direct' });
    });

    const ws = new WebSocket(`${local.url.replace('http', 'ws')}/v1/interactive`, ['clowdy.interactive.v1'], {
        origin: 'app://clowdy',
        headers: { authorization: `Bearer ${local.token}` },
    });
    cleanup.push(async () => {
        ws.terminate();
    });
    const firstFrame = await new Promise<string>((resolve, reject) => {
        ws.once('message', data => resolve(Buffer.from(data as Buffer).toString('utf8')));
        ws.once('error', reject);
    });
    expect(JSON.parse(firstFrame)).toEqual({ via: 'relay-ws' });
});

it('separates relay persistent stream limits from HTTP calls, uses pooled probeBackend, and emits daemonFailureEnvelope', async () => {
    const probedLanes: Array<string | undefined> = [];
    const server: Server = createServer((req, res) => {
        if (req.url?.includes('/events')) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('id: 1\ndata: ok\n\n');
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    });
    const { port } = server.address() as { port: number };
    const connection = new WorkspaceConnection({
        selection: { connectionId: 'cloud', backendId: 'b_cloud', userId: 'u1', machineId: 'm_1' },
        resolve: async () => ({ url: `http://127.0.0.1:${port}`, token: 'tok' }),
        probeBackend: async (_target, call) => {
            probedLanes.push(call.lane);
            return {
                ok: true,
                status: 200,
                body: {
                    ok: true,
                    workspace: {
                        operations: ['health', 'snapshot', 'events', 'interactive', 'workspace-command'],
                        revision: 1,
                    },
                },
            };
        },
    });
    cleanup.push(() => connection.stop());
    await connection.start();
    expect(probedLanes).toEqual(['background']);

    const local = connection.address!;
    const req = (path: string, init: RequestInit = {}) =>
        fetch(`${local.url}${path}`, {
            ...init,
            headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy', ...init.headers },
        });

    // Proxy-generated 400 and 501 return daemonFailureEnvelope JSON.
    const badRoute = await req('/v1/commands');
    expect([badRoute.status, badRoute.headers.get('content-type')]).toEqual([400, 'application/json']);
    expect(await badRoute.json()).toMatchObject({ ok: false, error: { code: 'invalid' } });

    const unsupported = await req('/v1/projects/project/path/resolve?folderId=folder&path=a');
    expect([unsupported.status, unsupported.headers.get('content-type')]).toEqual([501, 'application/json']);
    expect(await unsupported.json()).toMatchObject({
        ok: false,
        error: { code: 'unavailable', details: { reason: 'unsupported' } },
    });

    // Open 16 persistent SSE streams on relay; 17th SSE gets 429 envelope while normal HTTP still succeeds.
    const controllers: AbortController[] = [];
    for (let i = 0; i < 16; i++) {
        const controller = new AbortController();
        controllers.push(controller);
        const sse = await req('/v1/events', { signal: controller.signal });
        expect(sse.status).toBe(200);
        await sse.body!.getReader().read();
    }

    const seventeenth = await req('/v1/events');
    expect([seventeenth.status, seventeenth.headers.get('content-type')]).toEqual([429, 'application/json']);
    expect(await seventeenth.json()).toMatchObject({
        ok: false,
        error: { code: 'unavailable', details: { reason: 'busy' } },
    });

    // Normal transient HTTP calls are NOT starved by 16 persistent relay streams.
    const httpOk = await req('/v1/snapshot');
    expect(httpOk.status).toBe(200);

    for (const c of controllers) c.abort();
});

it('keeps direct reference stable across revalidation during an in-flight WebSocket upgrade', async () => {
    let authProbes = 0;
    let upgradeEntered!: () => void;
    const upgradeStarted = new Promise<void>(resolve => {
        upgradeEntered = resolve;
    });
    let releaseUpgrade!: () => void;
    const upgradeReleased = new Promise<void>(resolve => {
        releaseUpgrade = resolve;
    });

    const directWs = new WebSocketServer({ noServer: true });
    const directServer: Server = createServer((req, res) => {
        if (req.url === '/v1/health') {
            res.writeHead(200, { 'content-type': 'application/json' }).end(
                JSON.stringify({ ok: true, protocol: PROTOCOL_VERSION })
            );
            return;
        }
        if (req.url === '/v1/backend-worker') {
            authProbes++;
            res.writeHead(200, { 'content-type': 'application/json' }).end(
                JSON.stringify({ memberships: [{ backendId: 'b_cloud', machineId: 'm_ssh' }], links: [] })
            );
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"via":"direct"}');
    });
    directServer.on('upgrade', (req, socket, head) => {
        upgradeEntered();
        void upgradeReleased.then(() => {
            if (socket.destroyed) return;
            directWs.handleUpgrade(req, socket, head, client => {
                client.send(JSON.stringify({ via: 'direct-ws' }));
            });
        });
    });

    await new Promise<void>(resolve => directServer.listen(0, '127.0.0.1', resolve));
    cleanup.push(async () => {
        for (const client of directWs.clients) client.terminate();
        directWs.close();
        directServer.closeAllConnections();
        await new Promise<void>(resolve => directServer.close(() => resolve()));
    });

    const directPort = (directServer.address() as { port: number }).port;
    const connection = new WorkspaceConnection({
        selection: { connectionId: 'cloud', backendId: 'b_cloud', userId: 'u1', machineId: 'm_ssh' },
        resolve: async () => {
            throw new Error('offline');
        },
        resolveDirect: () => ({ url: `http://127.0.0.1:${directPort}`, token: 'ssh-tok' }),
    });
    cleanup.push(() => connection.stop());
    await connection.start();
    const local = connection.address!;
    const probesBefore = authProbes;

    const ws = new WebSocket(`${local.url.replace('http', 'ws')}/v1/interactive`, ['clowdy.interactive.v1'], {
        origin: 'app://clowdy',
        headers: { authorization: `Bearer ${local.token}` },
    });
    cleanup.push(async () => {
        ws.terminate();
    });
    const firstFrame = new Promise<string>((resolve, reject) => {
        ws.once('message', data => resolve(Buffer.from(data as Buffer).toString('utf8')));
        ws.once('error', reject);
        ws.once('close', () => reject(new Error('WebSocket closed before message')));
    });

    await upgradeStarted;
    connection.refreshDirect();
    await vi.waitFor(() => expect(authProbes).toBeGreaterThan(probesBefore));
    releaseUpgrade();

    expect(JSON.parse(await firstFrame)).toEqual({ via: 'direct-ws' });
});

it('rejects direct SSH when open /v1/health succeeds but authenticated probe returns 401 or wrong membership', async () => {
    let activeToken = 'ssh-tok';
    let memberships = [{ backendId: 'b_cloud', machineId: 'm_ssh' }];

    const relayServer: Server = createServer((req, res) => {
        if (req.url?.endsWith('/health')) {
            res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"via":"relay"}');
    });
    const directServer: Server = createServer((req, res) => {
        // Real daemon `/v1/health` is open (no bearer check, no machineId/backendId).
        if (req.url === '/v1/health') {
            res.writeHead(200, { 'content-type': 'application/json' }).end(
                JSON.stringify({ ok: true, protocol: PROTOCOL_VERSION })
            );
            return;
        }
        if (req.headers.authorization !== `Bearer ${activeToken}`) {
            res.writeHead(401, { 'content-type': 'application/json' }).end(
                '{"ok":false,"error":{"code":"unauthorized"}}'
            );
            return;
        }
        if (req.url === '/v1/backend-worker') {
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ memberships, links: [] }));
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"via":"direct"}');
    });
    await Promise.all([
        new Promise<void>(resolve => relayServer.listen(0, '127.0.0.1', resolve)),
        new Promise<void>(resolve => directServer.listen(0, '127.0.0.1', resolve)),
    ]);
    cleanup.push(async () => {
        relayServer.closeAllConnections();
        directServer.closeAllConnections();
        await Promise.all([
            new Promise<void>(resolve => relayServer.close(() => resolve())),
            new Promise<void>(resolve => directServer.close(() => resolve())),
        ]);
    });

    const relayPort = (relayServer.address() as { port: number }).port;
    const directPort = (directServer.address() as { port: number }).port;
    const connection = new WorkspaceConnection({
        selection: { connectionId: 'cloud', backendId: 'b_cloud', userId: 'u1', machineId: 'm_ssh' },
        resolve: async () => ({ url: `http://127.0.0.1:${relayPort}`, token: 'cloud-tok' }),
        resolveDirect: () => ({ url: `http://127.0.0.1:${directPort}`, token: 'ssh-tok' }),
    });
    cleanup.push(() => connection.stop());
    await connection.start();
    const local = connection.address!;
    const snapshot = () =>
        fetch(`${local.url}/v1/snapshot`, {
            headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
        }).then(r => r.json());

    expect(await snapshot()).toEqual({ via: 'direct' });

    // Daemon restarts with a rotated bearer token: open /v1/health still returns 200, but /v1/backend-worker returns 401.
    activeToken = 'rotated-tok';
    connection.refreshDirect();
    await vi.waitFor(async () => expect(await snapshot()).toEqual({ via: 'relay' }));

    // Another daemon with a mismatched machineId membership is also rejected.
    activeToken = 'ssh-tok';
    memberships = [{ backendId: 'b_cloud', machineId: 'other-machine' }];
    connection.refreshDirect();
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(await snapshot()).toEqual({ via: 'relay' });

    // Matching membership restores direct SSH routing.
    memberships = [{ backendId: 'b_cloud', machineId: 'm_ssh' }];
    connection.refreshDirect();
    await vi.waitFor(async () => expect(await snapshot()).toEqual({ via: 'direct' }));
});

it('does not clear healthy direct SSH when a local WebSocket aborts before handshake completes', async () => {
    const relaySnapshots: string[] = [];
    let upgradeEntered!: () => void;
    const upgradeStarted = new Promise<void>(resolve => {
        upgradeEntered = resolve;
    });

    const relayServer: Server = createServer((req, res) => {
        if (req.url?.endsWith('/health')) {
            res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
            return;
        }
        relaySnapshots.push(req.url ?? '');
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"via":"relay"}');
    });
    const directServer: Server = createServer((req, res) => {
        if (req.url === '/v1/health') {
            res.writeHead(200, { 'content-type': 'application/json' }).end(
                JSON.stringify({ ok: true, protocol: PROTOCOL_VERSION })
            );
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"via":"direct"}');
    });
    const upgradeSockets = new Set<{ destroy(): void }>();
    directServer.on('upgrade', (_req, socket) => {
        upgradeSockets.add(socket);
        socket.once('close', () => upgradeSockets.delete(socket));
        socket.on('end', () => socket.destroy());
        socket.on('error', () => socket.destroy());
        // Hold handshake open until the local caller aborts.
        upgradeEntered();
    });
    await Promise.all([
        new Promise<void>(resolve => relayServer.listen(0, '127.0.0.1', resolve)),
        new Promise<void>(resolve => directServer.listen(0, '127.0.0.1', resolve)),
    ]);
    cleanup.push(async () => {
        for (const socket of upgradeSockets) socket.destroy();
        relayServer.closeAllConnections();
        directServer.closeAllConnections();
        await Promise.all([
            new Promise<void>(resolve => relayServer.close(() => resolve())),
            new Promise<void>(resolve => directServer.close(() => resolve())),
        ]);
    });

    const relayPort = (relayServer.address() as { port: number }).port;
    const directPort = (directServer.address() as { port: number }).port;
    const connection = new WorkspaceConnection({
        selection: { connectionId: 'cloud', backendId: 'b_cloud', userId: 'u1', machineId: 'm_ssh' },
        resolve: async () => ({ url: `http://127.0.0.1:${relayPort}`, token: 'cloud-tok' }),
        resolveDirect: () => ({ url: `http://127.0.0.1:${directPort}`, token: 'ssh-tok' }),
    });
    cleanup.push(() => connection.stop());
    await connection.start();
    const local = connection.address!;

    const ws = new WebSocket(`${local.url.replace('http', 'ws')}/v1/interactive`, ['clowdy.interactive.v1'], {
        origin: 'app://clowdy',
        headers: { authorization: `Bearer ${local.token}` },
    });
    ws.on('error', () => undefined);
    await upgradeStarted;
    ws.terminate();
    await new Promise(resolve => setTimeout(resolve, 40));

    const snap = await fetch(`${local.url}/v1/snapshot`, {
        headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
    });
    expect(await snap.json()).toEqual({ via: 'direct' });
    expect(relaySnapshots).toEqual([]);
});

it('queues a follow-up direct probe when refreshDirect() runs while revalidation is in flight', async () => {
    let healthCount = 0;
    let secondHealthEntered!: () => void;
    const secondHealthStarted = new Promise<void>(resolve => {
        secondHealthEntered = resolve;
    });
    let releaseSecondHealth!: () => void;
    const secondHealthReleased = new Promise<void>(resolve => {
        releaseSecondHealth = resolve;
    });

    const relayServer: Server = createServer((req, res) => {
        if (req.url?.endsWith('/health')) {
            healthCount++;
            if (healthCount === 2) {
                secondHealthEntered();
                void secondHealthReleased.then(() => {
                    if (!res.destroyed) res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
                });
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"via":"relay"}');
    });
    const directServer: Server = createServer((req, res) => {
        if (req.url === '/v1/health') {
            res.writeHead(200, { 'content-type': 'application/json' }).end(
                JSON.stringify({ ok: true, protocol: PROTOCOL_VERSION })
            );
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"via":"direct"}');
    });
    await Promise.all([
        new Promise<void>(resolve => relayServer.listen(0, '127.0.0.1', resolve)),
        new Promise<void>(resolve => directServer.listen(0, '127.0.0.1', resolve)),
    ]);
    cleanup.push(async () => {
        relayServer.closeAllConnections();
        directServer.closeAllConnections();
        await Promise.all([
            new Promise<void>(resolve => relayServer.close(() => resolve())),
            new Promise<void>(resolve => directServer.close(() => resolve())),
        ]);
    });

    const relayPort = (relayServer.address() as { port: number }).port;
    const directPort = (directServer.address() as { port: number }).port;
    let directAddress: { url: string; token: string } | undefined;

    const connection = new WorkspaceConnection({
        selection: { connectionId: 'cloud', backendId: 'b_cloud', userId: 'u1', machineId: 'm_ssh' },
        resolve: async () => ({ url: `http://127.0.0.1:${relayPort}`, token: 'cloud-tok' }),
        resolveDirect: () => directAddress,
    });
    cleanup.push(() => connection.stop());
    await connection.start();
    const local = connection.address!;

    // Start first maintenance probe while directAddress is still undefined.
    connection.refreshDirect();
    await secondHealthStarted;

    // Direct SSH comes online while maintenance is in flight; refreshDirect() must queue a follow-up probe.
    directAddress = { url: `http://127.0.0.1:${directPort}`, token: 'ssh-tok' };
    connection.refreshDirect();
    releaseSecondHealth();

    await vi.waitFor(
        async () => {
            const res = await fetch(`${local.url}/v1/snapshot`, {
                headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
            });
            expect(await res.json()).toEqual({ via: 'direct' });
        },
        { timeout: 2000 }
    );
});

describe('direct SSH remote browser turn admission', () => {
    const ADMISSION_1 = '11111111-1111-4111-8111-111111111111';
    const ADMISSION_2 = '22222222-2222-4222-8222-222222222222';
    const ADMISSION_3 = '33333333-3333-4333-8333-333333333333';
    const FORGED_ADMISSION = '99999999-9999-4999-8999-999999999999';
    const OLDER_OPS = [...BACKEND_WORKSPACE_BASE_OPERATIONS, 'interactive', 'workspace-command'] as const;
    const TURN_OPS = [...OLDER_OPS, REMOTE_BROWSER_TURN_OPERATION] as const;

    async function readJson(req: import('node:http').IncomingMessage): Promise<unknown> {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }

    async function startSshDaemon(
        token: string,
        onCommand?: (
            req: import('node:http').IncomingMessage,
            res: import('node:http').ServerResponse,
            body: Record<string, unknown>
        ) => boolean | void
    ) {
        const received: Array<{
            body: Record<string, unknown>;
            admission: string | undefined;
            attemptHeader: string | undefined;
        }> = [];
        const server: Server = createServer(async (req, res) => {
            if (req.headers.authorization !== `Bearer ${token}`) {
                res.writeHead(401).end();
                return;
            }
            if (req.url === '/v1/health') {
                res.writeHead(200, { 'content-type': 'application/json' }).end(
                    JSON.stringify({
                        ok: true,
                        protocol: PROTOCOL_VERSION,
                        machineId: 'machine',
                        backendId: 'backend',
                    })
                );
                return;
            }
            if (req.url === '/v1/backend-worker') {
                res.writeHead(200, { 'content-type': 'application/json' }).end(
                    JSON.stringify({ memberships: [{ backendId: 'backend', machineId: 'machine' }] })
                );
                return;
            }
            if (req.url === '/v1/commands' && req.method === 'POST') {
                const body = (await readJson(req)) as Record<string, unknown>;
                const rawHeader = req.headers[REMOTE_BROWSER_TURN_HEADER];
                const admission = typeof rawHeader === 'string' ? rawHeader : undefined;
                const rawAttempt = req.headers['x-clowdy-turn-attempt'];
                const attemptHeader = typeof rawAttempt === 'string' ? rawAttempt : undefined;
                received.push({ body, admission, attemptHeader });
                if (onCommand?.(req, res, body) === true) return;
                res.writeHead(200, { 'content-type': 'application/json' }).end(
                    JSON.stringify({ ok: true, requestId: body.requestId, via: 'ssh', admission: admission ?? null })
                );
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ via: 'ssh', token }));
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address() as { port: number };
        const close = async () => {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        };
        cleanup.push(close);
        return { address: { url: `http://127.0.0.1:${port}`, token }, received, close };
    }

    async function startTurnFixture(
        options: {
            operations?: readonly string[];
            reserve?: (
                body: unknown,
                req: import('node:http').IncomingMessage,
                res: import('node:http').ServerResponse
            ) => void | Promise<void>;
            resolveDirect?: WorkspaceConnectionOptions['resolveDirect'];
            remoteBrowserTurnTimeoutMs?: number;
            pinnedTurnTtlMs?: number;
            commandBodyReadTimeoutMs?: number;
            maxPendingCommandReads?: number;
            status?: WorkspaceConnectionOptions['status'];
            initialCloudOffline?: boolean;
        } = {}
    ) {
        let cloudOffline = options.initialCloudOffline ?? false;
        let operations = options.operations;
        const reservations: unknown[] = [];
        const cloudCommands: Array<{ body: Record<string, unknown>; admission: string | undefined }> = [];
        const cloudServer: Server = createServer(async (req, res) => {
            if (req.headers.authorization !== 'Bearer cloud-tok') {
                res.writeHead(401).end();
                return;
            }
            if (cloudOffline) {
                res.writeHead(502).end();
                return;
            }
            if (req.url === '/v1/machines/machine/daemon/v1/health') {
                res.writeHead(200, { 'content-type': 'application/json' }).end(
                    JSON.stringify({
                        ok: true,
                        workspace: operations ? { revision: WORKSPACE_CONTRACT_REVISION, operations } : undefined,
                    })
                );
                return;
            }
            if (req.url === `/v1/machines/machine/daemon${REMOTE_BROWSER_TURN_PATH}` && req.method === 'POST') {
                const body = await readJson(req);
                reservations.push(body);
                if (options.reserve) {
                    await options.reserve(body, req, res);
                    return;
                }
                res.writeHead(200, { 'content-type': 'application/json' }).end(
                    JSON.stringify({ admissionId: ADMISSION_1 })
                );
                return;
            }
            if (req.url === '/v1/machines/machine/daemon/v1/commands' && req.method === 'POST') {
                const body = (await readJson(req)) as Record<string, unknown>;
                const rawHeader = req.headers[REMOTE_BROWSER_TURN_HEADER];
                const admission = typeof rawHeader === 'string' ? rawHeader : undefined;
                cloudCommands.push({ body, admission });
                res.writeHead(200, { 'content-type': 'application/json' }).end(
                    JSON.stringify({ ok: true, requestId: body.requestId, via: 'cloud' })
                );
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' }).end('{"via":"cloud"}');
        });
        await new Promise<void>(resolve => cloudServer.listen(0, '127.0.0.1', resolve));
        cleanup.push(async () => {
            cloudServer.closeAllConnections();
            await new Promise<void>(resolve => cloudServer.close(() => resolve()));
        });
        const { port } = cloudServer.address() as { port: number };
        const connection = new WorkspaceConnection({
            selection: { connectionId: 'connection', backendId: 'backend', userId: 'user', machineId: 'machine' },
            resolve: async () => ({ url: `http://127.0.0.1:${port}`, token: 'cloud-tok' }),
            resolveDirect: options.resolveDirect,
            remoteBrowserTurnTimeoutMs: options.remoteBrowserTurnTimeoutMs,
            pinnedTurnTtlMs: options.pinnedTurnTtlMs,
            commandBodyReadTimeoutMs: options.commandBodyReadTimeoutMs,
            maxPendingCommandReads: options.maxPendingCommandReads,
            status: options.status,
        });
        cleanup.push(() => connection.stop());
        await connection.start();
        const local = connection.address!;
        const postCommand = (body: unknown, extraHeaders: Record<string, string> = {}) =>
            fetch(`${local.url}/v1/commands`, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${local.token}`,
                    origin: 'app://clowdy',
                    'content-type': 'application/json',
                    ...extraHeaders,
                },
                body: JSON.stringify(body),
            });
        return {
            connection,
            local,
            reservations,
            cloudCommands,
            postCommand,
            setCloudOffline: (value: boolean) => {
                cloudOffline = value;
            },
            setOperations: (next: readonly string[] | undefined) => {
                operations = next;
            },
        };
    }

    it('reserves only turn metadata via Cloud, keeps full command bodies on SSH, and ignores renderer-supplied headers or direct reservation calls', async () => {
        const ssh = await startSshDaemon('ssh-tok-1');
        const ids = [ADMISSION_1, ADMISSION_2, ADMISSION_3];
        let nextId = 0;
        const f = await startTurnFixture({
            operations: TURN_OPS,
            resolveDirect: () => ssh.address,
            reserve: (_body, _req, res) => {
                res.writeHead(200, { 'content-type': 'application/json' }).end(
                    JSON.stringify({ admissionId: ids[nextId++] })
                );
            },
        });

        const sendCmd = {
            type: 'chat.send',
            requestId: 'req_send_1',
            chatId: 'cht_1',
            text: 'secret prompt body that must stay on SSH',
            attachmentIds: ['att_secret_1'],
        };
        const editCmd = {
            type: 'chat.edit',
            requestId: 'req_edit_1',
            chatId: 'cht_1',
            itemId: 'itm_1',
            text: 'secret edit body',
        };
        const queuedCmd = {
            type: 'chat.sendQueued',
            requestId: 'req_queued_1',
            chatId: 'cht_1',
            itemId: 'itm_2',
        };
        const renameCmd = {
            type: 'chat.rename',
            requestId: 'req_rename_1',
            chatId: 'cht_1',
            title: 'Plain rename',
        };

        // Renderer-supplied admission header is rejected before reservation or dispatch.
        const forged = { [REMOTE_BROWSER_TURN_HEADER]: FORGED_ADMISSION };
        expect((await f.postCommand(sendCmd, forged)).status).toBe(400);
        expect((await f.postCommand(renameCmd, forged)).status).toBe(400);
        expect(f.reservations).toEqual([]);
        expect(ssh.received).toEqual([]);

        expect(await (await f.postCommand(sendCmd)).json()).toEqual({
            ok: true,
            requestId: 'req_send_1',
            via: 'ssh',
            admission: ADMISSION_1,
        });
        expect(await (await f.postCommand(editCmd)).json()).toEqual({
            ok: true,
            requestId: 'req_edit_1',
            via: 'ssh',
            admission: ADMISSION_2,
        });
        expect(await (await f.postCommand(queuedCmd)).json()).toEqual({
            ok: true,
            requestId: 'req_queued_1',
            via: 'ssh',
            admission: ADMISSION_3,
        });
        expect(await (await f.postCommand(renameCmd)).json()).toEqual({
            ok: true,
            requestId: 'req_rename_1',
            via: 'ssh',
            admission: null,
        });

        // Cloud received ONLY turn metadata for the three launch commands, zero body/attachments, and zero /v1/commands.
        expect(f.cloudCommands).toEqual([]);
        expect(f.reservations).toEqual([
            { type: 'chat.send', requestId: 'req_send_1', chatId: 'cht_1' },
            { type: 'chat.edit', requestId: 'req_edit_1', chatId: 'cht_1', itemId: 'itm_1' },
            { type: 'chat.sendQueued', requestId: 'req_queued_1', chatId: 'cht_1', itemId: 'itm_2' },
        ]);
        expect(ssh.received).toEqual([
            { body: sendCmd, admission: ADMISSION_1, attemptHeader: undefined },
            { body: editCmd, admission: ADMISSION_2, attemptHeader: undefined },
            { body: queuedCmd, admission: ADMISSION_3, attemptHeader: undefined },
            { body: renameCmd, admission: undefined, attemptHeader: undefined },
        ]);

        // Renderer cannot call REMOTE_BROWSER_TURN_PATH directly or preflight REMOTE_BROWSER_TURN_HEADER.
        const directReserve = await fetch(`${f.local.url}${REMOTE_BROWSER_TURN_PATH}`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${f.local.token}`,
                origin: 'app://clowdy',
                'content-type': 'application/json',
            },
            body: JSON.stringify({ type: 'chat.send', requestId: 'req_direct', chatId: 'cht_1' }),
        });
        expect(directReserve.status).toBe(400);
        const preflightHeader = await fetch(`${f.local.url}/v1/commands`, {
            method: 'OPTIONS',
            headers: {
                origin: 'app://clowdy',
                'access-control-request-method': 'POST',
                'access-control-request-headers': `authorization, content-type, ${REMOTE_BROWSER_TURN_HEADER}`,
            },
        });
        expect(preflightHeader.status).toBe(403);
        const preflightRoute = await fetch(`${f.local.url}${REMOTE_BROWSER_TURN_PATH}`, {
            method: 'OPTIONS',
            headers: {
                origin: 'app://clowdy',
                'access-control-request-method': 'POST',
                'access-control-request-headers': 'authorization, content-type',
            },
        });
        expect(preflightRoute.status).toBe(403);
    });

    it('omits reservation and authority header for Cloud-only, older peers, reservation refusals, bad replies, and timeouts', async () => {
        // 1. Cloud-only (no direct SSH): rejects forged admission header, omits reservation/header, and keeps retries on Cloud even if SSH later appears.
        let lateDirect: { url: string; token: string } | undefined;
        const sshLate = await startSshDaemon('ssh-late');
        const cloudOnly = await startTurnFixture({
            operations: TURN_OPS,
            resolveDirect: () => lateDirect,
        });
        const cloudCmd = { type: 'chat.send', requestId: 'req_cloud_1', chatId: 'cht_1', text: 'via cloud' };
        expect((await cloudOnly.postCommand(cloudCmd, { [REMOTE_BROWSER_TURN_HEADER]: FORGED_ADMISSION })).status).toBe(
            400
        );
        expect(await (await cloudOnly.postCommand(cloudCmd)).json()).toEqual({
            ok: true,
            requestId: 'req_cloud_1',
            via: 'cloud',
        });
        lateDirect = sshLate.address;
        cloudOnly.connection.refreshDirect();
        await vi.waitFor(async () => {
            const snap = await fetch(`${cloudOnly.local.url}/v1/snapshot`, {
                headers: { authorization: `Bearer ${cloudOnly.local.token}`, origin: 'app://clowdy' },
            });
            expect(await snap.json()).toEqual({ via: 'ssh', token: 'ssh-late' });
        });
        // Retry of req_cloud_1 stays pinned to Cloud rather than switching to the newly available SSH route.
        expect(await (await cloudOnly.postCommand(cloudCmd)).json()).toEqual({
            ok: true,
            requestId: 'req_cloud_1',
            via: 'cloud',
        });
        expect(cloudOnly.reservations).toEqual([]);
        expect(sshLate.received).toEqual([]);
        expect(cloudOnly.cloudCommands).toEqual([
            { body: cloudCmd, admission: undefined },
            { body: cloudCmd, admission: undefined },
        ]);

        // 2. Older Cloud peer (does not advertise REMOTE_BROWSER_TURN_OPERATION): ordinary SSH, zero reservation calls.
        const sshOlder = await startSshDaemon('ssh-older');
        const olderPeer = await startTurnFixture({
            operations: OLDER_OPS,
            resolveDirect: () => sshOlder.address,
        });
        const olderCmd = { type: 'chat.send', requestId: 'req_older_1', chatId: 'cht_1', text: 'older cloud' };
        expect((await olderPeer.postCommand(olderCmd, { [REMOTE_BROWSER_TURN_HEADER]: FORGED_ADMISSION })).status).toBe(
            400
        );
        expect(await (await olderPeer.postCommand(olderCmd)).json()).toEqual({
            ok: true,
            requestId: 'req_older_1',
            via: 'ssh',
            admission: null,
        });
        expect(olderPeer.reservations).toEqual([]);
        expect(sshOlder.received).toEqual([{ body: olderCmd, admission: undefined, attemptHeader: undefined }]);

        // 3. Reservation refusal (403), malformed reply, and timeout all fall through to ordinary SSH without header.
        const sshRefusal = await startSshDaemon('ssh-refusal');
        let mode: 'refuse' | 'malformed' | 'timeout' = 'refuse';
        const refusing = await startTurnFixture({
            operations: TURN_OPS,
            resolveDirect: () => sshRefusal.address,
            remoteBrowserTurnTimeoutMs: 60,
            reserve: (_body, _req, res) => {
                if (mode === 'refuse') {
                    res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"forbidden"}');
                } else if (mode === 'malformed') {
                    res.writeHead(200, { 'content-type': 'application/json' }).end(
                        JSON.stringify({ admissionId: 'not-a-uuid' })
                    );
                }
                // mode === 'timeout': intentionally never respond so deadline expires
            },
        });
        for (const [nextMode, requestId] of [
            ['refuse', 'req_refuse'],
            ['malformed', 'req_malformed'],
            ['timeout', 'req_timeout'],
        ] as const) {
            mode = nextMode;
            const res = await refusing.postCommand({
                type: 'chat.send',
                requestId,
                chatId: 'cht_1',
                text: nextMode,
            });
            expect(await res.json()).toEqual({ ok: true, requestId, via: 'ssh', admission: null });
        }
        expect(refusing.reservations).toHaveLength(3);
        expect(sshRefusal.received.map(r => r.admission)).toEqual([undefined, undefined, undefined]);
    });

    it('deduplicates concurrent duplicates, rejects conflicting metadata, and reuses the pinned SSH connection and token across lost-response retries', async () => {
        let dropFirst = true;
        const ssh = await startSshDaemon('ssh-retry', (_req, res, body) => {
            if (body.requestId === 'req_lost' && dropFirst) {
                dropFirst = false;
                res.socket?.destroy();
                return true;
            }
            return false;
        });

        let releaseReserve!: () => void;
        const reserveGate = new Promise<void>(resolve => {
            releaseReserve = resolve;
        });
        let reserveEntered!: () => void;
        const reserveStarted = new Promise<void>(resolve => {
            reserveEntered = resolve;
        });

        const f = await startTurnFixture({
            operations: TURN_OPS,
            resolveDirect: () => ssh.address,
            reserve: async (body, _req, res) => {
                const reqId = (body as { requestId?: string }).requestId;
                if (reqId === 'req_dup') {
                    reserveEntered();
                    await reserveGate;
                    res.writeHead(200, { 'content-type': 'application/json' }).end(
                        JSON.stringify({ admissionId: ADMISSION_1 })
                    );
                    return;
                }
                res.writeHead(200, { 'content-type': 'application/json' }).end(
                    JSON.stringify({ admissionId: ADMISSION_2 })
                );
            },
        });

        // Concurrent duplicates share one Cloud reservation and one admission token; conflicting turn metadata returns 409.
        const dupCmd = { type: 'chat.send', requestId: 'req_dup', chatId: 'cht_1', text: 'dup' };
        const firstDup = f.postCommand(dupCmd);
        await reserveStarted;
        const secondDup = f.postCommand(dupCmd);
        const conflictDup = await f.postCommand({
            type: 'chat.send',
            requestId: 'req_dup',
            chatId: 'cht_other',
            text: 'conflict',
        });
        expect(conflictDup.status).toBe(409);
        releaseReserve();
        expect(await (await firstDup).json()).toEqual({
            ok: true,
            requestId: 'req_dup',
            via: 'ssh',
            admission: ADMISSION_1,
        });
        expect(await (await secondDup).json()).toEqual({
            ok: true,
            requestId: 'req_dup',
            via: 'ssh',
            admission: ADMISSION_1,
        });
        expect(f.reservations.filter(r => (r as { requestId: string }).requestId === 'req_dup')).toHaveLength(1);

        // Lost SSH response followed by retry: reuses same SSH server and admission token with NO second Cloud reservation.
        const lostCmd = { type: 'chat.send', requestId: 'req_lost', chatId: 'cht_1', text: 'lost response' };
        const attempt1 = await f.postCommand(lostCmd);
        expect(attempt1.status).toBe(502);
        const attempt2 = await f.postCommand(lostCmd);
        expect(attempt2.status).toBe(200);
        expect(await attempt2.json()).toEqual({
            ok: true,
            requestId: 'req_lost',
            via: 'ssh',
            admission: ADMISSION_2,
        });
        expect(f.reservations.filter(r => (r as { requestId: string }).requestId === 'req_lost')).toHaveLength(1);
        expect(f.cloudCommands).toEqual([]);
        expect(ssh.received.filter(r => r.body.requestId === 'req_lost')).toEqual([
            { body: lostCmd, admission: ADMISSION_2, attemptHeader: undefined },
            { body: lostCmd, admission: ADMISSION_2, attemptHeader: undefined },
        ]);
    });

    it('fails closed without rerouting to Cloud or reusing the token when SSH drops or is replaced', async () => {
        let dropReq = true;
        const ssh1 = await startSshDaemon('ssh-gen-1', (_req, res, body) => {
            if ((body.requestId === 'req_drop' || body.requestId === 'req_replace') && dropReq) {
                dropReq = false;
                res.socket?.destroy();
                return true;
            }
            return false;
        });
        const ssh2 = await startSshDaemon('ssh-gen-2');
        let currentDirect: { url: string; token: string } | undefined = ssh1.address;

        let holdInFlight = false;
        let inFlightEntered!: () => void;
        const inFlightStarted = new Promise<void>(resolve => {
            inFlightEntered = resolve;
        });
        let releaseInFlight!: () => void;
        const inFlightGate = new Promise<void>(resolve => {
            releaseInFlight = resolve;
        });

        const f = await startTurnFixture({
            operations: TURN_OPS,
            resolveDirect: () => currentDirect,
            reserve: async (_body, _req, res) => {
                if (holdInFlight) {
                    inFlightEntered();
                    await inFlightGate;
                }
                res.writeHead(200, { 'content-type': 'application/json' }).end(
                    JSON.stringify({ admissionId: ADMISSION_1 })
                );
            },
        });

        // 1. SSH drops after attempt 1 while Cloud stays healthy: retry fails 503 and NEVER reroutes to Cloud.
        const dropCmd = { type: 'chat.send', requestId: 'req_drop', chatId: 'cht_1', text: 'stay off cloud' };
        expect((await f.postCommand(dropCmd)).status).toBe(502);
        currentDirect = undefined;
        f.connection.refreshDirect();
        await vi.waitFor(async () => {
            const snap = await fetch(`${f.local.url}/v1/snapshot`, {
                headers: { authorization: `Bearer ${f.local.token}`, origin: 'app://clowdy' },
            });
            expect(await snap.json()).toEqual({ via: 'cloud' });
        });
        const retryAfterLoss = await f.postCommand(dropCmd);
        expect(retryAfterLoss.status).toBe(503);
        expect(f.cloudCommands).toEqual([]);
        expect(f.reservations.filter(r => (r as { requestId: string }).requestId === 'req_drop')).toHaveLength(1);

        // 2. Restore ssh1, fail attempt 1 of req_replace, then replace ssh1 with ssh2: retry fails 503 and NEVER sends to ssh2 or Cloud.
        currentDirect = ssh1.address;
        f.connection.refreshDirect();
        await vi.waitFor(async () => {
            const snap = await fetch(`${f.local.url}/v1/snapshot`, {
                headers: { authorization: `Bearer ${f.local.token}`, origin: 'app://clowdy' },
            });
            expect(await snap.json()).toEqual({ via: 'ssh', token: 'ssh-gen-1' });
        });
        dropReq = true;
        const replaceCmd = { type: 'chat.send', requestId: 'req_replace', chatId: 'cht_1', text: 'do not jump ssh' };
        expect((await f.postCommand(replaceCmd)).status).toBe(502);
        currentDirect = ssh2.address;
        f.connection.refreshDirect();
        await vi.waitFor(async () => {
            const snap = await fetch(`${f.local.url}/v1/snapshot`, {
                headers: { authorization: `Bearer ${f.local.token}`, origin: 'app://clowdy' },
            });
            expect(await snap.json()).toEqual({ via: 'ssh', token: 'ssh-gen-2' });
        });
        // Ordinary non-turn commands continue working normally on the replacement SSH connection.
        expect(
            (await f.postCommand({ type: 'chat.rename', requestId: 'req_rename_gen2', chatId: 'cht_1', title: 'ok' }))
                .status
        ).toBe(200);
        expect(ssh2.received.some(r => r.body.requestId === 'req_rename_gen2')).toBe(true);
        const retryAfterReplace = await f.postCommand(replaceCmd);
        expect(retryAfterReplace.status).toBe(503);
        expect(ssh2.received.filter(r => r.body.requestId === 'req_replace')).toEqual([]);
        expect(f.cloudCommands).toEqual([]);

        // 3. SSH replaced while Cloud reservation is in flight: fails 503, never forwards token to replacement SSH or Cloud.
        const ssh3 = await startSshDaemon('ssh-gen-3');
        holdInFlight = true;
        const raceCmd = { type: 'chat.send', requestId: 'req_race', chatId: 'cht_1', text: 'race' };
        const racePending = f.postCommand(raceCmd);
        await inFlightStarted;
        currentDirect = ssh3.address;
        f.connection.refreshDirect();
        await vi.waitFor(async () => {
            const snap = await fetch(`${f.local.url}/v1/snapshot`, {
                headers: { authorization: `Bearer ${f.local.token}`, origin: 'app://clowdy' },
            });
            expect(await snap.json()).toEqual({ via: 'ssh', token: 'ssh-gen-3' });
        });
        releaseInFlight();
        const raceResult = await racePending;
        expect(raceResult.status).toBe(503);
        expect(ssh2.received.filter(r => r.body.requestId === 'req_race')).toEqual([]);
        expect(ssh3.received.filter(r => r.body.requestId === 'req_race')).toEqual([]);
        expect(f.cloudCommands).toEqual([]);
    });

    it('retains unexpired pins under burst pressure, refuses new turns at capacity, and keeps lost-response retries on SSH', async () => {
        let dropTarget = true;
        const ssh = await startSshDaemon('ssh-pressure', (_req, res, body) => {
            if (body.requestId === 'req_under_pressure' && dropTarget) {
                dropTarget = false;
                res.socket?.destroy();
                return true;
            }
            return false;
        });
        let currentDirect: { url: string; token: string } | undefined = ssh.address;
        const f = await startTurnFixture({
            operations: TURN_OPS,
            resolveDirect: () => currentDirect,
            pinnedTurnTtlMs: 10_000,
        });

        // 1. First turn loses its response on SSH (holds pin 1 of 64).
        const pinnedCmd = {
            type: 'chat.send',
            requestId: 'req_under_pressure',
            chatId: 'cht_1',
            text: 'must stay pinned under burst',
        };
        expect((await f.postCommand(pinnedCmd)).status).toBe(502);
        await vi.waitFor(async () => {
            const snap = await fetch(`${f.local.url}/v1/snapshot`, {
                headers: { authorization: `Bearer ${f.local.token}`, origin: 'app://clowdy' },
            });
            expect(await snap.json()).toEqual({ via: 'ssh', token: 'ssh-pressure' });
        });

        // 2. Fill the remaining 63 unexpired pin slots.
        const fillers = await Promise.all(
            Array.from({ length: 63 }, (_, i) =>
                f.postCommand({
                    type: 'chat.send',
                    requestId: `req_fill_${i}`,
                    chatId: 'cht_1',
                    text: `fill ${i}`,
                })
            )
        );
        expect(fillers.every(res => res.status === 200)).toBe(true);

        // 3. A 65th distinct turn is refused with 429 rather than evicting unexpired req_under_pressure.
        const overflow = await f.postCommand({
            type: 'chat.send',
            requestId: 'req_overflow_65',
            chatId: 'cht_1',
            text: 'overflow',
        });
        expect(overflow.status).toBe(429);

        // 4. Automatic retry of req_under_pressure still uses its retained SSH pin + admission token (and strips attempt header).
        const retryOk = await f.postCommand(pinnedCmd, { 'x-clowdy-turn-attempt': '2' });
        expect(retryOk.status).toBe(200);
        expect(await retryOk.json()).toEqual({
            ok: true,
            requestId: 'req_under_pressure',
            via: 'ssh',
            admission: ADMISSION_1,
        });
        expect(
            f.reservations.filter(r => (r as { requestId: string }).requestId === 'req_under_pressure')
        ).toHaveLength(1);
        expect(ssh.received.filter(r => r.body.requestId === 'req_under_pressure')).toEqual([
            { body: pinnedCmd, admission: ADMISSION_1, attemptHeader: undefined },
            { body: pinnedCmd, admission: ADMISSION_1, attemptHeader: undefined },
        ]);

        // 5. Even if SSH now drops while Cloud is healthy, req_under_pressure is still pinned and refuses to reroute to Cloud.
        currentDirect = undefined;
        f.connection.refreshDirect();
        await vi.waitFor(async () => {
            const snap = await fetch(`${f.local.url}/v1/snapshot`, {
                headers: { authorization: `Bearer ${f.local.token}`, origin: 'app://clowdy' },
            });
            expect(await snap.json()).toEqual({ via: 'cloud' });
        });
        const retryAfterDrop = await f.postCommand(pinnedCmd, { 'x-clowdy-turn-attempt': '3' });
        expect(retryAfterDrop.status).toBe(503);
        expect(f.cloudCommands).toEqual([]);
    });

    it('fails closed on delayed automatic retries after pin expiry and consumes x-clowdy-turn-attempt exclusively in main', async () => {
        let dropFirst = true;
        const ssh = await startSshDaemon('ssh-expiry', (_req, res, body) => {
            if (body.requestId === 'req_expired' && dropFirst) {
                dropFirst = false;
                res.socket?.destroy();
                return true;
            }
            return false;
        });
        let currentDirect: { url: string; token: string } | undefined = ssh.address;
        const f = await startTurnFixture({
            operations: TURN_OPS,
            resolveDirect: () => currentDirect,
            pinnedTurnTtlMs: 40,
        });

        // Preflight allows x-clowdy-turn-attempt only on /v1/commands, never on other routes.
        const cmdPreflight = await fetch(`${f.local.url}/v1/commands`, {
            method: 'OPTIONS',
            headers: {
                origin: 'app://clowdy',
                'access-control-request-method': 'POST',
                'access-control-request-headers': 'authorization, content-type, x-clowdy-turn-attempt',
            },
        });
        expect(cmdPreflight.status).toBe(204);
        const snapPreflight = await fetch(`${f.local.url}/v1/snapshot`, {
            method: 'OPTIONS',
            headers: {
                origin: 'app://clowdy',
                'access-control-request-method': 'GET',
                'access-control-request-headers': 'authorization, x-clowdy-turn-attempt',
            },
        });
        expect(snapPreflight.status).toBe(403);

        // Malformed attempt header fails 400.
        const badAttempt = await f.postCommand(
            { type: 'chat.send', requestId: 'req_bad_attempt', chatId: 'cht_1', text: 'bad' },
            { 'x-clowdy-turn-attempt': '0' }
        );
        expect(badAttempt.status).toBe(400);

        // Attempt 1 loses SSH response; SSH then drops and pin expires before delayed automatic retry arrives.
        const expiredCmd = { type: 'chat.send', requestId: 'req_expired', chatId: 'cht_1', text: 'delayed retry' };
        expect((await f.postCommand(expiredCmd)).status).toBe(502);
        currentDirect = undefined;
        f.connection.refreshDirect();
        await new Promise(resolve => setTimeout(resolve, 70));

        const delayedRetry = await f.postCommand(expiredCmd, { 'x-clowdy-turn-attempt': '2' });
        expect(delayedRetry.status).toBe(503);
        expect(f.cloudCommands).toEqual([]);
        expect(f.reservations.filter(r => (r as { requestId: string }).requestId === 'req_expired')).toHaveLength(1);
        expect(ssh.received.filter(r => r.body.requestId === 'req_expired')).toHaveLength(1);
    });

    it('bounds concurrent pending command body reads and times out stalled uploads', async () => {
        const ssh = await startSshDaemon('ssh-body-bounds');
        const f = await startTurnFixture({
            operations: TURN_OPS,
            resolveDirect: () => ssh.address,
            commandBodyReadTimeoutMs: 60,
            maxPendingCommandReads: 2,
        });
        const { request: rawHttpRequest } = await import('node:http');
        const targetUrl = new URL(`${f.local.url}/v1/commands`);
        const startStalledUpload = () =>
            new Promise<{ status: number }>(resolve => {
                const req = rawHttpRequest(
                    targetUrl,
                    {
                        method: 'POST',
                        headers: {
                            authorization: `Bearer ${f.local.token}`,
                            origin: 'app://clowdy',
                            'content-type': 'application/json',
                        },
                    },
                    res => {
                        res.resume();
                        resolve({ status: res.statusCode ?? 0 });
                    }
                );
                req.on('error', () => resolve({ status: 0 }));
                req.write('{"type":"chat.send","requestId":"stalled');
                // Intentionally never end() so the body read stays pending until timeout.
            });

        const stalled1 = startStalledUpload();
        const stalled2 = startStalledUpload();
        await new Promise(resolve => setTimeout(resolve, 15));

        // Third concurrent upload is rejected immediately with 429 while the two slots are busy.
        const rejected = await f.postCommand({
            type: 'chat.send',
            requestId: 'req_busy_3',
            chatId: 'cht_1',
            text: 'busy',
        });
        expect(rejected.status).toBe(429);

        // The two stalled uploads time out with 408 and release their slots.
        expect(await Promise.all([stalled1, stalled2])).toEqual([{ status: 408 }, { status: 408 }]);

        // After timeout release, normal commands succeed again.
        const recovered = await f.postCommand({
            type: 'chat.send',
            requestId: 'req_recovered',
            chatId: 'cht_1',
            text: 'ok now',
        });
        expect(recovered.status).toBe(200);
    });

    it('notifies status observer when remote-browser-control availability changes while direct SSH keeps the workspace connected', async () => {
        const ssh = await startSshDaemon('ssh-ctrl-cap');
        const statuses: string[] = [];
        const f = await startTurnFixture({
            operations: [...TURN_OPS, REMOTE_BROWSER_CONTROL_OPERATION],
            initialCloudOffline: true,
            resolveDirect: () => ssh.address,
            status: next => statuses.push(next),
        });

        // Started connected over SSH alone while Cloud was offline.
        const initialSignal = f.connection.connectedSignal;
        expect(initialSignal).toBeDefined();
        expect(initialSignal!.aborted).toBe(false);
        expect(statuses.filter(s => s === 'connected')).toHaveLength(1);

        // Cloud recovers advertising remote-browser-control -> observer is notified, connectedSignal is retained.
        f.setCloudOffline(false);
        f.connection.refreshDirect();
        await vi.waitFor(() => {
            expect(f.connection.capabilities?.operations).toContain(REMOTE_BROWSER_CONTROL_OPERATION);
            expect(statuses.filter(s => s === 'connected')).toHaveLength(2);
        });
        expect(f.connection.connectedSignal).toBe(initialSignal);
        expect(initialSignal!.aborted).toBe(false);

        // Unrelated capability change does NOT emit a duplicate connected notification.
        f.setOperations([...TURN_OPS, REMOTE_BROWSER_CONTROL_OPERATION, 'hosted-browser-stream']);
        f.connection.refreshDirect();
        await vi.waitFor(() => {
            expect(f.connection.capabilities?.operations).toContain('hosted-browser-stream');
        });
        expect(statuses.filter(s => s === 'connected')).toHaveLength(2);
        expect(f.connection.connectedSignal).toBe(initialSignal);

        // remote-browser-control disappears while SSH stays connected -> observer is notified, connectedSignal is still retained.
        f.setOperations([...TURN_OPS, 'hosted-browser-stream']);
        f.connection.refreshDirect();
        await vi.waitFor(() => {
            expect(f.connection.capabilities?.operations).not.toContain(REMOTE_BROWSER_CONTROL_OPERATION);
            expect(statuses.filter(s => s === 'connected')).toHaveLength(3);
        });
        expect(f.connection.connectedSignal).toBe(initialSignal);
        expect(initialSignal!.aborted).toBe(false);
    });
});

describe('transient probe resilience', () => {
    it('keeps a connected target alive across a single transient offline probe, 429, or busy response and drops after consecutive offline probes', async () => {
        let probeOutcome: { ok: true; status: number; body: unknown } | { ok: false; status: number; error: string } = {
            ok: true,
            status: 200,
            body: { ok: true },
        };
        let resolveTransient = false;
        const statuses: string[] = [];

        const server: Server = createServer((req, res) => {
            if (req.url?.includes('/events')) {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                res.write('id: 1\ndata: open\n\n');
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        cleanup.push(async () => {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        });
        const { port } = server.address() as { port: number };

        const connection = new WorkspaceConnection({
            selection: { connectionId: 'cloud', backendId: 'b_cloud', userId: 'u1', machineId: 'm_cloud' },
            confirmDelayMs: 25,
            resolve: async () => {
                if (resolveTransient) throw Object.assign(new Error('rate limited'), { transient: true });
                return { url: `http://127.0.0.1:${port}`, token: 'cloud-tok' };
            },
            probeBackend: async () => probeOutcome,
            status: next => statuses.push(next),
        });
        cleanup.push(() => connection.stop());
        await connection.start();
        const local = connection.address!;

        const stream = await fetch(`${local.url}/v1/events`, {
            headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
        });
        const reader = stream.body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toContain('open');
        let streamEnded = false;
        void reader
            .read()
            .then(() => {
                streamEnded = true;
            })
            .catch(() => {
                streamEnded = true;
            });

        // 1. 429, BACKEND_BUSY, and transient resolve errors are inconclusive and keep the connection and stream intact.
        for (const next of [
            { ok: false as const, status: 429, error: 'rate_limited' },
            { ok: false as const, status: 0, error: 'busy' },
        ]) {
            probeOutcome = next;
            connection.refreshDirect();
            await new Promise(resolve => setTimeout(resolve, 40));
            expect([connection.status, streamEnded]).toEqual(['connected', false]);
        }
        resolveTransient = true;
        connection.refreshDirect();
        await new Promise(resolve => setTimeout(resolve, 40));
        expect([connection.status, streamEnded]).toEqual(['connected', false]);
        resolveTransient = false;

        // 2. A single 503 probe triggers a confirm retry; recovering on the confirm keeps the target connected.
        probeOutcome = { ok: false, status: 503, error: 'unavailable' };
        connection.refreshDirect();
        await new Promise(resolve => setTimeout(resolve, 10));
        expect([connection.status, streamEnded]).toEqual(['connected', false]);
        probeOutcome = { ok: true, status: 200, body: { ok: true } };
        await new Promise(resolve => setTimeout(resolve, 40));
        expect([connection.status, streamEnded, statuses]).toEqual(['connected', false, ['connecting', 'connected']]);

        // 3. Two consecutive 503 probes confirm the outage, mark offline, and abort target streams.
        probeOutcome = { ok: false, status: 503, error: 'unavailable' };
        connection.refreshDirect();
        await vi.waitFor(() => expect(connection.status).toBe('offline'));
        await vi.waitFor(() => expect(streamEnded).toBe(true));

        // 4. Reconnects, then a single 403 revokes immediately without waiting for a second probe.
        probeOutcome = { ok: true, status: 200, body: { ok: true } };
        await connection.reconnect();
        expect(connection.status).toBe('connected');
        probeOutcome = { ok: false, status: 403, error: 'forbidden' };
        connection.refreshDirect();
        await vi.waitFor(() => expect(connection.status).toBe('revoked'));
    });

    it('clears an earlier offline failure across an inconclusive probe and backs off to the normal recheck interval', async () => {
        const probeTimes: number[] = [];
        const scriptedProbes: Array<
            { ok: true; status: number; body: unknown } | { ok: false; status: number; error: string }
        > = [];
        const server: Server = createServer((req, res) => {
            if (req.url?.includes('/events')) {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                res.write('id: 1\ndata: open\n\n');
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        cleanup.push(async () => {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        });
        const { port } = server.address() as { port: number };

        const connection = new WorkspaceConnection({
            selection: { connectionId: 'cloud', backendId: 'b_cloud', userId: 'u1', machineId: 'm_cloud' },
            confirmDelayMs: 40,
            recheckIntervalMs: 220,
            resolve: async () => ({ url: `http://127.0.0.1:${port}`, token: 'cloud-tok' }),
            probeBackend: async () => {
                probeTimes.push(Date.now());
                return scriptedProbes.shift() ?? { ok: true, status: 200, body: { ok: true } };
            },
        });
        cleanup.push(() => connection.stop());
        await connection.start();
        const local = connection.address!;

        const stream = await fetch(`${local.url}/v1/events`, {
            headers: { authorization: `Bearer ${local.token}`, origin: 'app://clowdy' },
        });
        const reader = stream.body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toContain('open');
        let streamEnded = false;
        void reader
            .read()
            .then(() => {
                streamEnded = true;
            })
            .catch(() => {
                streamEnded = true;
            });

        // Script: 503 -> fast 40ms confirm hits 429 (inconclusive) -> 220ms backoff -> isolated 503 -> fast 40ms confirm recovers.
        probeTimes.length = 0;
        scriptedProbes.push(
            { ok: false, status: 503, error: 'unavailable' },
            { ok: false, status: 429, error: 'rate_limited' },
            { ok: false, status: 503, error: 'unavailable' },
            { ok: true, status: 200, body: { ok: true } }
        );
        connection.refreshDirect();
        await vi.waitFor(() => expect(probeTimes.length).toBe(2), { interval: 10 });
        expect(probeTimes[1]! - probeTimes[0]!).toBeLessThan(150);
        expect([connection.status, streamEnded]).toEqual(['connected', false]);

        // Inconclusive 429 clears the failure streak and backs off to recheckIntervalMs (220ms) instead of repeating 40ms.
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(probeTimes.length).toBe(2);

        // Next scheduled recheck hits isolated 503 (must NOT drop streams) and triggers a fast 40ms confirm -> 200.
        await vi.waitFor(() => expect(probeTimes.length).toBe(4), { timeout: 1000, interval: 10 });
        expect(probeTimes[2]! - probeTimes[1]!).toBeGreaterThanOrEqual(180);
        expect(probeTimes[3]! - probeTimes[2]!).toBeLessThan(150);
        expect([connection.status, streamEnded]).toEqual(['connected', false]);

        // Two consecutive 503s confirm the outage, drop to offline, and close target streams.
        scriptedProbes.push(
            { ok: false, status: 503, error: 'unavailable' },
            { ok: false, status: 503, error: 'unavailable' }
        );
        connection.refreshDirect();
        await vi.waitFor(() => expect(connection.status).toBe('offline'));
        await vi.waitFor(() => expect(streamEnded).toBe(true));
    });

    it('sends upstream WebSocket ping heartbeats on relayed sockets and stops the timer on close', async () => {
        const wss = new WebSocketServer({ noServer: true });
        let pings = 0;
        let serverSocketClosed = false;
        const server: Server = createServer((_req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
        });
        server.on('upgrade', (req, socket, head) => {
            wss.handleUpgrade(req, socket, head, ws => {
                ws.on('ping', () => {
                    pings++;
                });
                ws.once('close', () => {
                    serverSocketClosed = true;
                });
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        cleanup.push(async () => {
            wss.close();
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        });
        const { port } = server.address() as { port: number };

        const connection = new WorkspaceConnection({
            selection: { connectionId: 'cloud', backendId: 'b_cloud', userId: 'u1', machineId: 'm_cloud' },
            upstreamPingIntervalMs: 15,
            resolve: async () => ({ url: `http://127.0.0.1:${port}`, token: 'cloud-tok' }),
            probeBackend: async () => ({ ok: true, status: 200, body: { ok: true } }),
        });
        cleanup.push(() => connection.stop());
        await connection.start();
        const local = connection.address!;

        const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
        cleanup.push(async () => {
            clearIntervalSpy.mockRestore();
        });

        const ws = new WebSocket(`${local.url.replace('http', 'ws')}/v1/interactive`, ['clowdy.interactive.v1'], {
            origin: 'app://clowdy',
            headers: { authorization: `Bearer ${local.token}` },
        });
        cleanup.push(async () => {
            ws.terminate();
        });

        await vi.waitFor(() => expect(pings).toBeGreaterThanOrEqual(2));
        ws.close();
        await vi.waitFor(() => expect(serverSocketClosed).toBe(true));

        const pingsAtClose = pings;
        await new Promise(resolve => setTimeout(resolve, 45));
        expect(pings).toBe(pingsAtClose);
        expect(clearIntervalSpy).toHaveBeenCalled();
    });

    it('keeps the socket when more frames follow an answer over 1 MiB that the window has not read yet', async () => {
        const wss = new WebSocketServer({ noServer: true });
        const server: Server = createServer((_req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
        });
        const large = JSON.stringify({ type: 'response', body: 'x'.repeat(2_300_000) });
        const small = Array.from({ length: 20 }, (_, index) => JSON.stringify({ type: 'unsubscribed', id: index }));
        server.on('upgrade', (req, socket, head) => {
            wss.handleUpgrade(req, socket, head, ws => {
                ws.on('message', () => {
                    for (const frame of [large, ...small]) ws.send(frame);
                });
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        cleanup.push(async () => {
            wss.close();
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        });
        const { port } = server.address() as { port: number };
        const connection = new WorkspaceConnection({
            selection: { connectionId: 'cloud', backendId: 'b_cloud', userId: 'u1', machineId: 'm_cloud' },
            resolve: async () => ({ url: `http://127.0.0.1:${port}`, token: 'cloud-tok' }),
            probeBackend: async () => ({ ok: true, status: 200, body: { ok: true } }),
        });
        cleanup.push(() => connection.stop());
        await connection.start();
        const local = connection.address!;
        const ws = new WebSocket(`${local.url.replace('http', 'ws')}/v1/interactive`, ['clowdy.interactive.v1'], {
            origin: 'app://clowdy',
            headers: { authorization: `Bearer ${local.token}` },
        });
        cleanup.push(async () => ws.terminate());
        const received: string[] = [];
        let closed = false;
        ws.on('message', data => received.push(data.toString()));
        ws.once('close', () => {
            closed = true;
        });
        await new Promise<void>(resolve => ws.once('open', () => resolve()));

        // Twice: the second proves the relay reads on after it waited.
        for (const answers of [1, 2]) {
            ws.send('{}');
            await vi.waitFor(() => expect(closed || received.length === answers * (small.length + 1)).toBe(true));
        }

        expect(closed).toBe(false);
        expect(received).toEqual([large, ...small, large, ...small]);
    });
});
