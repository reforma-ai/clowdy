import { afterAll, expect, test } from 'bun:test';
import { connect, createServer } from 'node:net';

import { cleanTempDirs, startHarness, waitFor } from './helpers';

afterAll(cleanTempDirs);

test('remote browser routes require loopback, bearer, owner capability and no origin', async () => {
    const reserve = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const directPort = reserve.port!;
    reserve.stop(true);
    const h = await startHarness({ direct: { host: '127.0.0.1', port: directPort } });
    const bearer = `Bearer ${h.config.token}`;
    const ownerHeaders = { authorization: bearer, 'x-clowdy-browser-environment': 'env_12345678' };
    try {
        expect((await fetch(`${h.url}/v1/remote-browser-owner`)).status).toBe(401);
        expect(
            (
                await fetch(`${h.url}/v1/remote-browser-owner`, {
                    headers: { ...ownerHeaders, authorization: 'Bearer wrong' },
                })
            ).status
        ).toBe(401);
        expect(
            (await fetch(`${h.url}/v1/remote-browser-owner`, { headers: { ...ownerHeaders, origin: 'app://clowdy' } }))
                .status
        ).toBe(403);
        expect(
            (
                await fetch(`${h.url}/v1/remote-browser-stream`, {
                    headers: { authorization: bearer, 'x-clowdy-browser-capability': 'invalid' },
                })
            ).status
        ).toBe(401);
        expect(
            (await fetch(`http://127.0.0.1:${directPort}/v1/remote-browser-owner`, { headers: ownerHeaders })).status
        ).toBe(403);
        expect(
            (
                await fetch(`http://127.0.0.1:${directPort}/v1/remote-browser-stream`, {
                    headers: { authorization: bearer },
                })
            ).status
        ).toBe(403);
    } finally {
        await h.stop();
    }
});

test('owner disconnect closes the stream through the real daemon and rejects its stale capability', async () => {
    const h = await startHarness();
    let closed = false;
    const target = createServer(socket => {
        socket.on('close', () => {
            closed = true;
        });
        socket.on('data', data => socket.write(data));
    });
    await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve));
    const port = (target.address() as { port: number }).port;
    const owner = new WebSocket(`${h.url.replace('http:', 'ws:')}/v1/remote-browser-owner`, {
        headers: { authorization: `Bearer ${h.config.token}`, 'x-clowdy-browser-environment': 'env_12345678' },
    } as never);
    let stream: WebSocket | undefined;
    try {
        const capability = await new Promise<string>((resolve, reject) => {
            owner.onmessage = event => resolve(JSON.parse(String(event.data)).capability);
            owner.onerror = () => reject(new Error('owner failed'));
        });
        stream = new WebSocket(`${h.url.replace('http:', 'ws:')}/v1/remote-browser-stream`, {
            headers: { authorization: `Bearer ${h.config.token}`, 'x-clowdy-browser-capability': capability },
        } as never);
        const opened = new Promise<void>((resolve, reject) => {
            stream!.onopen = () => stream!.send(JSON.stringify({ type: 'open', host: '127.0.0.1', port }));
            stream!.onmessage = event => {
                if (JSON.parse(String(event.data)).type === 'opened') resolve();
            };
            stream!.onerror = () => reject(new Error('stream failed'));
        });
        await opened;
        owner.close();
        await waitFor(() => closed, 'remote socket closed on owner disconnect');
        expect(
            (
                await fetch(`${h.url}/v1/remote-browser-stream`, {
                    headers: { authorization: `Bearer ${h.config.token}`, 'x-clowdy-browser-capability': capability },
                })
            ).status
        ).toBe(401);
    } finally {
        stream?.close();
        owner.close();
        await new Promise<void>(resolve => target.close(() => resolve()));
        await h.stop();
    }
});

test('shared daemon rejects stream messages over the stream limit', async () => {
    const h = await startHarness();
    const owner = new WebSocket(`${h.url.replace('http:', 'ws:')}/v1/remote-browser-owner`, {
        headers: { authorization: `Bearer ${h.config.token}`, 'x-clowdy-browser-environment': 'env_12345678' },
    } as never);
    let stream: WebSocket | undefined;
    try {
        const capability = await new Promise<string>((resolve, reject) => {
            owner.onmessage = event => resolve(JSON.parse(String(event.data)).capability);
            owner.onerror = () => reject(new Error('owner failed'));
        });
        stream = new WebSocket(`${h.url.replace('http:', 'ws:')}/v1/remote-browser-stream`, {
            headers: { authorization: `Bearer ${h.config.token}`, 'x-clowdy-browser-capability': capability },
        } as never);
        const code = await new Promise<number>((resolve, reject) => {
            stream!.onopen = () => stream!.send(new Uint8Array(16385));
            stream!.onclose = event => resolve(event.code);
            stream!.onerror = () => reject(new Error('stream failed'));
        });
        expect(code).toBe(1009);
    } finally {
        stream?.close();
        owner.close();
        await h.stop();
    }
});

test('oversized owner message revokes its stream even if the owner does not complete the close handshake', async () => {
    const h = await startHarness();
    const target = createServer();
    await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve));
    const remotePort = (target.address() as { port: number }).port;
    const targetConnection = new Promise<import('node:net').Socket>(resolve => target.once('connection', resolve));
    const raw = connect(Number(new URL(h.url).port), '127.0.0.1');
    let stream: WebSocket | undefined;
    try {
        const capability = await new Promise<string>((resolve, reject) => {
            let received = Buffer.alloc(0);
            raw.on('error', reject);
            raw.on('data', function read(chunk) {
                received = Buffer.concat([received, chunk]);
                const end = received.indexOf('\r\n\r\n');
                if (end < 0 || received.length < end + 6) return;
                const offset = end + 4;
                const length = received[offset + 1] & 127;
                if (length > 125 || received.length < offset + 2 + length) return;
                raw.off('data', read);
                resolve(JSON.parse(received.subarray(offset + 2, offset + 2 + length).toString()).capability);
            });
            raw.write(
                `GET /v1/remote-browser-owner HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\nAuthorization: Bearer ${h.config.token}\r\nX-Clowdy-Browser-Environment: env_12345678\r\n\r\n`
            );
        });
        stream = new WebSocket(`${h.url.replace('http:', 'ws:')}/v1/remote-browser-stream`, {
            headers: { authorization: `Bearer ${h.config.token}`, 'x-clowdy-browser-capability': capability },
        } as never);
        await new Promise<void>((resolve, reject) => {
            stream!.onopen = () => stream!.send(JSON.stringify({ type: 'open', host: '127.0.0.1', port: remotePort }));
            stream!.onmessage = () => resolve();
            stream!.onerror = () => reject(new Error('stream failed'));
        });
        const upstream = await targetConnection;
        let closed = false;
        upstream.once('close', () => {
            closed = true;
        });
        // A masked 1025-byte binary frame; intentionally do not respond to a close frame.
        const frame = Buffer.alloc(8 + 1025);
        frame.set([0x82, 0xfe, 0x04, 0x01], 0);
        raw.write(frame);
        await waitFor(() => closed, 'revocation closes upstream before close handshake');
        expect(
            (
                await fetch(`${h.url}/v1/remote-browser-stream`, {
                    headers: {
                        authorization: `Bearer ${h.config.token}`,
                        'x-clowdy-browser-capability': capability,
                    },
                })
            ).status
        ).toBe(401);
    } finally {
        stream?.close();
        raw.destroy();
        await new Promise<void>(resolve => target.close(() => resolve()));
        await h.stop();
    }
});
