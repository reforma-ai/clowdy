import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer as createNetServer, connect as netConnect, type Socket } from 'node:net';
import {
    BACKEND_PROTOCOL_VERSION,
    BROWSER_TUNNEL_FLOW_WINDOW,
    BROWSER_TUNNEL_MAX_DATA_BYTES,
    BROWSER_TUNNEL_REST,
    BROWSER_TUNNEL_SUBPROTOCOL,
    BrowserTunnelErrorCode,
    decodeBrowserTunnelFrame,
    encodeBrowserTunnelFrame,
} from '@clowdy/protocol';
import { describe, expect, it } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';

import { CloudBrowserTunnelClient, CloudBrowserTunnelError, openCloudBrowserProxy } from './browserCloudProxy';

interface MockRelay {
    url: string;
    upgradeUrls: string[];
    upgradeHeaders: Array<Record<string, string | string[] | undefined>>;
    activeSockets: Set<WebSocket>;
    closeAllSockets(): void;
    close(): Promise<void>;
}

/**
 * Minimal loopback relay stub speaking the exact versioned `clowdy.browser-tunnel.v1` wire protocol
 * and dialing local test TCP targets, used to unit-test Desktop's `openCloudBrowserProxy` and
 * `CloudBrowserTunnelClient` (full relay+worker integration lives in `apps/daemon/test/backend-browser-tunnel.test.ts`).
 */
