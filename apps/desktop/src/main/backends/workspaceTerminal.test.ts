import { createServer } from 'node:http';
import { TERMINAL_SUBPROTOCOL, terminalTokenProtocol } from '@clowdy/protocol';
import { afterEach, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import { WorkspaceConnection } from './workspaceConnection';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
    let upgrades = 0;
    let authorized = true;
    const input: { bytes: Buffer; binary: boolean }[] = [];
    const server = createServer((req, res) => {
        if (req.headers.authorization !== 'Bearer private-backend') {
            res.writeHead(401).end();
            return;
        }
        if (!authorized) {
            res.writeHead(403).end();
            return;
        }
        res.setHeader('content-type', 'application/json');
        res.end('{"ok":true}');
    });
    const ws = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
        upgrades++;
        expect(req.headers.authorization).toBe('Bearer private-backend');
        expect(req.headers['sec-websocket-protocol']).toBe(TERMINAL_SUBPROTOCOL);
        expect(req.url).toBe('/v1/machines/machine/daemon/v1/terminals/terminal/stream');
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
    return {
        open,
        connection,
        input,
        broadcast: (payload: string) => {
            for (const client of ws.clients) client.send(payload);
        },
        upgrades: () => upgrades,
        revoke: () => {
            authorized = false;
        },
    };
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
it('rejects wrong local credentials, origin and nonterminal routes before upstream', async () => {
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
});
it('rejects invalid resize and oversized user input without forwarding', async () => {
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
});
it('forwards terminal busy state frames without dropping the socket', async () => {
    const f = await fixture();
    const client = f.open();
    const frames = await ready(client);
    f.broadcast(JSON.stringify({ type: 'busy', busy: true }));
    f.broadcast(JSON.stringify({ type: 'busy', busy: false }));
    await until(() => frames.length === 3);
    expect(JSON.parse(frames[1]!.bytes.toString())).toEqual({ type: 'busy', busy: true });
    expect(JSON.parse(frames[2]!.bytes.toString())).toEqual({ type: 'busy', busy: false });
    expect(client.readyState).toBe(WebSocket.OPEN);
});
