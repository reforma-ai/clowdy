import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createServer, type Server, type Socket } from 'node:net';

import { remoteBrowserStreams } from '../src/http/remoteBrowserStream';
import { cleanTempDirs, type Harness, startHarness, waitFor } from './helpers';

let h: Harness;
let tcp: Server;
let upstream: Socket | undefined;
let port: number;
let server: ReturnType<typeof Bun.serve>;
let streams: ReturnType<typeof remoteBrowserStreams>;
let session: ReturnType<ReturnType<typeof remoteBrowserStreams>['createSession']>;
const sockets: WebSocket[] = [];

beforeEach(async () => {
    h = await startHarness();
    streams = remoteBrowserStreams();
    session = streams.createSession({ environmentId: 'environment-a', generation: 1 });
    server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (request, server) => streams.open(request, server, h.config.token, false),
        websocket: streams.handler,
    });
    tcp = createServer(socket => {
        upstream = socket;
        socket.on('data', data => socket.write(data));
    });
    await new Promise<void>(resolve => tcp.listen(0, '127.0.0.1', resolve));
    port = (tcp.address() as { port: number }).port;
});

afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    upstream?.destroy();
    upstream = undefined;
    await new Promise<void>(resolve => tcp.close(() => resolve()));
    await h.stop();
    server.stop(true);
    cleanTempDirs();
});

async function stream() {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/v1/remote-browser-stream`, {
        headers: { authorization: `Bearer ${h.config.token}`, 'x-clowdy-browser-capability': session.capability },
    } as never);
    sockets.push(socket);
    socket.binaryType = 'arraybuffer';
    const messages: (string | ArrayBuffer)[] = [];
    socket.onmessage = event => messages.push(event.data as string | ArrayBuffer);
    await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error('WebSocket refused'));
    });
    return { socket, messages };
}

test('authenticates the upgrade and refuses all browser origins', async () => {
    const path = '/v1/remote-browser-stream';
    expect((await fetch(`http://127.0.0.1:${server.port}${path}`)).status).toBe(401);
    expect(
        (
            await fetch(`http://127.0.0.1:${server.port}${path}`, {
                headers: { authorization: `Bearer ${h.config.token}`, origin: 'app://clowdy' },
            })
        ).status
    ).toBe(403);
});

test('resolves and exchanges bytes only when the receiver grants credit and cancels on disconnect', async () => {
    const { socket, messages } = await stream();
    socket.send(JSON.stringify({ type: 'open', host: 'localhost', port }));
    await waitFor(() => messages.some(x => typeof x === 'string' && JSON.parse(x).type === 'opened'), 'stream open');
    socket.send(new TextEncoder().encode('synthetic-marker'));
    await waitFor(() => messages.some(x => typeof x === 'string' && JSON.parse(x).type === 'credit'), 'write credit');
    expect(messages.filter(x => x instanceof ArrayBuffer)).toHaveLength(0);
    socket.send(JSON.stringify({ type: 'credit', bytes: 64 }));
    await waitFor(() => messages.some(x => x instanceof ArrayBuffer), 'remote bytes');
    expect(new TextDecoder().decode(messages.find(x => x instanceof ArrayBuffer) as ArrayBuffer)).toBe(
        'synthetic-marker'
    );
    let closed = false;
    upstream!.on('close', () => {
        closed = true;
    });
    socket.close();
    await waitFor(() => closed, 'upstream closed');
});

test('rejects data sent before opening the stream', async () => {
    const { socket } = await stream();
    const closed = new Promise<number>(resolve => {
        socket.onclose = event => resolve(event.code);
    });
    socket.send(new Uint8Array([1]));
    expect(await closed).toBe(1008);
    expect(upstream).toBeUndefined();
});

test('rejects an oversized WebSocket frame before opening a TCP connection', async () => {
    const { socket } = await stream();
    const closed = new Promise<void>(resolve => {
        socket.onclose = () => resolve();
    });
    socket.send(new Uint8Array(16385));
    await closed;
    expect(upstream).toBeUndefined();
});

test('releases the channel after both sides finish their byte streams', async () => {
    const { socket, messages } = await stream();
    socket.send(JSON.stringify({ type: 'open', host: '127.0.0.1', port }));
    await waitFor(() => messages.some(x => typeof x === 'string' && JSON.parse(x).type === 'opened'), 'stream open');
    socket.send(JSON.stringify({ type: 'credit', bytes: 64 }));
    socket.send(new TextEncoder().encode('finished'));
    socket.send(JSON.stringify({ type: 'end' }));
    const closed = new Promise<number>(resolve => {
        socket.onclose = event => resolve(event.code);
    });
    expect(await closed).toBe(1000);
    expect(new TextDecoder().decode(messages.find(x => x instanceof ArrayBuffer) as ArrayBuffer)).toBe('finished');
    expect(messages.some(x => typeof x === 'string' && JSON.parse(x).type === 'end')).toBe(true);
});

