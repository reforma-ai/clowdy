import { expect, test } from 'bun:test';
import { once } from 'node:events';
import { connect, createServer, type Socket } from 'node:net';
import WebSocket from 'ws';

import { openBrowserProxy } from '../../desktop/src/main/remote/browserProxy';
import { type BrowserStreamChannel, openBrowserStream } from '../../desktop/src/main/remote/browserStream';
import { remoteBrowserStreams } from '../src/http/remoteBrowserStream';

test('owner loss revokes its proxy stream and prevents reuse of its capability', async () => {
    const token = 'synthetic-daemon-token';
    const registry = remoteBrowserStreams();
    const ownerServer = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (request, server) => registry.openOwner(request, server, token, false),
        websocket: registry.ownerHandler,
    });
    const streamServer = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (request, server) => registry.open(request, server, token, false),
        websocket: registry.handler,
    });
    const target = createServer(socket => {
        socket.write('remote-marker');
        socket.pipe(socket);
    });
    const accepted = once(target, 'connection') as Promise<[Socket]>;
    await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve));
    const address = target.address();
    if (!address || typeof address === 'string') throw new Error('Fixture did not bind');
    const owner = new WebSocket(`ws://127.0.0.1:${ownerServer.port}/`, {
        headers: { authorization: `Bearer ${token}`, 'x-clowdy-browser-environment': 'env_test0001' },
    });
    const [message] = await once(owner, 'message');
    const value = JSON.parse(message.toString()) as { type: string; capability: string };
    expect(value.type).toBe('owner');
    const proxy = await openBrowserProxy(async (host, port, signal) => {
        const channel = new WebSocket(`ws://127.0.0.1:${streamServer.port}/`, {
            headers: { authorization: `Bearer ${token}`, 'x-clowdy-browser-capability': value.capability },
        });
        await once(channel, 'open');
        return openBrowserStream(channel as unknown as BrowserStreamChannel, host, port, signal);
    });
    const client = connect(proxy.port, '127.0.0.1');
    try {
        await once(client, 'connect');
        const authority = `localhost:${address.port}`;
        const auth = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
        client.write(
            `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`
        );
        const chunks: Buffer[] = [];
        const received = new Promise<string>((resolve, reject) => {
            client.on('data', data => {
                chunks.push(data);
                const text = Buffer.concat(chunks).toString();
                if (text.includes('remote-marker')) resolve(text);
            });
            client.on('error', reject);
        });
        expect(await received).toBe('HTTP/1.1 200 Connection Established\r\n\r\nremote-marker');
        const [upstream] = await accepted;
        const targetClosed = once(upstream, 'close');
        const clientClosed = once(client, 'close');
        owner.terminate();
        await targetClosed;
        await clientClosed;
        const response = await fetch(`http://127.0.0.1:${streamServer.port}/`, {
            headers: { authorization: `Bearer ${token}`, 'x-clowdy-browser-capability': value.capability },
        });
        expect([upstream.destroyed, client.destroyed, response.status]).toEqual([true, true, 401]);
        const retry = connect(proxy.port, '127.0.0.1');
        try {
            await once(retry, 'connect');
            const answer = once(retry, 'data');
            retry.write(
                `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`
            );
            expect((await answer)[0].toString()).toContain('502 Bad Gateway');
        } finally {
            retry.destroy();
        }
    } finally {
        client.destroy();
        owner.terminate();
        await proxy.close();
        ownerServer.stop(true);
        streamServer.stop(true);
        await new Promise<void>(resolve => target.close(() => resolve()));
    }
});
