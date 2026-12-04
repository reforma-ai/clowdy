import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createServer, type Server, type Socket } from 'node:net';

import { remoteBrowserStreams } from '../src/http/remoteBrowserStream';
import { waitFor } from './helpers';

const token = 'synthetic-token';
const environment = 'env_12345678';
let owners: ReturnType<typeof Bun.serve>;
let streams: ReturnType<typeof Bun.serve>;
let remote: Server;
let accepted: Socket | undefined;
const clients: WebSocket[] = [];

beforeEach(async () => {
    const registry = remoteBrowserStreams();
    owners = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (request, server) => registry.openOwner(request, server, token, false),
        websocket: registry.ownerHandler,
    });
    streams = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (request, server) => registry.open(request, server, token, false),
        websocket: registry.handler,
    });
    remote = createServer(socket => {
        accepted = socket;
    });
    await new Promise<void>(resolve => remote.listen(0, '127.0.0.1', resolve));
});

afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    accepted?.destroy();
    accepted = undefined;
    await new Promise<void>(resolve => remote.close(() => resolve()));
    owners.stop(true);
    streams.stop(true);
});

function websocket(port: number, headers: Record<string, string>) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/`, { headers } as never);
    clients.push(socket);
    return socket;
}

async function owner(environmentId = environment) {
    const socket = websocket(owners.port!, {
        authorization: `Bearer ${token}`,
        'x-clowdy-browser-environment': environmentId,
    });
    const first = await new Promise<{ type: string; generation: number; capability: string }>((resolve, reject) => {
        socket.onmessage = event => resolve(JSON.parse(event.data as string));
        socket.onerror = () => reject(new Error('Owner refused'));
    });
    return { socket, ...first };
}

async function stream(capability: string) {
    const socket = websocket(streams.port!, {
        authorization: `Bearer ${token}`,
        'x-clowdy-browser-capability': capability,
    });
    await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error('Stream refused'));
    });
    return socket;
}

test('rejects owner requests without bearer, with an Origin or an invalid environment', async () => {
    const url = `http://127.0.0.1:${owners.port}/`;
    expect((await fetch(url)).status).toBe(401);
    expect(
        (await fetch(url, { headers: { authorization: `Bearer ${token}`, origin: 'http://example.test' } })).status
    ).toBe(403);
    expect(
        (await fetch(url, { headers: { authorization: `Bearer ${token}`, 'x-clowdy-browser-environment': 'bad' } }))
            .status
    ).toBe(400);
    const registry = remoteBrowserStreams();
    const request = new Request(url, {
        headers: { authorization: `Bearer ${token}`, 'x-clowdy-browser-environment': environment },
    });
    expect(registry.openOwner(request, {} as never, token, true)?.status).toBe(403);
});

test('owner disconnect revokes its capability and closes its active TCP stream', async () => {
    const first = await owner();
    expect(first.type).toBe('owner');
    const channel = await stream(first.capability);
    channel.send(
        JSON.stringify({ type: 'open', host: '127.0.0.1', port: (remote.address() as { port: number }).port })
    );
    await waitFor(() => !!accepted, 'remote connection');
    let remoteClosed = false;
    accepted!.once('close', () => {
        remoteClosed = true;
    });
    const closed = new Promise(resolve => {
        channel.onclose = resolve;
    });
    first.socket.close();
    await closed;
    await waitFor(() => remoteClosed, 'remote closure');
    const response = await fetch(`http://127.0.0.1:${streams.port}/`, {
        headers: { authorization: `Bearer ${token}`, 'x-clowdy-browser-capability': first.capability },
    });
    expect(response.status).toBe(401);
});

test('replacement owner revokes the old generation without revoking the new one', async () => {
    const first = await owner();
    const old = await stream(first.capability);
    const closed = new Promise(resolve => {
        old.onclose = resolve;
    });
    const next = await owner();
    await closed;
    expect(next.generation).toBeGreaterThan(first.generation);
    expect(next.capability).not.toBe(first.capability);
    const response = await fetch(`http://127.0.0.1:${streams.port}/`, {
        headers: { authorization: `Bearer ${token}`, 'x-clowdy-browser-capability': first.capability },
    });
    expect(response.status).toBe(401);
    expect((await stream(next.capability)).readyState).toBe(WebSocket.OPEN);
});

