import { createServer, request, type Server } from 'node:http';
import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import { openDirectProxy } from './directProxy';

const closes: Array<() => Promise<void>> = [];
afterEach(async () => {
    await Promise.all(closes.splice(0).map(close => close()));
});

async function listen(server: Server): Promise<number> {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    closes.push(() => new Promise(resolve => server.close(() => resolve())));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    return address.port;
}

async function proxy(port: number) {
    const result = await openDirectProxy('127.0.0.1', port);
    closes.unshift(result.close);
    return result.port;
}

function get(port: number, headers: Record<string, string> = {}) {
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path: '/v1/test', headers }, response => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', chunk => {
                body += chunk;
            });
            response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
        });
        req.on('error', reject);
        req.end();
    });
}

describe('direct proxy', () => {
    it('streams the authorized response and rejects a hostile Host', async () => {
        let calls = 0;
        const server = createServer((req, res) => {
            calls++;
            res.writeHead(req.headers.authorization === 'Bearer secret' ? 200 : 401);
            res.write('first');
            res.end('second');
        });
        const local = await proxy(await listen(server));
        expect(await get(local, { authorization: 'Bearer secret' })).toEqual({ status: 200, body: 'firstsecond' });
        expect(await get(local)).toEqual({ status: 401, body: 'firstsecond' });
        expect(await get(local, { host: 'attacker.example' })).toEqual({ status: 403, body: '' });
        expect(calls).toBe(2);
    });

    it('does not relay redirects', async () => {
        const server = createServer((_req, res) => res.writeHead(302, { location: 'http://attacker.example/' }).end());
        const local = await proxy(await listen(server));
        expect(await get(local, { authorization: 'Bearer secret' })).toEqual({ status: 502, body: '' });
    });

    it('rejects a WebSocket redirect without forwarding it to the client', async () => {
        const server = createServer();
        server.on('upgrade', (_req, socket) =>
            socket.end('HTTP/1.1 302 Found\r\nLocation: http://attacker.example/\r\n\r\n')
        );
        const local = await proxy(await listen(server));
        const response = await new Promise<string>((resolve, reject) => {
            const socket = connect(local, '127.0.0.1', () =>
                socket.write(
                    `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${local}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Protocol: clowdy.token.secret\r\n\r\n`
                )
            );
            let data = '';
            socket.on('data', chunk => {
                data += chunk;
            });
            socket.on('end', () => resolve(data));
            socket.on('error', reject);
        });
        expect(response).toContain('502 Bad Gateway');
        expect(response).not.toContain('attacker.example');
    });

    it('carries WebSocket data and its token subprotocol', async () => {
        const server = createServer();
        server.on('upgrade', (req, socket) => {
            const protocol = req.headers['sec-websocket-protocol'];
            socket.write(
                `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Protocol: ${protocol}\r\n\r\n`
            );
            socket.on('data', chunk => socket.write(chunk));
            socket.on('end', () => socket.destroy());
        });
        const local = await proxy(await listen(server));
        const response = await new Promise<string>((resolve, reject) => {
            const socket = connect(local, '127.0.0.1', () =>
                socket.write(
                    `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${local}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Protocol: clowdy.token.secret\r\n\r\n`
                )
            );
            let data = '';
            socket.on('data', chunk => {
                data += chunk;
                if (data.includes('101 Switching Protocols') && !data.includes('payload')) socket.write('payload');
                if (data.includes('payload')) {
                    socket.destroy();
                    resolve(data);
                }
            });
            socket.on('error', reject);
        });
        expect(response).toContain('Sec-WebSocket-Protocol: clowdy.token.secret');
        expect(response).toContain('payload');
    });

    it('retains its local port while the upstream is unavailable and recovers', async () => {
        const server = createServer((_req, res) => res.end('ready'));
        const upstreamPort = await listen(server);
        const local = await proxy(upstreamPort);
        expect(await get(local)).toEqual({ status: 200, body: 'ready' });
        await new Promise<void>(resolve => server.close(() => resolve()));
        expect(await get(local)).toEqual({ status: 502, body: '' });
        await new Promise<void>(resolve => server.listen(upstreamPort, '127.0.0.1', resolve));
        expect(await get(local)).toEqual({ status: 200, body: 'ready' });
    });

    it('delivers an SSE event before the upstream stream closes', async () => {
        const server = createServer((_req, res) => {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: first\n\n');
        });
        const local = await proxy(await listen(server));
        const first = await new Promise<string>((resolve, reject) => {
            const req = request({ host: '127.0.0.1', port: local, path: '/events' }, response => {
                response.once('data', chunk => {
                    resolve(chunk.toString());
                    req.destroy();
                });
            });
            req.on('error', reject);
            req.end();
        });
        expect(first).toBe('data: first\n\n');
    });
    it('closes the downstream when an upstream response is truncated', async () => {
        const server = createServer((_req, res) => {
            res.writeHead(200, { 'content-length': '100' });
            res.write('partial');
            setImmediate(() => res.destroy());
        });
        const local = await proxy(await listen(server));
        const result = await new Promise<string>((resolve, reject) => {
            const req = request({ host: '127.0.0.1', port: local, path: '/' }, response => {
                response.on('data', () => undefined);
                response.on('aborted', () => resolve('aborted'));
                response.on('end', () => resolve('ended'));
            });
            req.on('error', reject);
            req.end();
        });
        expect(result).toBe('aborted');
    });
});
