import { once } from 'node:events';
import { afterEach, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import { type BrowserStreamChannel, openBrowserStream } from './browserStream';

const servers: WebSocketServer[] = [];
afterEach(async () => {
    for (const server of servers.splice(0)) {
        for (const client of server.clients) client.terminate();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

async function fixture() {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No server');
    const accepted = once(server, 'connection');
    const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
    await once(client, 'open');
    const [peer] = (await accepted) as [WebSocket];
    return { client, peer };
}

it('streams data in both directions across a credit window', async () => {
    const { client, peer } = await fixture();
    let received = 0;
    let markerSent = false;
    let finishReceived: () => void = () => undefined;
    const receivedAll = new Promise<void>(resolve => {
        finishReceived = resolve;
    });
    peer.on('message', (data, binary) => {
        if (binary) {
            const size = Buffer.isBuffer(data)
                ? data.length
                : Array.isArray(data)
                  ? data.reduce((sum, part) => sum + part.length, 0)
                  : data.byteLength;
            received += size;
            peer.send(JSON.stringify({ type: 'credit', bytes: size }));
            if (received === 100000) finishReceived();
        } else {
            const message = JSON.parse(data.toString());
            if (message.type === 'open') peer.send(JSON.stringify({ type: 'opened', credit: 65536 }));
            if (message.type === 'credit' && !markerSent) {
                markerSent = true;
                peer.send(Buffer.from('remote marker'));
            }
        }
    });
    const stream = await openBrowserStream(
        client as unknown as BrowserStreamChannel,
        'localhost',
        1234,
        new AbortController().signal
    );
    const remote = once(stream, 'data');
    await new Promise<void>((resolve, reject) =>
        stream.write(Buffer.alloc(100000, 1), error => (error ? reject(error) : resolve()))
    );
    await receivedAll;
    const [chunk] = await remote;
    expect([received, chunk.toString()]).toEqual([100000, 'remote marker']);
    stream.destroy();
});

it('closes a channel that sends data beyond its credit', async () => {
    const { client, peer } = await fixture();
    peer.once('message', () => peer.send(JSON.stringify({ type: 'opened', credit: 65536 })));
    const stream = await openBrowserStream(
        client as unknown as BrowserStreamChannel,
        'localhost',
        1234,
        new AbortController().signal
    );
    const closed = new Promise<void>(resolve => stream.once('close', resolve));
    peer.send(Buffer.alloc(16385));
    await closed;
    expect(stream.destroyed).toBe(true);
});

it('closes the stream when its operation is cancelled', async () => {
    const { client, peer } = await fixture();
    peer.once('message', () => peer.send(JSON.stringify({ type: 'opened', credit: 65536 })));
    const controller = new AbortController();
    const stream = await openBrowserStream(
        client as unknown as BrowserStreamChannel,
        'localhost',
        1234,
        controller.signal
    );
    const closed = once(peer, 'close');
    controller.abort();
    await closed;
    expect(stream.destroyed).toBe(true);
});

it('fails a stalled write when its operation is cancelled', async () => {
    const { client, peer } = await fixture();
    peer.once('message', () => peer.send(JSON.stringify({ type: 'opened', credit: 65536 })));
    const controller = new AbortController();
    const stream = await openBrowserStream(
        client as unknown as BrowserStreamChannel,
        'localhost',
        1234,
        controller.signal
    );
    const result = new Promise<Error | null | undefined>(resolve => stream.write(Buffer.alloc(100000), resolve));
    controller.abort();
    expect(await result).toBeInstanceOf(Error);
});

it('receives more than one window without granting credit ahead of the reader', async () => {
    const { client, peer } = await fixture();
    let sent = 0;
    let initialCredit = 0;
    peer.on('message', (data, binary) => {
        if (binary) return;
        const message = JSON.parse(data.toString());
        if (message.type === 'open') peer.send(JSON.stringify({ type: 'opened', credit: 65536 }));
        if (message.type === 'credit') {
            if (!sent) initialCredit = message.bytes;
            let remaining = Math.min(message.bytes, 200000 - sent);
            while (remaining > 0) {
                const count = Math.min(remaining, 16384);
                peer.send(Buffer.alloc(count, 42));
                remaining -= count;
                sent += count;
            }
            if (sent === 200000) peer.send(JSON.stringify({ type: 'end' }));
        }
    });
    const stream = await openBrowserStream(
        client as unknown as BrowserStreamChannel,
        'localhost',
        1234,
        new AbortController().signal
    );
    const deadline = Date.now() + 2000;
    while (stream.readableLength < 65536 && Date.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 10));
    expect([initialCredit, sent, stream.readableLength]).toEqual([65536, 65536, 65536]);
    let received = 0;
    for await (const chunk of stream) received += (chunk as Buffer).length;
    expect(received).toBe(200000);
});

it('rejects a malformed opened control frame', async () => {
    const { client, peer } = await fixture();
    peer.once('message', () => peer.send(JSON.stringify({ type: 'opened', credit: 65536, extra: true })));
    await expect(
        openBrowserStream(client as unknown as BrowserStreamChannel, 'localhost', 1234, new AbortController().signal)
    ).rejects.toThrow();
});
