import { expect, test } from 'bun:test';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import WebSocket from 'ws';

import { openBrowserMux } from '../../desktop/src/main/remote/browserMux';
import { browserMux } from '../src/http/browserMux';

import type { BrowserStreamChannel } from '../../desktop/src/main/remote/browserStream';

test('multiplexes large independent streams, isolates cancellation, and closes on owner teardown', async () => {
    const sockets: Socket[] = [];
    const remote = createServer(socket => {
        sockets.push(socket);
        socket.pipe(socket);
    });
    await new Promise<void>(resolve => remote.listen(0, '127.0.0.1', resolve));
    const address = remote.address();
    if (!address || typeof address === 'string') throw new Error('Fixture did not bind');
    const mux = browserMux();
    const token = mux.issue({ generation: 1, signal: new AbortController().signal }).capability;
    const daemon = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (request, server) => mux.open(request, server, false),
        websocket: mux.handler,
    });
    const channel = new WebSocket(`ws://127.0.0.1:${daemon.port}/`);
    const ownerAbort = new AbortController();
    try {
        await once(channel, 'open');
        const owner = await openBrowserMux(channel as unknown as BrowserStreamChannel, token, ownerAbort.signal);
        const streamAbort = new AbortController();
        const [first, second] = await Promise.all([
            owner.open('127.0.0.1', address.port, streamAbort.signal),
            owner.open('127.0.0.1', address.port, ownerAbort.signal),
        ]);
        const payload = Buffer.alloc(180000, 0x8a);
        const chunks: Buffer[] = [];
        let received = 0;
        const echo = new Promise<Buffer>((resolve, reject) => {
            second.on('data', (chunk: Buffer) => {
                chunks.push(chunk);
                received += chunk.length;
                if (received >= payload.length) resolve(Buffer.concat(chunks));
            });
            second.once('error', reject);
        });
        second.pause();
        second.write(payload);
        await new Promise<void>(resolve => setTimeout(resolve, 50));
        second.resume();
        expect((await echo).equals(payload)).toBe(true);
        const firstClosed = new Promise<void>(resolve => first.once('close', resolve));
        streamAbort.abort();
        await firstClosed;
        const marker = new Promise<string>((resolve, reject) => {
            second.once('data', (chunk: Buffer) => resolve(chunk.toString()));
            second.once('error', reject);
        });
        second.write('still-open');
        expect(await marker).toBe('still-open');
        const third = await owner.open('127.0.0.1', address.port, ownerAbort.signal);
        const secondClosed = new Promise<void>(resolve => second.once('close', resolve));
        sockets[1].resetAndDestroy();
        await secondClosed;
        const thirdMarker = new Promise<string>((resolve, reject) => {
            third.once('data', (chunk: Buffer) => resolve(chunk.toString()));
            third.once('error', reject);
        });
        third.write('after-reset');
        expect(await thirdMarker).toBe('after-reset');
        const remoteClosed = Promise.all(
            sockets.filter(socket => !socket.destroyed).map(socket => once(socket, 'close'))
        );
        owner.close();
        await remoteClosed;
        expect(sockets.every(socket => socket.destroyed)).toBe(true);
    } finally {
        ownerAbort.abort();
        channel.terminate();
        for (const socket of sockets) socket.destroy();
        daemon.stop(true);
        await new Promise<void>(resolve => remote.close(() => resolve()));
    }
});

test('rejects an incorrect daemon token before opening any TCP stream', async () => {
    let connections = 0;
    const remote = createServer(socket => {
        connections++;
        socket.destroy();
    });
    await new Promise<void>(resolve => remote.listen(0, '127.0.0.1', resolve));
    const mux = browserMux();
    mux.issue({ generation: 1, signal: new AbortController().signal });
    const daemon = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (request, server) => mux.open(request, server, false),
        websocket: mux.handler,
    });
    const channel = new WebSocket(`ws://127.0.0.1:${daemon.port}/`);
    try {
        await once(channel, 'open');
        await expect(
            openBrowserMux(channel as unknown as BrowserStreamChannel, 'wrong-test-token', new AbortController().signal)
        ).rejects.toThrow();
        expect(connections).toBe(0);
    } finally {
        channel.terminate();
        daemon.stop(true);
        await new Promise<void>(resolve => remote.close(() => resolve()));
    }
});
