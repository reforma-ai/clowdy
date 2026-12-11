import { createServer, type Server } from 'node:http';
import { BACKEND_WORKSPACE_LIVE_OPERATIONS, MAX_BACKEND_WORKSPACE_JSON_BYTES } from '@clowdy/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceConnection } from './workspaceConnection';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
    for (const close of cleanup.reverse()) await close();
    cleanup.length = 0;
});

async function fixture(
    options: {
        wrongMachine?: boolean;
        leaseMs?: number;
        operations?: readonly string[];
        requiredOperations?: readonly string[];
        delayMs?: number;
    } = {}
) {
    let file = 'original';
    let closed = false;
    let sessionNumber = 0;
    let authorized = true;
    let removed = false;
    let offline = false;
    let renewals = 0;
    let nativeForbidden = false;
    let searchStarted = false;
    let searchClosed = false;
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
        if (req.url === '/v1/machines/machine/workspace-sessions' || req.url?.endsWith('/renew')) {
            if (req.url?.endsWith('/renew')) renewals++;
            if (!req.url?.endsWith('/renew')) sessionNumber++;
            res.setHeader('content-type', 'application/json');
            res.end(
                JSON.stringify({
                    id: `session-${sessionNumber}`,
                    backendId: 'backend',
                    userId: 'user',
                    machineId: options.wrongMachine ? 'other' : 'machine',
                    expiresAt: Date.now() + (options.leaseMs ?? 30_000),
                    operations: options.operations ?? BACKEND_WORKSPACE_LIVE_OPERATIONS,
                })
            );
        } else if (req.method === 'DELETE') {
            closed = true;
            res.end('{"ok":true}');
        } else if (req.url?.endsWith('/health')) {
            res.end('{"ok":true}');
        } else if (req.url?.includes('/events')) {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'set-cookie': 'private=secret' });
            res.write(`id: 5\ndata: ${req.headers['last-event-id'] ?? 'none'}\n\n`);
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
        searchStarted: () => searchStarted,
        searchClosed: () => searchClosed,
        closed: () => closed,
        renewals: () => renewals,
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
    };
}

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
        expect(f.closed()).toBe(true);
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
    it('refuses a session for a different machine', async () => {
        const f = await fixture({ wrongMachine: true });
        expect([f.connection.status, (await f.request('/v1/health')).status]).toEqual(['revoked', 503]);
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
    it('renews the lease while the connection remains usable', async () => {
        const f = await fixture({ leaseMs: 600 });
        await vi.waitFor(() => expect(f.renewals()).toBeGreaterThan(0));
        expect([f.connection.status, (await f.request('/v1/health')).status]).toEqual(['connected', 200]);
    });
    it('closes streams offline and reconnects on the same loopback address', async () => {
        const f = await fixture({ leaseMs: 600 });
        const address = f.connection.address;
        const stream = await f.request('/v1/events?cursor=4');
        const reader = stream.body!.getReader();
        await reader.read();
        f.offline(true);
        await vi.waitFor(() => expect(f.connection.status).toBe('offline'));
        await expect(
            reader
                .read()
                .then(value => value.done)
                .catch(() => true)
        ).resolves.toBe(true);
        expect((await f.request('/v1/health')).status).toBe(503);
        f.offline(false);
        await f.connection.reconnect();
        expect([f.connection.address, f.connection.status, (await f.request('/v1/health')).status]).toEqual([
            address,
            'connected',
            200,
        ]);
    });
    it('distinguishes a removed machine from an offline worker after session loss', async () => {
        const f = await fixture({ leaseMs: 600 });
        f.remove();
        await vi.waitFor(() => expect(f.connection.status).toBe('offline'));
        await f.connection.reconnect();
        expect(f.connection.status).toBe('revoked');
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
    it('keeps the connection after a native permission error while the session stays valid', async () => {
        const f = await fixture({ leaseMs: 600 });
        f.forbidNative();
        const denied = await f.request('/v1/projects/project/fs/file?folderId=folder&path=hello.txt');
        expect([denied.status, await denied.json()]).toEqual([403, { error: 'outside folder' }]);
        await vi.waitFor(() => expect(f.renewals()).toBeGreaterThan(0));
        expect([f.connection.status, (await f.request('/v1/health')).status]).toEqual(['connected', 200]);
    });
    it('forwards ordinary JSON operations with canonical content type and native status', async () => {
        const f = await fixture({ operations: ['health', 'fs-folder'] });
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
        expect((await f.request('/v1/projects/project/fs/delete', { method: 'POST', body: '{}' })).status).toBe(501);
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
    it('serves only the operations the session advertises', async () => {
        const f = await fixture({ operations: ['health', 'snapshot', 'unknown-operation'] });
        expect(f.connection.operations).toEqual(['health', 'snapshot']);
        const published = f.connection.operations as string[];
        published.push('chat-git-viewed-set');
        expect(f.connection.operations).toEqual(['health', 'snapshot']);
        expect((await f.request('/v1/health')).status).toBe(200);
        const refused = await f.request('/v1/events');
        expect([refused.status, await refused.json()]).toEqual([501, { error: 'unsupported' }]);
        expect((await f.request('/v1/projects/project/fs/file?folderId=folder&path=a')).status).toBe(501);
    });
});

it('forwards native terminal management through the main-only authenticated session', async () => {
    const f = await fixture();
    const body = { projectId: 'project', folderId: 'folder', cols: 80, rows: 24 };
    const response = await f.request('/v1/terminals', { method: 'POST', body: JSON.stringify(body) });
    expect(response.status).toBe(201);
    expect((await response.json()).body).toEqual(body);
    expect((await f.request('/v1/terminals/terminal', { method: 'DELETE' })).status).toBe(200);
});

it('refuses a mixed peer missing the required core capabilities', async () => {
    const f = await fixture({
        operations: ['health', 'snapshot'],
        requiredOperations: ['health', 'events', 'workspace-command'],
    });
    expect([f.connection.status, (await f.request('/v1/health')).status]).toEqual(['revoked', 503]);
});

it('admits only finite backend-owned worktree confirmation and status paths through the adapter', async () => {
    const { classifyWorkspaceAdapterRoute } = await import('./workspaceConnection');
    expect(classifyWorkspaceAdapterRoute('POST', '/v1/spaces/s/chats/c/worktree/removals', 'http')?.operation).toBe(
        'chat-worktree-removal-preview'
    );
    expect(classifyWorkspaceAdapterRoute('GET', '/v1/worktree-removals/op', 'http')?.operation).toBe(
        'chat-worktree-removal-preview'
    );
    expect(classifyWorkspaceAdapterRoute('POST', '/v1/worktree-removals/op', 'http')).toBeNull();
    expect(classifyWorkspaceAdapterRoute('GET', '/v1/worktree-removals/op?target=other', 'http')).toBeNull();
});
