import { connect, createServer } from 'node:net';
import { describe, expect, it } from 'vitest';

import { openBrowserProxy } from './browserProxy';

import type { Socket } from 'node:net';

function readUntil(socket: Socket, marker: string): Promise<string> {
    return new Promise((resolve, reject) => {
        let text = '';
        socket.on('data', function read(data) {
            text += data.toString();
            if (text.includes(marker)) {
                socket.off('data', read);
                resolve(text);
            }
        });
        socket.once('error', reject);
        socket.once('close', () => reject(new Error('closed before response')));
    });
}

describe('remote browser proxy', () => {
    it('authenticates CONNECT and sends its authority to the remote connector', async () => {
        const target = createServer(socket => socket.pipe(socket));
        await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve));
        const address = target.address();
        if (!address || typeof address === 'string') throw new Error('no address');
        const calls: Array<[string, number]> = [];
        const proxy = await openBrowserProxy(async (host, port) => {
            calls.push([host, port]);
            return connect(address.port, '127.0.0.1');
        });
        try {
            const socket = connect(proxy.port, '127.0.0.1');
            const auth = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
            socket.write(
                `CONNECT remote-only.test:443 HTTP/1.1\r\nHost: remote-only.test:443\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`
            );
            expect(await readUntil(socket, '\r\n\r\n')).toContain('200 Connection Established');
            socket.write('marker');
            expect(await readUntil(socket, 'marker')).toBe('marker');
            expect(calls).toEqual([['remote-only.test', 443]]);
            socket.destroy();
        } finally {
            await proxy.close();
            await new Promise<void>(resolve => target.close(() => resolve()));
        }
    });

    it('rejects unauthenticated requests and keeps its port bound after disable', async () => {
        const proxy = await openBrowserProxy(async () => {
            throw new Error('must not open');
        });
        try {
            const socket = connect(proxy.port, '127.0.0.1');
            socket.write('CONNECT localhost:80 HTTP/1.1\r\nHost: localhost:80\r\n\r\n');
            expect(await readUntil(socket, '\r\n\r\n')).toContain('407 Proxy Authentication Required');
            proxy.disable();
            const retry = connect(proxy.port, '127.0.0.1');
            retry.write('CONNECT localhost:80 HTTP/1.1\r\nHost: localhost:80\r\n\r\n');
            expect(await readUntil(retry, '\r\n\r\n')).toContain('503 Service Unavailable');
        } finally {
            await proxy.close();
        }
    });

    it('rejects ambiguous authorities before opening a stream', async () => {
        const calls: string[] = [];
        const proxy = await openBrowserProxy(async host => {
            calls.push(host);
            throw new Error('unexpected');
        });
        try {
            const socket = connect(proxy.port, '127.0.0.1');
            const auth = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
            socket.write(
                `CONNECT localhost:80 HTTP/1.1\r\nHost: other:80\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`
            );
            expect(await readUntil(socket, '\r\n\r\n')).toContain('400 Bad Request');
            expect(calls).toEqual([]);
        } finally {
            await proxy.close();
        }
    });

    it('cancels pending opens on disable', async () => {
        let started!: () => void;
        let cancelled!: () => void;
        const opening = new Promise<void>(resolve => {
            started = resolve;
        });
        const aborted = new Promise<void>(resolve => {
            cancelled = resolve;
        });
        const proxy = await openBrowserProxy(
            (_host, _port, signal) =>
                new Promise((_resolve, reject) => {
                    signal.addEventListener(
                        'abort',
                        () => {
                            cancelled();
                            reject(new Error('cancelled'));
                        },
                        { once: true }
                    );
                    started();
                })
        );
        try {
            const socket = connect(proxy.port, '127.0.0.1');
            socket.on('error', () => undefined);
            const auth = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
            socket.write(
                `CONNECT localhost:80 HTTP/1.1\r\nHost: localhost:80\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`
            );
            await opening;
            proxy.disable();
            await aborted;
            expect(
                socket.destroyed || (await new Promise<boolean>(resolve => socket.once('close', () => resolve(true))))
            ).toBe(true);
        } finally {
            await proxy.close();
        }
    });

    it('closes an established tunnel when disabled', async () => {
        const target = createServer();
        const connected = new Promise<Socket>(resolve => target.once('connection', resolve));
        await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve));
        const address = target.address();
        if (!address || typeof address === 'string') throw new Error('no address');
        const proxy = await openBrowserProxy(async () => connect(address.port, '127.0.0.1'));
        try {
            const socket = connect(proxy.port, '127.0.0.1');
            const auth = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
            socket.write(
                `CONNECT localhost:80 HTTP/1.1\r\nHost: localhost:80\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`
            );
            expect(await readUntil(socket, '\r\n\r\n')).toContain('200 Connection Established');
            const peer = await connected;
            const peerClosed = new Promise<void>(resolve => peer.once('close', () => resolve()));
            proxy.disable();
            await peerClosed;
            expect(peer.destroyed).toBe(true);
        } finally {
            await proxy.close();
            await new Promise<void>(resolve => target.close(() => resolve()));
        }
    });

    it('delivers buffered data when a remote peer closes under backpressure', async () => {
        const payload = Buffer.alloc(4 * 1024 * 1024, 7);
        const target = createServer(socket => socket.end(payload));
        await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve));
        const address = target.address();
        if (!address || typeof address === 'string') throw new Error('no address');
        const proxy = await openBrowserProxy(async () => connect(address.port, '127.0.0.1'));
        try {
            const socket = connect(proxy.port, '127.0.0.1');
            const auth = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
            socket.write(
                `CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`
            );
            const chunks: Buffer[] = [];
            let paused = false;
            await new Promise<void>((resolve, reject) => {
                socket.on('data', data => {
                    chunks.push(data);
                    if (!paused) {
                        paused = true;
                        socket.pause();
                        setTimeout(() => socket.resume(), 100);
                    }
                });
                socket.once('end', resolve);
                socket.once('error', reject);
            });
            const received = Buffer.concat(chunks);
            const split = received.indexOf('\r\n\r\n') + 4;
            expect(received.subarray(split).equals(payload)).toBe(true);
        } finally {
            await proxy.close();
            await new Promise<void>(resolve => target.close(() => resolve()));
        }
    });
});
