import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { connect, createServer } from 'node:net';
import { Duplex } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';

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
    it('handles a keep-alive redirect over a stream that is not a network socket', async () => {
        const target = createHttpServer((_req, res) => {
            res.writeHead(302, {
                Location: 'http://remote.test/next',
                Connection: 'keep-alive',
                'Content-Length': '0',
            });
            res.end();
        });
        await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve));
        const address = target.address();
        if (!address || typeof address === 'string') throw new Error('no address');
        const proxy = await openBrowserProxy(async () => {
            const socket = connect(address.port, '127.0.0.1');
            return Duplex.from({ readable: socket, writable: socket });
        });
        try {
            const auth = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
            const status = await new Promise<number | undefined>((resolve, reject) => {
                const req = httpRequest(
                    {
                        host: '127.0.0.1',
                        port: proxy.port,
                        path: 'http://remote.test/',
                        headers: {
                            Host: 'remote.test',
                            'Proxy-Authorization': `Basic ${auth}`,
                        },
                    },
                    res => {
                        res.resume();
                        res.on('end', () => resolve(res.statusCode));
                    }
                );
                req.on('error', reject);
                req.end();
            });
            expect(status).toBe(302);
        } finally {
            await proxy.close();
            target.closeAllConnections();
            await new Promise<void>(resolve => target.close(() => resolve()));
        }
    });

    it('bounds concurrent remote opens even when requests share one local connection', async () => {
        let count = 0;
        const proxy = await openBrowserProxy(
            (_host, _port, signal) =>
                new Promise((_resolve, reject) => {
                    count++;
                    signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
                })
        );
        try {
            const socket = connect(proxy.port, '127.0.0.1');
            socket.on('error', () => undefined);
            const auth = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
            const request = `GET http://remote.test/ HTTP/1.1\r\nHost: remote.test\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`;
            socket.write(request.repeat(65));
            await new Promise(resolve => setTimeout(resolve, 200));
            expect(count).toBe(64);
            proxy.disable();
        } finally {
            await proxy.close();
        }
    });
    it('upgrades authenticated websocket requests through the remote stream', async () => {
        const server = createHttpServer();
        const wss = new WebSocketServer({ server });
        let seenAuth: string | undefined;
        wss.on('connection', (socket, req) => {
            seenAuth = req.headers['proxy-authorization'];
            socket.on('message', data => socket.send(data));
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('no address');
        const calls: Array<[string, number]> = [];
        const proxy = await openBrowserProxy(async (host, port) => {
            calls.push([host, port]);
            const socket = connect(address.port, '127.0.0.1');
            return Duplex.from({ readable: socket, writable: socket });
        });
        try {
            const socket = connect(proxy.port, '127.0.0.1');
            const auth = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
            socket.write(
                `GET ws://remote-only.test:8080/socket HTTP/1.1\r\nHost: remote-only.test:8080\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`
            );
            expect(await readUntil(socket, '\r\n\r\n')).toContain('101 Switching Protocols');
            const reply = new Promise<Buffer>(resolve => socket.once('data', resolve));
            socket.write(Buffer.from([0x81, 0x86, 1, 2, 3, 4, 108, 99, 113, 111, 100, 112]));
            expect((await reply).subarray(2).toString()).toBe('marker');
            expect({ calls, seenAuth: seenAuth ?? null }).toEqual({
                calls: [['remote-only.test', 8080]],
                seenAuth: null,
            });
            socket.destroy();
        } finally {
            await proxy.close();
            wss.close();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });
    it('forwards authenticated HTTP requests through the remote stream without proxy credentials', async () => {
        const target = createHttpServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        url: req.url,
                        host: req.headers.host,
                        auth: req.headers['proxy-authorization'] ?? null,
                        privateHeader: req.headers['x-remove'] ?? null,
                        body: Buffer.concat(chunks).toString(),
                    })
                );
            });
        });
        await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve));
        const address = target.address();
        if (!address || typeof address === 'string') throw new Error('no address');
        const calls: Array<[string, number]> = [];
        const proxy = await openBrowserProxy(async (host, port) => {
            calls.push([host, port]);
            const socket = connect(address.port, '127.0.0.1');
            return Duplex.from({ readable: socket, writable: socket });
        });
        try {
            const result = await new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
                const auth = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
                const req = httpRequest(
                    {
                        host: '127.0.0.1',
                        port: proxy.port,
                        method: 'POST',
                        path: 'http://remote-only.test:8080/a?q=1',
                        headers: {
                            Host: 'remote-only.test:8080',
                            'Proxy-Authorization': `Basic ${auth}`,
                            Connection: 'x-remove',
                            'X-Remove': 'secret',
                            'Content-Length': '6',
                        },
                    },
                    res => {
                        let body = '';
                        res.on('data', chunk => {
                            body += chunk;
                        });
                        res.on('end', () => resolve({ status: res.statusCode, body }));
                    }
                );
                req.on('error', reject);
                req.end('marker');
            });
            expect({ status: result.status, data: JSON.parse(result.body), calls }).toEqual({
                status: 200,
                data: { url: '/a?q=1', host: 'remote-only.test:8080', auth: null, privateHeader: null, body: 'marker' },
                calls: [['remote-only.test', 8080]],
            });
        } finally {
            await proxy.close();
            await new Promise<void>(resolve => target.close(() => resolve()));
        }
    });

    it('rejects HTTP requests with a mismatched host before opening a remote stream', async () => {
        const calls: string[] = [];
        const proxy = await openBrowserProxy(async host => {
            calls.push(host);
            throw new Error('unexpected');
        });
        try {
            const socket = connect(proxy.port, '127.0.0.1');
            const auth = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
            socket.write(
                `GET http://remote.test/ HTTP/1.1\r\nHost: desktop.test\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`
            );
            expect(await readUntil(socket, '\r\n\r\n')).toContain('400 Bad Request');
            expect(calls).toEqual([]);
        } finally {
            await proxy.close();
        }
    });

    it('does not open a remote stream for HTTP without proxy credentials', async () => {
        const calls: string[] = [];
        const proxy = await openBrowserProxy(async host => {
            calls.push(host);
            throw new Error('unexpected');
        });
        try {
            const socket = connect(proxy.port, '127.0.0.1');
            socket.write('GET http://remote.test/ HTTP/1.1\r\nHost: remote.test\r\n\r\n');
            expect(await readUntil(socket, '\r\n\r\n')).toContain('407 Proxy Authentication Required');
            expect(calls).toEqual([]);
        } finally {
            await proxy.close();
        }
    });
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
