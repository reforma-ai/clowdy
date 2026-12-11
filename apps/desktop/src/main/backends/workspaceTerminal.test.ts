import { createServer } from 'node:http';
import { BACKEND_WORKSPACE_LIVE_OPERATIONS, TERMINAL_SUBPROTOCOL, terminalTokenProtocol } from '@clowdy/protocol';
import { afterEach, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import { WorkspaceConnection } from './workspaceConnection';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture(operations: readonly string[] = BACKEND_WORKSPACE_LIVE_OPERATIONS, leaseMs = 30_000) {
    let upgrades = 0;
    const input: { bytes: Buffer; binary: boolean }[] = [];
    const server = createServer((req, res) => {
        if (req.headers.authorization !== 'Bearer private-backend') {
            res.writeHead(401).end();
            return;
        }
        if (req.url?.endsWith('/renew')) return; // Lease expiry must close pending renewals and sockets
        res.setHeader('content-type', 'application/json');
        res.end(
            JSON.stringify(
                req.method === 'DELETE'
                    ? { ok: true }
                    : {
                          id: 'session',
                          backendId: 'backend',
                          machineId: 'machine',
                          userId: 'user',
                          expiresAt: Date.now() + leaseMs,
                          operations,
                      }
            )
        );
    });
    const ws = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
        upgrades++;
        expect(req.headers.authorization).toBe('Bearer private-backend');
        expect(req.headers['sec-websocket-protocol']).toBeUndefined();
        expect(req.url).toBe('/v1/workspace-sessions/session/terminals/terminal/stream');
        ws.handleUpgrade(req, socket, head, client => {
            client.send(
                JSON.stringify({ type: 'screen', screen: 'native-screen', cols: 80, rows: 24, state: 'running' })
            );
            client.on('message', (bytes, binary) => {
                input.push({ bytes: Buffer.from(bytes as Buffer), binary });
                client.send(bytes, { binary });
            });
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(async () => {
        for (const client of ws.clients) client.terminate();
        ws.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    });
    const port = (server.address() as { port: number }).port;
    const connection = new WorkspaceConnection({
        selection: { connectionId: 'saved', backendId: 'backend', machineId: 'machine', userId: 'user' },
        resolve: async () => ({ url: `http://127.0.0.1:${port}`, token: 'private-backend' }),
    });
    cleanup.push(() => connection.stop());
    await connection.start();
    const address = connection.address!;
    const open = (options: { token?: string; origin?: string; path?: string; bearer?: boolean } = {}) => {
        const client = new WebSocket(
            `${address.url.replace('http', 'ws')}${options.path ?? '/v1/terminals/terminal/stream'}`,
            options.bearer ? [] : [TERMINAL_SUBPROTOCOL, terminalTokenProtocol(options.token ?? address.token)],
            {
                origin: options.origin ?? 'app://clowdy',
                ...(options.bearer && { headers: { authorization: `Bearer ${options.token ?? address.token}` } }),
            }
        );
        client.on('error', () => {});
        cleanup.push(async () => {
            client.terminate();
        });
        return client;
    };
    return { open, connection, input, upgrades: () => upgrades };
}
async function ready(client: WebSocket) {
    const frames: { bytes: Buffer; binary: boolean }[] = [];
    client.on('message', (bytes, binary) => frames.push({ bytes: Buffer.from(bytes as Buffer), binary }));
    await until(() => frames.length > 0);
    expect(JSON.parse(frames[0]!.bytes.toString())).toMatchObject({ type: 'screen', screen: 'native-screen' });
    return frames;
}
async function until(predicate: () => boolean) {
    for (let i = 0; i < 200; i++) {
        if (predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error('Socket observation timed out');
}
it('uses private upstream credentials, preserves native frames, reconnects without replay and closes on stop', async () => {
    const f = await fixture();
    const first = f.open();
    const frames = await ready(first);
    expect(first.protocol).toBe(TERMINAL_SUBPROTOCOL);
    const bytes = Buffer.from([0, 255, 128, 13]);
    first.send(bytes);
    await until(() => frames.length === 2);
    expect(frames[1]).toEqual({ bytes, binary: true });
    first.send(JSON.stringify({ type: 'resize', cols: 90, rows: 30 }));
    await until(() => f.input.length === 2);
    expect(f.input[1]!.binary).toBe(false);
    first.close();
    await until(() => first.readyState === WebSocket.CLOSED);
    const second = f.open({ bearer: true });
    await ready(second);
    expect(f.input.length).toBe(2);
    await f.connection.stop();
    await until(() => second.readyState === WebSocket.CLOSED);
});
it('rejects wrong local credentials, origin, nonterminal routes and unavailable capability before upstream', async () => {
    const f = await fixture();
    for (const options of [
        { token: 'wrong' },
        { origin: 'https://example.com' },
        { path: '/v1/events' },
        { path: '/v1/terminals/terminal/stream?destination=x' },
    ]) {
        const socket = f.open(options);
        await until(() => socket.readyState === WebSocket.CLOSED);
    }
    expect(f.upgrades()).toBe(0);
    const old = await fixture(['health']);
    const denied = old.open();
    await until(() => denied.readyState === WebSocket.CLOSED);
    expect(old.upgrades()).toBe(0);
});
it('rejects invalid resize and oversized user input without forwarding and closes on lease expiry', async () => {
    const f = await fixture();
    const client = f.open();
    await ready(client);
    client.send('{"type":"resize","cols":501,"rows":24}');
    await until(() => client.readyState === WebSocket.CLOSED);
    expect(f.input.length).toBe(0);
    const large = f.open();
    await ready(large);
    large.send(Buffer.alloc(65537));
    await until(() => large.readyState === WebSocket.CLOSED);
    expect(f.input.length).toBe(0);
    const short = await fixture(BACKEND_WORKSPACE_LIVE_OPERATIONS, 200);
    const expiring = short.open();
    await ready(expiring);
    await until(() => expiring.readyState === WebSocket.CLOSED);
});