test('unexpected owner messages revoke its capability', async () => {
    const current = await owner();
    const channel = await stream(current.capability);
    const closed = new Promise(resolve => {
        channel.onclose = resolve;
    });
    current.socket.send('unexpected');
    await closed;
    const response = await fetch(`http://127.0.0.1:${streams.port}/`, {
        headers: { authorization: `Bearer ${token}`, 'x-clowdy-browser-capability': current.capability },
    });
    expect(response.status).toBe(401);
});

test('replacing one environment does not revoke another environment', async () => {
    const first = await owner();
    const other = await owner('env_other001');
    const otherStream = await stream(other.capability);
    const next = await owner();
    const old = await fetch(`http://127.0.0.1:${streams.port}/`, {
        headers: { authorization: `Bearer ${token}`, 'x-clowdy-browser-capability': first.capability },
    });
    expect([old.status, otherStream.readyState, (await stream(next.capability)).readyState]).toEqual([
        401,
        WebSocket.OPEN,
        WebSocket.OPEN,
    ]);
});

test('expires owner upgrades that never open and rejects a late open', async () => {
    const registry = remoteBrowserStreams();
    const request = new Request('http://127.0.0.1/', {
        headers: {
            authorization: `Bearer ${token}`,
            'x-clowdy-browser-environment': environment,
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
        expect(registry.openOwner(request, socketServer as never, token, false)).toBeUndefined();
    expect(registry.openOwner(request, socketServer as never, token, false)?.status).toBe(503);
    await Bun.sleep(5100);
    expect(registry.openOwner(request, socketServer as never, token, false)).toBeUndefined();
    let closed = false;
    const stale = {
        data: (upgrades[0] as { data: unknown }).data,
        close: () => {
            closed = true;
        },
    };
    registry.ownerHandler.open?.(stale as never);
    expect(closed).toBe(true);
    registry.ownerHandler.close?.({ data: (upgrades[32] as { data: unknown }).data } as never, 1000, '');
});

test('limits owner and stream upgrades together and frees capacity when either closes', () => {
    const registry = remoteBrowserStreams();
    const session = registry.createSession({ environmentId: environment, generation: 1 });
    const ownerRequest = new Request('http://127.0.0.1/', {
        headers: {
            authorization: `Bearer ${token}`,
            'x-clowdy-browser-environment': environment,
            upgrade: 'websocket',
        },
    });
    const streamRequest = new Request('http://127.0.0.1/', {
        headers: {
            authorization: `Bearer ${token}`,
            'x-clowdy-browser-capability': session.capability,
            upgrade: 'websocket',
        },
    });
    const upgrades: { data: { reservation: { release: () => void } } }[] = [];
    const server = {
        upgrade: (_request: Request, options: (typeof upgrades)[number]) => {
            upgrades.push(options);
            return true;
        },
    };
    for (let i = 0; i < 16; i++)
        expect(registry.openOwner(ownerRequest, server as never, token, false)).toBeUndefined();
    for (let i = 0; i < 16; i++) expect(registry.open(streamRequest, server as never, token, false)).toBeUndefined();
    expect(registry.openOwner(ownerRequest, server as never, token, false)?.status).toBe(503);
    expect(registry.open(streamRequest, server as never, token, false)?.status).toBe(503);
    upgrades[0].data.reservation.release();
    expect(registry.open(streamRequest, server as never, token, false)).toBeUndefined();
    upgrades[16].data.reservation.release();
    expect(registry.openOwner(ownerRequest, server as never, token, false)).toBeUndefined();
    for (const upgrade of upgrades) upgrade.data.reservation.release();
    session.revoke();
});

async function fillStreamSlots(capability: string, count: number): Promise<WebSocket[]> {
    const result: WebSocket[] = [];
    for (let i = 0; i < count; i++) result.push(await stream(capability));
    return result;
}

test('shares the owner and stream connection limit across real WebSockets', async () => {
    const current = await owner();
    const active = await fillStreamSlots(current.capability, 31);
    const response = await fetch(`http://127.0.0.1:${owners.port}/`, {
        headers: {
            authorization: `Bearer ${token}`,
            'x-clowdy-browser-environment': 'env_other001',
            connection: 'Upgrade',
            upgrade: 'websocket',
            'sec-websocket-key': 'AAAAAAAAAAAAAAAAAAAAAA==',
            'sec-websocket-version': '13',
        },
    });
    expect(response.status).toBe(503);
    const closed = new Promise<void>(resolve => {
        active[0].onclose = () => resolve();
    });
    active[0].close();
    await closed;
    const next = await owner('env_other001');
    expect(next.type).toBe('owner');
});
