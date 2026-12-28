import { once } from 'node:events';
import { Agent, createServer, type IncomingMessage, request, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import { Duplex as Stream } from 'node:stream';
import { text } from 'node:stream/consumers';
import { setTimeout as wait } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';

import { openBrowserProxy } from './browserProxy';

import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

/** A site behind the proxy, and a browser that keeps its own connections to the proxy. */
async function fixture(
    serve: (req: IncomingMessage, res: ServerResponse) => void,
    reach: (socket: Socket, signal: AbortSignal) => Duplex | Promise<Duplex> = socket => socket
) {
    const site = createServer(serve);
    site.listen(0, '127.0.0.1');
    await once(site, 'listening');
    cleanup.push(() => new Promise(resolve => site.close(resolve)));
    const upstreams: Socket[] = [];
    const proxy = await openBrowserProxy(async (_host, _port, signal) => {
        const socket = connect((site.address() as AddressInfo).port, '127.0.0.1');
        upstreams.push(socket);
        return reach(socket, signal);
    });
    const browser = new Agent({ keepAlive: true });
    cleanup.push(async () => {
        browser.destroy();
        await proxy.close();
    });
    const { username, password } = proxy.authenticate({
        isProxy: true,
        host: '127.0.0.1',
        port: proxy.port,
        scheme: 'basic',
        realm: 'clowdy-remote',
    })!;
    const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
    const send = async (
        path: string,
        { method = 'GET', body = '', host = 'site.test', login = '', agent = browser } = {}
    ) => {
        const outgoing = request({
            host: '127.0.0.1',
            port: proxy.port,
            method,
            path: `http://${host}${path}`,
            headers: {
                host,
                'proxy-authorization': authorization,
                'content-length': body.length,
                ...(login && { authorization: login }),
            },
            agent,
        });
        outgoing.end(body);
        const [response] = (await once(outgoing, 'response')) as [IncomingMessage];
        return { status: response.statusCode, body: await text(response) };
    };
    return { proxy, upstreams, send, authorization, browser };
}

it('asks one site for many files over one connection, and each site over its own', async () => {
    const { send, upstreams } = await fixture((req, res) => res.end(`${req.headers.host}${req.url}`));
    for (let i = 0; i < 15; i++) expect(await send(`/${i}`)).toEqual({ status: 200, body: `site.test/${i}` });
    expect(upstreams).toHaveLength(1);
    expect(upstreams[0]!.listenerCount('error')).toBeLessThan(5);
    expect((await send('/', { host: 'other.test' })).body).toBe('other.test/');
    expect(upstreams).toHaveLength(2);
});

it('repeats a request that met a connection the site was closing', async () => {
    const seen: string[] = [];
    const { send, upstreams } = await fixture((req, res) => {
        seen.push(req.url!);
        // The site leaves without an answer, as it does when its keep-alive timer beats the request.
        if (req.url === '/again' && seen.filter(url => url === '/again').length === 1) return req.socket.destroy();
        res.end('ok');
    });
    await send('/first');
    expect(await send('/again')).toEqual({ status: 200, body: 'ok' });
    expect(seen).toEqual(['/first', '/again', '/again']);
    expect(upstreams).toHaveLength(2);
});

it('never repeats a request that may change something, nor one a new connection failed', async () => {
    const seen: string[] = [];
    const { send } = await fixture((req, res) => {
        seen.push(`${req.method} ${req.url}`);
        if (req.url === '/fails') req.socket.destroy();
        else res.end('ok');
    });
    expect((await send('/fails')).status).toBe(502);
    await send('/first');
    expect((await send('/fails', { method: 'POST', body: 'order' })).status).toBe(502);
    expect(seen).toEqual(['GET /fails', 'GET /first', 'POST /fails']);
});

it('keeps a login that belongs to a connection with the client that signed in', async () => {
    const asked = new WeakSet<Socket>();
    const signedIn = new WeakSet<Socket>();
    const { send, upstreams, browser } = await fixture((req, res) => {
        const { authorization } = req.headers;
        if (authorization === 'NTLM ask') asked.add(req.socket);
        if (authorization === 'NTLM answer' && asked.has(req.socket)) signedIn.add(req.socket);
        res.writeHead(signedIn.has(req.socket) ? 200 : 401).end();
    });
    const other = new Agent({ keepAlive: true });
    try {
        expect((await send('/')).status).toBe(401);
        expect((await send('/', { login: 'NTLM ask' })).status).toBe(401);
        expect((await send('/', { login: 'NTLM answer' })).status).toBe(200);
        expect((await send('/next')).status).toBe(200);
        expect((await send('/form', { method: 'POST', body: 'a' })).status).toBe(200);
        expect((await send('/', { agent: other })).status).toBe(401);
        expect(upstreams[1]!.destroyed).toBe(false);
        // The login ends with the client.
        browser.destroy();
        await vi.waitFor(() => expect(upstreams[1]!.destroyed).toBe(true));
    } finally {
        other.destroy();
    }
});

it('drops a kept connection when the site speaks out of turn or goes away', async () => {
    let connection!: Socket;
    const { send, upstreams } = await fixture((req, res) => {
        connection = req.socket;
        res.end('ok');
    });
    await send('/');
    connection.write('HTTP/1.1 408 Request Timeout\r\nContent-Length: 0\r\n\r\n');
    await vi.waitFor(() => expect(upstreams[0]!.destroyed).toBe(true));
    expect((await send('/')).status).toBe(200);
    connection.end();
    await vi.waitFor(() => expect(upstreams[1]!.destroyed).toBe(true));
    expect((await send('/')).status).toBe(200);
    expect(upstreams).toHaveLength(3);
});

it('gives the place of a kept connection to a new site when all are taken', async () => {
    const { send, upstreams } = await fixture((_req, res) => res.end('ok'));
    for (let i = 0; i < 70; i++) expect((await send('/', { host: `site-${i}.test` })).status).toBe(200);
    await wait(10);
    expect(upstreams.filter(socket => !socket.destroyed)).toHaveLength(64);
    expect(upstreams[0]!.destroyed).toBe(true);
});

it('stops the answer of the site when the browser leaves, and all of them when the route ends', async () => {
    const { proxy, upstreams, authorization } = await fixture((_req, res) => void res.write('start'));
    const open = async () => {
        const outgoing = request({
            host: '127.0.0.1',
            port: proxy.port,
            path: 'http://site.test/',
            headers: { host: 'site.test', 'proxy-authorization': authorization },
        });
        outgoing.on('error', () => {});
        outgoing.end();
        const [response] = (await once(outgoing, 'response')) as [IncomingMessage];
        response.on('error', () => {});
        return outgoing;
    };
    (await open()).destroy();
    await vi.waitFor(() => expect(upstreams[0]!.destroyed).toBe(true));
    await open();
    proxy.disable();
    expect(upstreams[1]!.destroyed).toBe(true);
});

it('gives up on a site that does not answer when the browser leaves', async () => {
    const waiting: AbortSignal[] = [];
    const { proxy, authorization } = await fixture(
        () => {},
        (socket, signal) => {
            waiting.push(signal);
            return new Promise((_resolve, reject) =>
                signal.addEventListener('abort', () => {
                    // The site waits for this connection when it closes, and only its opener can end it.
                    socket.destroy();
                    reject(new Error('left'));
                })
            );
        }
    );
    const outgoing = request({
        host: '127.0.0.1',
        port: proxy.port,
        path: 'http://site.test/',
        headers: { host: 'site.test', 'proxy-authorization': authorization },
    });
    outgoing.on('error', () => {});
    outgoing.end();
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    outgoing.destroy();
    await vi.waitFor(() => expect(waiting[0]!.aborted).toBe(true));
});

it('closes a stream that is not kept, although the site never closes its side', async () => {
    const streams: Duplex[] = [];
    const { send } = await fixture(
        (_req, res) => res.end('ok'),
        socket => {
            // Like a flow of the Cloud tunnel, it is no socket, so nobody closes it but its user.
            const stream: Duplex = new Stream({
                read() {},
                write: (chunk, encoding, done) => socket.write(chunk, encoding, done),
                final: done => done(),
                destroy: (error, done) => {
                    socket.destroy();
                    done(error);
                },
            });
            socket.on('data', chunk => stream.push(chunk));
            streams.push(stream);
            return stream;
        }
    );
    expect(await send('/', { method: 'POST', body: 'x' })).toEqual({ status: 200, body: 'ok' });
    await vi.waitFor(() => expect(streams[0]!.destroyed).toBe(true));
    await send('/');
    await send('/');
    expect(streams).toHaveLength(2);
});

it.each(['refused WebSocket', 'connect'])('answers a %s and closes both sides together', async kind => {
    const { proxy, upstreams, authorization } = await fixture((_req, res) => res.end());
    const socket = connect(proxy.port, '127.0.0.1');
    socket.write(
        kind === 'connect'
            ? `CONNECT site.test:80 HTTP/1.1\r\nHost: site.test:80\r\nProxy-Authorization: ${authorization}\r\n\r\n`
            : `GET ws://site.test/live HTTP/1.1\r\nHost: site.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\nProxy-Authorization: ${authorization}\r\n\r\n`
    );
    if (kind === 'connect') {
        expect(String((await once(socket, 'data'))[0])).toMatch(/^HTTP\/1.1 200 /);
        socket.write('GET / HTTP/1.1\r\nHost: site.test\r\n\r\n');
        expect(String((await once(socket, 'data'))[0])).toMatch(/^HTTP\/1.1 200 /);
        socket.destroy();
    } else {
        // This site knows no WebSockets, and Node answers such an upgrade as an ordinary request.
        expect(String((await once(socket, 'data'))[0])).toMatch(/^HTTP\/1.1 502 /);
    }
    await vi.waitFor(() => expect(upstreams[0]!.destroyed).toBe(true));
});

it('carries a WebSocket both ways', async () => {
    const { WebSocket, WebSocketServer } = await import('ws');
    const site = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(site, 'listening');
    site.on('connection', ws => ws.on('message', message => ws.send(`echo ${message}`)));
    const proxy = await openBrowserProxy(async () => connect((site.address() as AddressInfo).port, '127.0.0.1'));
    cleanup.push(async () => {
        await proxy.close();
        site.close();
    });
    const { username, password } = proxy.authenticate({
        isProxy: true,
        host: '127.0.0.1',
        port: proxy.port,
        scheme: 'basic',
        realm: 'clowdy-remote',
    })!;
    const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}`, {
        finishRequest: outgoing => {
            outgoing.path = 'ws://site.test/live';
            outgoing.setHeader('host', 'site.test');
            const login = Buffer.from(`${username}:${password}`).toString('base64');
            outgoing.setHeader('proxy-authorization', `Basic ${login}`);
            outgoing.end();
        },
    });
    await once(ws, 'open');
    for (const word of ['one', 'two']) {
        ws.send(word);
        expect(String((await once(ws, 'message'))[0])).toBe(`echo ${word}`);
    }
    const [peer] = site.clients;
    ws.terminate();
    await once(peer!, 'close');
});
