import { once } from 'node:events';
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage } from 'node:http';
import { connect, createServer as createNetServer, type Socket } from 'node:net';
import { BACKEND_PROTOCOL_VERSION, BROWSER_TUNNEL_SUBPROTOCOL } from '@clowdy/protocol';
import { BrowserTunnelMux } from '@clowdy/protocol/browserTunnelMux';
import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';

import { openCloudBrowserProxy } from './browserCloudProxy';

import type { Duplex } from 'node:stream';

const handleProtocols = (offered: Set<string>) => offered.has(BROWSER_TUNNEL_SUBPROTOCOL) && BROWSER_TUNNEL_SUBPROTOCOL;

async function listening(server: ReturnType<typeof createHttpServer> | ReturnType<typeof createNetServer>) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return (server.address() as { port: number }).port;
}

/** A relay with a worker behind it that connects to local sites. The real ones are tested in `apps/daemon`. */
async function startRelay(accept?: (flow: Duplex, port: number) => void) {
    const requests: IncomingMessage[] = [];
    const server = createHttpServer((_req, res) => res.writeHead(404).end());
    const wss = new WebSocketServer({ noServer: true, handleProtocols });
    server.on('upgrade', (req, socket, head) => {
        requests.push(req);
        if (req.headers.authorization !== 'Bearer tok_desktop')
            return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        wss.handleUpgrade(req, socket, head, ws => {
            const mux = new BrowserTunnelMux(
                { send: frame => ws.readyState === ws.OPEN && ws.send(frame), ready: () => true },
                {
                    violation: () => ws.close(1002),
                    accept: (flow, host, port) => {
                        if (accept) return accept(flow, port);
                        const site = connect({ host, port, allowHalfOpen: true });
                        site.on('error', () => flow.destroy());
                        flow.on('close', () => site.destroy());
                        flow.pipe(site).pipe(flow);
                    },
                }
            );
            ws.on('message', raw => mux.receive(raw as Buffer));
            ws.on('close', () => mux.close());
        });
    });
    const port = await listening(server);
    return {
        url: `http://127.0.0.1:${port}`,
        requests,
        drop: () => wss.clients.forEach(ws => ws.close(1001)),
        close: async () => {
            for (const ws of wss.clients) ws.terminate();
            await new Promise<void>(resolve => server.close(() => resolve()));
        },
    };
}

function proxyGet(
    proxyPort: number,
    targetUrl: string,
    authHeader?: string
): Promise<{ status: number; body: Buffer }> {
    return new Promise((resolve, reject) => {
        const parsed = new URL(targetUrl);
        const req = httpRequest(
            {
                host: '127.0.0.1',
                port: proxyPort,
                agent: false,
                method: 'GET',
                path: targetUrl,
                headers: {
                    Host: parsed.host,
                    ...(authHeader ? { 'Proxy-Authorization': authHeader } : {}),
                },
            },
            res => {
                const chunks: Buffer[] = [];
                res.on('data', (c: Buffer) => chunks.push(c));
                res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
                res.on('error', reject);
            }
        );
        req.on('error', reject);
        req.end();
    });
}