test('rejects excessive receive credit and closes the remote socket', async () => {
    const { socket, messages } = await stream();
    socket.send(JSON.stringify({ type: 'open', host: '127.0.0.1', port }));
    await waitFor(() => messages.some(x => typeof x === 'string' && JSON.parse(x).type === 'opened'), 'stream open');
    let upstreamClosed = false;
    upstream!.on('close', () => {
        upstreamClosed = true;
    });
    const closed = new Promise<number>(resolve => {
        socket.onclose = event => resolve(event.code);
    });
    socket.send(JSON.stringify({ type: 'credit', bytes: 65537 }));
    expect(await closed).toBe(1008);
    await waitFor(() => upstreamClosed, 'upstream closed');
});

test('limits pending streams before they open TCP connections', async () => {
    for (let i = 0; i < 32; i++) await stream();
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/remote-browser-stream`, {
        headers: {
            authorization: `Bearer ${h.config.token}`,
            'x-clowdy-browser-capability': session.capability,
            connection: 'Upgrade',
            upgrade: 'websocket',
            'sec-websocket-key': 'AAAAAAAAAAAAAAAAAAAAAA==',
            'sec-websocket-version': '13',
        },
    });
    expect(response.status).toBe(503);
    expect(upstream).toBeUndefined();
});

test('rejects missing, wrong and revoked session capabilities even with the daemon bearer', async () => {
    const headers = { authorization: `Bearer ${h.config.token}` };
    const url = `http://127.0.0.1:${server.port}/v1/remote-browser-stream`;
    expect((await fetch(url, { headers })).status).toBe(401);
    expect((await fetch(url, { headers: { ...headers, 'x-clowdy-browser-capability': 'wrong' } })).status).toBe(401);
    session.revoke();
    expect(
        (await fetch(url, { headers: { ...headers, 'x-clowdy-browser-capability': session.capability } })).status
    ).toBe(401);
});

test('revocation closes the session streams without affecting another generation', async () => {
    const { socket, messages } = await stream();
    socket.send(JSON.stringify({ type: 'open', host: '127.0.0.1', port }));
    await waitFor(() => messages.some(x => typeof x === 'string' && JSON.parse(x).type === 'opened'), 'stream open');
    let upstreamClosed = false;
    upstream!.on('close', () => {
        upstreamClosed = true;
    });
    const closed = new Promise<number>(resolve => {
        socket.onclose = event => resolve(event.code);
    });
    const next = streams.createSession({ environmentId: 'environment-a', generation: 2 });
    session.revoke();
    expect(await closed).toBe(1008);
    await waitFor(() => upstreamClosed, 'upstream closed');
    session = next;
    const other = await stream();
    expect(other.socket.readyState).toBe(WebSocket.OPEN);
});

test('revocation closes pending streams before a TCP connection opens', async () => {
    const { socket } = await stream();
    const closed = new Promise<number>(resolve => {
        socket.onclose = event => resolve(event.code);
    });
    session.revoke();
    expect(await closed).toBe(1008);
    expect(upstream).toBeUndefined();
});

test('limits capability sessions and releases a slot on revocation', () => {
    for (let i = 0; i < 31; i++) streams.createSession({ environmentId: `other-${i}`, generation: 1 });
    expect(() => streams.createSession({ environmentId: 'overflow', generation: 1 })).toThrow();
    session.revoke();
    expect(streams.createSession({ environmentId: 'replacement', generation: 1 }).capability).toHaveLength(43);
});

test('expires accepted upgrades whose WebSocket never opens', async () => {
    const orphaned = remoteBrowserStreams();
    const capability = orphaned.createSession({ environmentId: 'environment-a', generation: 1 }).capability;
    const request = new Request('http://127.0.0.1/v1/remote-browser-stream', {
        headers: {
            authorization: `Bearer ${h.config.token}`,
            'x-clowdy-browser-capability': capability,
            upgrade: 'websocket',
        },
    });
    const upgrades: unknown[] = [];
    const socketServer = {
        upgrade: (_request: Request, options: unknown) => {
            upgrades.push(options);
            return true;
        },
    };
    for (let i = 0; i < 32; i++)
        expect(orphaned.open(request, socketServer as never, h.config.token, false)).toBeUndefined();
    expect(orphaned.open(request, socketServer as never, h.config.token, false)?.status).toBe(503);
    await Bun.sleep(5100);
    expect(orphaned.open(request, socketServer as never, h.config.token, false)).toBeUndefined();
    let closed = false;
    const stale = {
        data: (upgrades[0] as { data: unknown }).data,
        close: () => {
            closed = true;
        },
    };
    orphaned.handler.open?.(stale as never);
    expect(closed).toBe(true);
    orphaned.handler.close?.({ data: (upgrades[32] as { data: unknown }).data } as never, 1000, '');
});
