import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer, get, request } from 'node:http';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { expect, it } from 'vitest';

import { openBrowserProxy } from './browserProxy';
import { openSshBrowserProxy } from './browserSshProxy';

it('preserves a chunked request body on the connection to the origin', async () => {
    const server = createHttpServer((req, res) => req.pipe(res));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP origin');
    const proxy = await openBrowserProxy(async () => connect(address.port, '127.0.0.1'));
    try {
        const auth = proxy.authenticate({
            isProxy: true,
            host: '127.0.0.1',
            port: proxy.port,
            scheme: 'basic',
            realm: 'clowdy-remote',
        })!;
        const encoded = Buffer.from(`${auth.username}:${auth.password}`).toString('base64');
        const req = request({
            host: '127.0.0.1',
            port: proxy.port,
            method: 'GET',
            path: 'http://remote.test/',
            headers: { Host: 'remote.test', 'Proxy-Authorization': `Basic ${encoded}`, 'Transfer-Encoding': 'chunked' },
        });
        const response = once(req, 'response');
        req.end('chunked-request');
        const [res] = await response;
        let body = '';
        for await (const chunk of res) body += chunk.toString();
        expect({ status: res.statusCode, body }).toEqual({ status: 200, body: 'chunked-request' });
    } finally {
        await proxy.close();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

it.skipIf(process.platform === 'win32').each(['browser disconnects', 'route is revoked'])(
    'closes an unfinished SSH SOCKS negotiation when the %s',
    async reason => {
        // Unix-domain sockets have a short path limit on macOS.
        const dir = await mkdtemp('/tmp/clowdy-socks-');
        const path = join(dir, 'socks');
        const ssh = createServer(socket => socket.resume());
        const lifetime = new AbortController();
        ssh.listen(path);
        await once(ssh, 'listening');
        const proxy = await openSshBrowserProxy(path, lifetime.signal);
        const client = connect(proxy.port, '127.0.0.1');
        try {
            const challenge = {
                isProxy: true,
                host: '127.0.0.1',
                port: proxy.port,
                scheme: 'basic',
                realm: 'clowdy-remote',
            };
            const auth = proxy.authenticate(challenge)!;
            const encoded = Buffer.from(`${auth.username}:${auth.password}`).toString('base64');
            const connected = once(ssh, 'connection');
            client.write(
                `CONNECT remote.test:443 HTTP/1.1\r\nHost: remote.test:443\r\nProxy-Authorization: Basic ${encoded}\r\n\r\n`
            );
            const [connection] = await connected;
            const closed = once(connection, 'close');
            if (reason === 'browser disconnects') client.end();
            else lifetime.abort();
            await closed;
            const [response] = await once(get(`http://127.0.0.1:${proxy.port}/`), 'response');
            response.resume();
            expect(response.statusCode).toBe(reason === 'route is revoked' ? 503 : 407);
        } finally {
            client.destroy();
            await proxy.close();
            await new Promise<void>(resolve => ssh.close(() => resolve()));
            await rm(dir, { recursive: true, force: true });
        }
    }
);