function authorization(proxy: Awaited<ReturnType<typeof openCloudBrowserProxy>>): string {
    const { username, password } = proxy.authenticate({
        isProxy: true,
        host: '127.0.0.1',
        port: proxy.port,
        scheme: 'basic',
        realm: 'clowdy-remote',
    })!;
    return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

describe('Desktop Cloud browser proxy connector', () => {
    it('rejects insecure non-loopback HTTP URLs, embedded credentials, and bad tokens before dialing', async () => {
        const lifetime = new AbortController();
        await expect(
            openCloudBrowserProxy(
                { url: 'http://cloud.example.com', token: 'tok', machineId: 'mch_1' },
                lifetime.signal
            )
        ).rejects.toThrow(/https/i);
        await expect(
            openCloudBrowserProxy(
                { url: 'https://user:pass@cloud.example.com', token: 'tok', machineId: 'mch_1' },
                lifetime.signal
            )
        ).rejects.toThrow(/credentials/i);
        await expect(
            openCloudBrowserProxy(
                { url: 'https://cloud.example.com?token=leak', token: 'tok', machineId: 'mch_1' },
                lifetime.signal
            )
        ).rejects.toThrow(/query/i);
        await expect(
            openCloudBrowserProxy(
                { url: 'https://cloud.example.com', token: 'tok', machineId: '../bad' },
                lifetime.signal
            )
        ).rejects.toThrow(/machine/i);
    });

    it('carries requests over one authenticated socket that names no destination, and holds the port after a loss', async () => {
        const origin = createHttpServer((req, res) =>
            res.end(`${req.url} ${req.headers['proxy-authorization'] === undefined}`)
        );
        const originPort = await listening(origin);
        const relay = await startRelay();
        const proxy = await openCloudBrowserProxy(
            { url: relay.url, token: 'tok_desktop', machineId: 'mch_1' },
            new AbortController().signal
        );
        try {
            const site = `http://127.0.0.1:${originPort}`;
            expect((await proxyGet(proxy.port, `${site}/a`)).status).toBe(407);
            const auth = authorization(proxy);
            const paths = Array.from({ length: 20 }, (_, i) => `/item-${i}`);
            const replies = await Promise.all(paths.map(path => proxyGet(proxy.port, `${site}${path}`, auth)));
            expect(replies.map(({ status, body }) => `${status} ${body}`)).toEqual(
                paths.map(path => `200 ${path} true`)
            );

            expect(relay.requests.map(({ url }) => url)).toEqual(['/v1/machines/mch_1/daemon/v1/browser/tunnel']);
            expect(relay.requests[0]!.headers['x-clowdy-backend-protocol']).toBe(String(BACKEND_PROTOCOL_VERSION));

            // Nothing listens on port 1.
            expect((await proxyGet(proxy.port, 'http://127.0.0.1:1/', auth)).status).toBe(502);
            expect(proxy.signal.aborted).toBe(false);

            const aborted = once(proxy.signal, 'abort');
            relay.drop();
            await aborted;
            expect((await proxyGet(proxy.port, `${site}/after-drop`, auth)).status).toBe(503);
        } finally {
            await proxy.close();
            await relay.close();
            await new Promise<void>(resolve => origin.close(() => resolve()));
        }
    });

    it('reports a refused socket with its status', async () => {
        const relay = await startRelay();
        await expect(
            openCloudBrowserProxy({ url: relay.url, token: 'wrong', machineId: 'mch_1' }, new AbortController().signal)
        ).rejects.toMatchObject({ name: 'CloudBrowserTunnelError', statusCode: 401 });
        await relay.close();
    });

    it('answers a request and a CONNECT whose flow the worker refuses at once', async () => {
        const relay = await startRelay(flow => flow.destroy());
        const proxy = await openCloudBrowserProxy(
            { url: relay.url, token: 'tok_desktop', machineId: 'mch_1' },
            new AbortController().signal
        );
        try {
            const auth = authorization(proxy);
            expect((await proxyGet(proxy.port, 'http://127.0.0.1:8080/', auth)).status).toBe(502);
            const socket = connect(proxy.port, '127.0.0.1');
            socket.write(
                `CONNECT site.test:443 HTTP/1.1\r\nHost: site.test:443\r\nProxy-Authorization: ${auth}\r\n\r\n`
            );
            socket.resume();
            await once(socket, 'close');
        } finally {
            await proxy.close();
            await relay.close();
        }
    });

    it('bounds a stalled WebSocket handshake and terminates a silent dead socket via heartbeat', async () => {
        // 1. Stalled handshake server accepts TCP and never responds.
        const heldSockets = new Set<Socket>();
        const silentServer = createNetServer(s => {
            heldSockets.add(s);
            s.once('close', () => heldSockets.delete(s));
            s.resume();
        });
        silentServer.listen(0, '127.0.0.1');
        await once(silentServer, 'listening');
        const silentPort = (silentServer.address() as { port: number }).port;
        try {
            await expect(
                openCloudBrowserProxy(
                    {
                        url: `http://127.0.0.1:${silentPort}`,
                        token: 'tok_desktop',
                        machineId: 'mch_1',
                        handshakeTimeoutMs: 120,
                    },
                    new AbortController().signal
                )
            ).rejects.toThrow(/timed out/i);
        } finally {
            for (const s of heldSockets) s.destroy();
            await new Promise<void>(resolve => silentServer.close(() => resolve()));
        }

        // 2. Dead-socket heartbeat: complete WS upgrade, then drop all incoming pings (no pongs sent).
        const deadSockets = new Set<Socket>();
        const deadServer = createHttpServer((_req, res) => res.writeHead(404).end());
        const deadWss = new WebSocketServer({
            noServer: true,
            autoPong: false,
            handleProtocols,
        });
        deadServer.on('upgrade', (req, socket, head) => {
            deadSockets.add(socket as Socket);
            socket.once('close', () => deadSockets.delete(socket as Socket));
            deadWss.handleUpgrade(req, socket, head, ws => deadWss.emit('connection', ws, req));
        });
        deadServer.listen(0, '127.0.0.1');
        await once(deadServer, 'listening');
        const deadPort = (deadServer.address() as { port: number }).port;

        const lifetime = new AbortController();
        const proxy = await openCloudBrowserProxy(
            {
                url: `http://127.0.0.1:${deadPort}`,
                token: 'tok_desktop',
                machineId: 'mch_1',
                heartbeatIntervalMs: 40,
                heartbeatTimeoutMs: 80,
            },
            lifetime.signal
        );
        try {
            await new Promise<void>((resolve, reject) => {
                if (proxy.signal.aborted) return resolve();
                const timer = setTimeout(() => reject(new Error('Heartbeat did not terminate dead socket')), 2000);
                proxy.signal.addEventListener(
                    'abort',
                    () => {
                        clearTimeout(timer);
                        resolve();
                    },
                    { once: true }
                );
            });
            expect((await proxyGet(proxy.port, 'http://127.0.0.1:8080/')).status).toBe(503);
        } finally {
            await proxy.close();
            for (const s of deadSockets) s.destroy();
            deadWss.close();
            await new Promise<void>(resolve => deadServer.close(() => resolve()));
        }
    });
});