async function startMockBrowserTunnelRelay(
    options: {
        expectedToken: string;
        expectedMachineId: string;
        denyPorts?: ReadonlySet<number>;
        flowWindow?: number;
    } = { expectedToken: 'tok_desktop', expectedMachineId: 'mch_1' }
): Promise<MockRelay> {
    const flowWindow = options.flowWindow ?? BROWSER_TUNNEL_FLOW_WINDOW;
    const upgradeUrls: string[] = [];
    const upgradeHeaders: Array<Record<string, string | string[] | undefined>> = [];
    const activeSockets = new Set<WebSocket>();

    const server = createHttpServer((_req, res) => {
        res.writeHead(404).end();
    });
    const wss = new WebSocketServer({
        noServer: true,
        handleProtocols: protocols => (protocols.has(BROWSER_TUNNEL_SUBPROTOCOL) ? BROWSER_TUNNEL_SUBPROTOCOL : false),
    });

    server.on('upgrade', (req, socket, head) => {
        upgradeUrls.push(req.url ?? '');
        upgradeHeaders.push({ ...req.headers });
        const expectedPath = `/v1/machines/${options.expectedMachineId}/daemon/v1/${BROWSER_TUNNEL_REST}`;
        if (req.url !== expectedPath) {
            socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
            return;
        }
        if (req.headers.authorization !== `Bearer ${options.expectedToken}`) {
            socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
            return;
        }
        if (req.headers['x-clowdy-backend-protocol'] !== String(BACKEND_PROTOCOL_VERSION)) {
            socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n');
            return;
        }
        wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
    });

    wss.on('connection', ws => {
        activeSockets.add(ws);
        const flows = new Map<
            number,
            { socket: Socket; sendCredit: number; queue: Uint8Array[]; remoteEnded: boolean; sentEof: boolean }
        >();

        const send = (frame: Parameters<typeof encodeBrowserTunnelFrame>[0]) => {
            if (ws.readyState === ws.OPEN) ws.send(encodeBrowserTunnelFrame(frame), { binary: true });
        };

        const flushFlow = (id: number) => {
            const f = flows.get(id);
            if (!f) return;
            while (f.queue.length > 0 && f.sendCredit > 0) {
                const head = f.queue[0]!;
                const n = Math.min(head.byteLength, BROWSER_TUNNEL_MAX_DATA_BYTES, f.sendCredit);
                const slice = n === head.byteLength ? f.queue.shift()! : head.subarray(0, n);
                if (n < head.byteLength) f.queue[0] = head.subarray(n);
                f.sendCredit -= slice.byteLength;
                send({ type: 'data', flowId: id, data: slice });
            }
            if (f.queue.length === 0 && f.sendCredit > 0 && !f.socket.destroyed) f.socket.resume();
            if (f.queue.length === 0 && f.remoteEnded && !f.sentEof) {
                f.sentEof = true;
                send({ type: 'eof', flowId: id });
            }
        };

        ws.on('message', (raw, isBinary) => {
            if (!isBinary) return ws.close(1003);
            const bytes = Buffer.isBuffer(raw)
                ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
                : new Uint8Array(raw as ArrayBuffer);
            const frame = decodeBrowserTunnelFrame(bytes);
            if (!frame) return ws.close(1002);

            if (frame.type === 'open') {
                if (options.denyPorts?.has(frame.port)) {
                    send({
                        type: 'open-err',
                        flowId: frame.flowId,
                        code: BrowserTunnelErrorCode.Denied,
                        message: 'Denied by policy',
                    });
                    return;
                }
                const sock = netConnect({ host: frame.host, port: frame.port });
                sock.once('error', () => {
                    if (!flows.has(frame.flowId)) {
                        send({
                            type: 'open-err',
                            flowId: frame.flowId,
                            code: BrowserTunnelErrorCode.Unreachable,
                            message: 'Connect failed',
                        });
                    } else {
                        flows.delete(frame.flowId);
                        send({ type: 'rst', flowId: frame.flowId, code: BrowserTunnelErrorCode.PeerReset });
                    }
                });
                sock.once('connect', () => {
                    const entry = {
                        socket: sock,
                        sendCredit: flowWindow,
                        queue: [] as Uint8Array[],
                        remoteEnded: false,
                        sentEof: false,
                    };
                    flows.set(frame.flowId, entry);
                    send({ type: 'open-ok', flowId: frame.flowId, window: flowWindow });
                    sock.on('data', (chunk: Buffer) => {
                        entry.queue.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
                        if (entry.sendCredit === 0) sock.pause();
                        flushFlow(frame.flowId);
                    });
                    sock.once('end', () => {
                        entry.remoteEnded = true;
                        flushFlow(frame.flowId);
                    });
                });
            } else if (frame.type === 'data') {
                const f = flows.get(frame.flowId);
                if (!f) return;
                f.socket.write(frame.data);
                send({ type: 'credit', flowId: frame.flowId, bytes: frame.data.byteLength });
            } else if (frame.type === 'credit') {
                const f = flows.get(frame.flowId);
                if (!f) return;
                f.sendCredit += frame.bytes;
                flushFlow(frame.flowId);
            } else if (frame.type === 'eof') {
                flows.get(frame.flowId)?.socket.end();
            } else if (frame.type === 'rst') {
                const f = flows.get(frame.flowId);
                flows.delete(frame.flowId);
                f?.socket.destroy();
            }
        });

        ws.on('close', () => {
            activeSockets.delete(ws);
            for (const f of flows.values()) f.socket.destroy();
            flows.clear();
        });
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;

    return {
        url: `http://127.0.0.1:${port}`,
        upgradeUrls,
        upgradeHeaders,
        activeSockets,
        closeAllSockets() {
            for (const ws of [...activeSockets]) ws.close(1001, 'Revoked');
        },
        close: async () => {
            for (const ws of [...activeSockets]) ws.terminate();
            wss.close();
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

    it('carries 20 concurrent HTTP requests over one authenticated WS with no URL destination leakage, strips proxy auth, and retains 503 port on route loss', async () => {
        const origin = createHttpServer((req, res) => {
            if (req.url === '/proxy-header') {
                res.writeHead(200, { 'content-type': 'text/plain' });
                res.end(String(req.headers['proxy-authorization'] !== undefined));
                return;
            }
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end(`ok:${req.url}`);
        });
        origin.listen(0, '127.0.0.1');
        await once(origin, 'listening');
        const originPort = (origin.address() as { port: number }).port;

        const relay = await startMockBrowserTunnelRelay({
            expectedToken: 'tok_desktop',
            expectedMachineId: 'mch_1',
            denyPorts: new Set([43111]),
        });
        const lifetime = new AbortController();
        const proxy = await openCloudBrowserProxy(
            { url: relay.url, token: 'tok_desktop', machineId: 'mch_1' },
            lifetime.signal
        );
        try {
            // Confirm upgrade URL contains NO token and NO target host/port.
            expect(relay.upgradeUrls).toEqual(['/v1/machines/mch_1/daemon/v1/browser/tunnel']);
            expect(relay.upgradeHeaders[0]?.authorization).toBe('Bearer tok_desktop');
            expect(relay.upgradeHeaders[0]?.['x-clowdy-backend-protocol']).toBe(String(BACKEND_PROTOCOL_VERSION));

            // Unauthenticated caller gets 407.
            expect((await proxyGet(proxy.port, `http://127.0.0.1:${originPort}/a`)).status).toBe(407);

            const creds = proxy.authenticate({
                isProxy: true,
                host: '127.0.0.1',
                port: proxy.port,
                scheme: 'basic',
                realm: 'clowdy-remote',
            })!;
            const auth = `Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString('base64')}`;

            // Proxy-Authorization is stripped before origin.
            const headerRes = await proxyGet(proxy.port, `http://127.0.0.1:${originPort}/proxy-header`, auth);
            expect(headerRes.status).toBe(200);
            expect(headerRes.body.toString('utf8')).toBe('false');

            // 20 concurrent HTTP requests share the single relay WebSocket.
            const results = await Promise.all(
                Array.from({ length: 20 }, (_, i) =>
                    proxyGet(proxy.port, `http://127.0.0.1:${originPort}/item-${i}`, auth)
                )
            );
            for (let i = 0; i < 20; i++) {
                expect(results[i]!.status).toBe(200);
                expect(results[i]!.body.toString('utf8')).toBe(`ok:/item-${i}`);
            }
            expect(relay.upgradeUrls).toHaveLength(1);

            // Denied target returns 502 from proxy without closing the WebSocket.
            expect((await proxyGet(proxy.port, 'http://127.0.0.1:43111/', auth)).status).toBe(502);
            expect(proxy.signal.aborted).toBe(false);

            // Relay dropping the WebSocket immediately aborts proxy.signal and holds the loopback port returning 503.
            const aborted = new Promise<void>(resolve =>
                proxy.signal.addEventListener('abort', () => resolve(), { once: true })
            );
            relay.closeAllSockets();
            await aborted;
            expect((await proxyGet(proxy.port, `http://127.0.0.1:${originPort}/after-drop`, auth)).status).toBe(503);
        } finally {
            await proxy.close();
            await relay.close();
            await new Promise<void>(resolve => origin.close(() => resolve()));
        }
    });

    it('handles multi-window upload and download backpressure, half-close, and isolated flow cancellation', async () => {
        const echoServer = createNetServer(socket => {
            const chunks: Buffer[] = [];
            socket.on('data', (c: Buffer) => chunks.push(c));
            socket.on('end', () => {
                const body = Buffer.concat(chunks);
                socket.end(body);
            });
        });
        echoServer.listen(0, '127.0.0.1');
        await once(echoServer, 'listening');
        const echoPort = (echoServer.address() as { port: number }).port;

        // Transfer 384 KiB (> 256 KiB BROWSER_TUNNEL_FLOW_WINDOW) across real credit round-trips using the protocol window.
        const relay = await startMockBrowserTunnelRelay({
            expectedToken: 'tok_desktop',
            expectedMachineId: 'mch_1',
        });
        const lifetime = new AbortController();
        const client = await CloudBrowserTunnelClient.connect(
            { url: relay.url, token: 'tok_desktop', machineId: 'mch_1' },
            lifetime.signal
        );
        try {
            const payload = Buffer.alloc(384 * 1024);
            for (let i = 0; i < payload.length; i++) payload[i] = (i * 13 + 5) & 0xff;
            const expectedSha = createHash('sha256').update(payload).digest('hex');

            const streamA = await client.connectStream('127.0.0.1', echoPort, lifetime.signal);
            const streamB = await client.connectStream('127.0.0.1', echoPort, lifetime.signal);

            // Cancel streamB immediately; streamA must complete its full 384 KiB half-closed echo cleanly.
            streamB.destroy();

            const received: Buffer[] = [];
            const readDone = new Promise<void>((resolve, reject) => {
                streamA.on('data', (chunk: Buffer) => received.push(chunk));
                streamA.on('end', () => resolve());
                streamA.on('error', reject);
            });
            streamA.end(payload);
            await readDone;

            const combined = Buffer.concat(received);
            expect(combined.byteLength).toBe(payload.byteLength);
            expect(createHash('sha256').update(combined).digest('hex')).toBe(expectedSha);
            expect(client.sessionUploadInFlight).toBe(0);

            // Rejected token surfaces typed CloudBrowserTunnelError with HTTP status 401.
            await expect(
                CloudBrowserTunnelClient.connect(
                    { url: relay.url, token: 'wrong', machineId: 'mch_1' },
                    lifetime.signal
                )
            ).rejects.toSatisfy((err: unknown) => err instanceof CloudBrowserTunnelError && err.statusCode === 401);
        } finally {
            client.close();
            await relay.close();
            await new Promise<void>(resolve => echoServer.close(() => resolve()));
        }
    });

    it('fails connect cleanly without uncaught error when RST arrives immediately after OPEN_OK', async () => {
        const server = createHttpServer((_req, res) => res.writeHead(404).end());
        const wss = new WebSocketServer({
            noServer: true,
            handleProtocols: protocols =>
                protocols.has(BROWSER_TUNNEL_SUBPROTOCOL) ? BROWSER_TUNNEL_SUBPROTOCOL : false,
        });
        server.on('upgrade', (req, socket, head) => {
            wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
        });
        wss.on('connection', ws => {
            ws.on('message', (raw, isBinary) => {
                if (!isBinary) return;
                const frame = decodeBrowserTunnelFrame(
                    Buffer.isBuffer(raw)
                        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
                        : new Uint8Array(raw as ArrayBuffer)
                );
                if (frame?.type === 'open') {
                    // Send OPEN_OK and RST back-to-back in the exact same turn before caller attaches error listeners.
                    ws.send(
                        encodeBrowserTunnelFrame({
                            type: 'open-ok',
                            flowId: frame.flowId,
                            window: BROWSER_TUNNEL_FLOW_WINDOW,
                        }),
                        { binary: true }
                    );
                    ws.send(
                        encodeBrowserTunnelFrame({
                            type: 'rst',
                            flowId: frame.flowId,
                            code: BrowserTunnelErrorCode.PeerReset,
                        }),
                        { binary: true }
                    );
                }
            });
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const port = (server.address() as { port: number }).port;

        const uncaught: unknown[] = [];
        const onUncaught = (err: unknown) => uncaught.push(err);
        process.on('uncaughtException', onUncaught);

        const lifetime = new AbortController();
        const proxy = await openCloudBrowserProxy(
            { url: `http://127.0.0.1:${port}`, token: 'tok_desktop', machineId: 'mch_1' },
            lifetime.signal
        );
        try {
            const creds = proxy.authenticate({
                isProxy: true,
                host: '127.0.0.1',
                port: proxy.port,
                scheme: 'basic',
                realm: 'clowdy-remote',
            })!;
            const auth = `Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString('base64')}`;
            const res = await proxyGet(proxy.port, 'http://127.0.0.1:8080/', auth);
            expect(res.status).toBe(502);
            await new Promise(resolve => setTimeout(resolve, 30));
            expect(uncaught).toEqual([]);
        } finally {
            process.off('uncaughtException', onUncaught);
            await proxy.close();
            wss.close();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    it('keeps stream error guard through listener handoffs while still delivering errors to caller listeners', async () => {
        let serverWs: import('ws').WebSocket | undefined;
        const server = createHttpServer((_req, res) => res.writeHead(404).end());
        const wss = new WebSocketServer({
            noServer: true,
            handleProtocols: protocols =>
                protocols.has(BROWSER_TUNNEL_SUBPROTOCOL) ? BROWSER_TUNNEL_SUBPROTOCOL : false,
        });
        server.on('upgrade', (req, socket, head) => {
            wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
        });
        wss.on('connection', ws => {
            serverWs = ws;
            ws.on('message', (raw, isBinary) => {
                if (!isBinary) return;
                const frame = decodeBrowserTunnelFrame(
                    Buffer.isBuffer(raw)
                        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
                        : new Uint8Array(raw as ArrayBuffer)
                );
                if (frame?.type === 'open') {
                    ws.send(
                        encodeBrowserTunnelFrame({
                            type: 'open-ok',
                            flowId: frame.flowId,
                            window: BROWSER_TUNNEL_FLOW_WINDOW,
                        }),
                        { binary: true }
                    );
                }
            });
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const port = (server.address() as { port: number }).port;

        const uncaught: unknown[] = [];
        const onUncaught = (err: unknown) => uncaught.push(err);
        process.on('uncaughtException', onUncaught);

        const lifetime = new AbortController();
        const client = await CloudBrowserTunnelClient.connect(
            { url: `http://127.0.0.1:${port}`, token: 'tok_desktop', machineId: 'mch_1' },
            lifetime.signal
        );
        try {
            // Stream 1: caller attaches a listener and later removes it (e.g. handoff); late RST must not throw uncaught.
            const stream1 = await client.connectStream('127.0.0.1', 8080, lifetime.signal);
            const tempListener = () => {};
            stream1.on('error', tempListener);
            stream1.off('error', tempListener);

            // Stream 2: caller keeps its error listener attached and must still receive the error normally.
            const stream2 = await client.connectStream('127.0.0.1', 8080, lifetime.signal);
            const stream2Errors: Error[] = [];
            stream2.on('error', (err: Error) => stream2Errors.push(err));

            serverWs!.send(
                encodeBrowserTunnelFrame({ type: 'rst', flowId: 1, code: BrowserTunnelErrorCode.PeerReset }),
                { binary: true }
            );
            serverWs!.send(
                encodeBrowserTunnelFrame({ type: 'rst', flowId: 2, code: BrowserTunnelErrorCode.PeerReset }),
                { binary: true }
            );
            await new Promise(resolve => setTimeout(resolve, 40));

            expect(stream1.destroyed).toBe(true);
            expect(stream2.destroyed).toBe(true);
            expect(stream2Errors).toHaveLength(1);
            expect(uncaught).toEqual([]);
        } finally {
            process.off('uncaughtException', onUncaught);
            client.close();
            wss.close();
            await new Promise<void>(resolve => server.close(() => resolve()));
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
                CloudBrowserTunnelClient.connect(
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
            handleProtocols: protocols =>
                protocols.has(BROWSER_TUNNEL_SUBPROTOCOL) ? BROWSER_TUNNEL_SUBPROTOCOL : false,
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
