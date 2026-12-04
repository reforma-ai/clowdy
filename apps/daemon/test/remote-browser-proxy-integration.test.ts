import { expect, test } from 'bun:test';
import { once } from 'node:events';
import { connect, createServer, type Socket } from 'node:net';
import WebSocket from 'ws';

import { openBrowserProxy } from '../../desktop/src/main/remote/browserProxy';
import { type BrowserStreamChannel, openBrowserStream } from '../../desktop/src/main/remote/browserStream';
import { remoteBrowserStreams } from '../src/http/remoteBrowserStream';

test('proxies a large binary exchange and tears down the remote socket on disable', async () => {
    const token = 'synthetic-daemon-token';
    const fixture = createServer();
    const incoming = once(fixture, 'connection') as Promise<[Socket]>;
    fixture.on('connection', socket => {
        socket.write('remote-marker:');
        socket.pipe(socket);
    });
    await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
    const address = fixture.address();
    if (!address || typeof address === 'string') throw new Error('Fixture did not bind');

    const streams = remoteBrowserStreams();
    const lease = streams.createSession({ environmentId: 'env-test', generation: 1 });
    const daemon = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (request, server) => streams.open(request, server, token, false),
        websocket: streams.handler,
    });
    const proxy = await openBrowserProxy(async (host, port, signal) => {
        // Test-only loopback transport. Production requires a verified private SSH channel.
        const channel = new WebSocket(`ws://127.0.0.1:${daemon.port}/v1/remote-browser-stream`, {
            headers: { authorization: `Bearer ${token}`, 'x-clowdy-browser-capability': lease.capability },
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
        let bytes = 0;
        const payload = Buffer.alloc(150000, 0x91);
        const expected = Buffer.concat([
            Buffer.from('HTTP/1.1 200 Connection Established\r\n\r\nremote-marker:'),
            payload,
        ]);
        const result = new Promise<Buffer>((resolve, reject) => {
            client.on('data', chunk => {
                chunks.push(chunk);
                bytes += chunk.length;
                if (bytes >= expected.length) resolve(Buffer.concat(chunks));
            });
            client.on('error', reject);
        });
        client.write(payload);
        expect(await result).toEqual(expected);
        const [upstream] = await incoming;
        const closed = once(upstream, 'close');
        proxy.disable();
        await closed;
        expect(upstream.destroyed).toBe(true);
    } finally {
        client.destroy();
        lease.revoke();
        await proxy.close();
        daemon.stop(true);
        await new Promise<void>(resolve => fixture.close(() => resolve()));
    }
});
