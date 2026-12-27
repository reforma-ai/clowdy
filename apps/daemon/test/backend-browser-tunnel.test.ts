import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { createServer as createNetServer, type Socket } from 'node:net';
import {
    BACKEND_PROTOCOL_VERSION,
    BROWSER_TUNNEL_FLOW_WINDOW,
    BROWSER_TUNNEL_MAX_DATA_BYTES,
    BROWSER_TUNNEL_OPERATION,
    BROWSER_TUNNEL_REST,
    BROWSER_TUNNEL_SUBPROTOCOL,
    BrowserTunnelErrorCode,
    type BrowserTunnelFrame,
    decodeBrowserTunnelFrame,
    encodeBrowserTunnelFrame,
    INTERACTIVE_SUBPROTOCOL,
} from '@clowdy/protocol';

import { BackendAuth } from '../src/backend/auth';
import { BackendClientTrust } from '../src/backend/clientTrust';
import {
    checkBrowserTunnelEndpoint,
    collectProtectedLoopbackPorts,
    openBrowserTunnel,
} from '../src/backend/worker/browserTunnel';
import { WorkerStore } from '../src/backend/worker/store';
import { tunnelFrame, tunnelFrames } from '../src/backend/workspace/socket';
import { cleanup, closeFixtures, fixture } from './backend-workspace-fixture';
import { cleanTempDirs, tempDir, waitFor } from './helpers';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

interface TestTunnelSocket {
    ws: WebSocket;
    frames: BrowserTunnelFrame[];
    closed: Promise<{ code: number; reason: string }>;
    send(frame: BrowserTunnelFrame): void;
    next(match: (f: BrowserTunnelFrame) => boolean, timeoutMs?: number): Promise<BrowserTunnelFrame>;
    close(): void;
}

async function openTunnelWs(
    url: string,
    machineId: string,
    token: string,
    options: { subprotocol?: string | null; extraHeaders?: Record<string, string>; query?: string } = {}
): Promise<TestTunnelSocket> {
    const query = options.query ? `?${options.query}` : '';
    const wsUrl = `${url.replace(/^http/, 'ws')}/v1/machines/${machineId}/daemon/v1/${BROWSER_TUNNEL_REST}${query}`;
    const protocols = options.subprotocol === null ? [] : [options.subprotocol ?? BROWSER_TUNNEL_SUBPROTOCOL];
    const ws = new WebSocket(wsUrl, {
        protocols,
        headers: {
            authorization: `Bearer ${token}`,
            'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
            ...options.extraHeaders,
        },
    } as never);
    ws.binaryType = 'arraybuffer';

    const frames: BrowserTunnelFrame[] = [];
    const waiters: Array<{ match: (f: BrowserTunnelFrame) => boolean; resolve: (f: BrowserTunnelFrame) => void }> = [];
    let closedResolve!: (info: { code: number; reason: string }) => void;
    const closed = new Promise<{ code: number; reason: string }>(resolve => {
        closedResolve = resolve;
    });
    let openError: string | null = null;

    ws.onmessage = event => {
        if (typeof event.data === 'string') return;
        const decoded = decodeBrowserTunnelFrame(new Uint8Array(event.data as ArrayBuffer));
        if (!decoded) return;
        const idx = waiters.findIndex(w => w.match(decoded));
        if (idx !== -1) {
            const [waiter] = waiters.splice(idx, 1);
            waiter!.resolve(decoded);
        } else {
            frames.push(decoded);
        }
    };
    ws.onclose = event => {
        openError ??= `closed:${event.code}:${event.reason}`;
        closedResolve({ code: event.code, reason: event.reason });
    };
    ws.onerror = () => {
        openError ??= 'error';
    };

    await waitFor(() => ws.readyState === WebSocket.OPEN || openError !== null, 'browser tunnel WS open');
    if (ws.readyState !== WebSocket.OPEN) throw new Error(`Browser tunnel open failed: ${openError}`);

    return {
        ws,
        frames,
        closed,
        send(frame) {
            ws.send(encodeBrowserTunnelFrame(frame));
        },
        next(match, timeoutMs = 5000) {
            const idx = frames.findIndex(match);
            if (idx !== -1) return Promise.resolve(frames.splice(idx, 1)[0]!);
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    const pos = waiters.findIndex(w => w.resolve === wrapped);
                    if (pos !== -1) waiters.splice(pos, 1);
                    reject(new Error('Timed out waiting for browser tunnel frame'));
                }, timeoutMs);
                const wrapped = (frame: BrowserTunnelFrame) => {
                    clearTimeout(timer);
                    resolve(frame);
                };
                waiters.push({ match, resolve: wrapped });
            });
        },
        close() {
            ws.close(1000);
        },
    };
}

async function rawUpgradeStatus(
    url: string,
    machineId: string,
    token: string,
    options: { subprotocol?: string | null; extraHeaders?: Record<string, string>; query?: string } = {}
): Promise<number> {
    const query = options.query ? `?${options.query}` : '';
    const response = await fetch(`${url}/v1/machines/${machineId}/daemon/v1/${BROWSER_TUNNEL_REST}${query}`, {
        method: 'GET',
        headers: {
            authorization: `Bearer ${token}`,
            'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-key': Buffer.from('1234567890123456').toString('base64'),
            'sec-websocket-version': '13',
            ...(options.subprotocol !== null && {
                'sec-websocket-protocol': options.subprotocol ?? BROWSER_TUNNEL_SUBPROTOCOL,
            }),
            ...options.extraHeaders,
        },
    });
    await response.body?.cancel().catch(() => {});
    return response.status;
}

describe('browser tunnel worker egress policy', () => {
    test('permits ordinary loopback previews and blocks protected Clowdy ports, unspecified, link-local, IMDS, and IPv4-mapped bypasses', () => {
        const protectedPorts = new Set([43111, 8443]);

        // Ordinary preview servers on loopback and remote IPs remain allowed.
        expect(checkBrowserTunnelEndpoint('127.0.0.1', 3000, protectedPorts)).toEqual({ allowed: true });
        expect(checkBrowserTunnelEndpoint('::1', 5173, protectedPorts)).toEqual({ allowed: true });
        expect(checkBrowserTunnelEndpoint('::ffff:127.0.0.1', 8080, protectedPorts)).toEqual({ allowed: true });
        expect(checkBrowserTunnelEndpoint('93.184.216.34', 443, protectedPorts)).toEqual({ allowed: true });

        // Protected Clowdy daemon/backend ports are denied across all loopback representations.
        for (const ip of ['127.0.0.1', '127.0.0.2', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:0:127.0.0.1']) {
            expect(checkBrowserTunnelEndpoint(ip, 43111, protectedPorts).allowed).toBe(false);
        }

        // Unspecified, link-local, IMDS, multicast, broadcast, and embedded/tunnelled IPv6 bypasses are denied.
        for (const blocked of [
            '0.0.0.0',
            '0.1.2.3',
            '::',
            '169.254.169.254',
            '169.254.170.2',
            '::ffff:169.254.169.254',
            '::ffff:a9fe:a9fe',
            '100.100.100.200',
            'fe80::1',
            'fec0::1',
            '100::1',
            'fd00:ec2::254',
            '224.0.0.1',
            '255.255.255.255',
            'ff02::1',
            '::127.0.0.1',
            '::169.254.169.254',
            '2001:0:4136:e378:8000:63bf:3fff:fdd2',
            '64:ff9b:1::127.0.0.1',
            '64:ff9b::127.0.0.1',
            '64:ff9b::169.254.169.254',
            '2002:7f00:0001::1',
            '2002:a9fe:a9fe::1',
        ]) {
            expect(checkBrowserTunnelEndpoint(blocked, 80, protectedPorts).allowed).toBe(false);
        }
        expect(checkBrowserTunnelEndpoint('2606:2800:220:1:248:1893:25c8:1946', 443, protectedPorts)).toEqual({
            allowed: true,
        });
    });

    test('resolves DNS once, dials the validated IP directly, and rejects multi-record DNS rebinding attempts', async () => {
        const dir = tempDir('bt-dns-');
        const workerStore = new WorkerStore(dir);
        cleanup.push(() => workerStore.close());

        const dialed: Array<{ host: string; port: number; family: 4 | 6; allowHalfOpen: true }> = [];
        let lookupCalls = 0;

        let inputCtrl!: ReadableStreamDefaultController<Uint8Array>;
        const input = new ReadableStream<Uint8Array>({
            start(c) {
                inputCtrl = c;
            },
        });
        const abort = new AbortController();

        const response = openBrowserTunnel(workerStore, input, abort.signal, {
            protectedLoopbackPorts: () => [43111],
            lookup: async host => {
                lookupCalls++;
                if (host === 'rebind-imds.test') {
                    return [
                        { address: '93.184.216.34', family: 4 },
                        { address: '169.254.169.254', family: 4 },
                    ];
                }
                if (host === 'rebind-daemon.test') {
                    return [{ address: '::ffff:127.0.0.1', family: 6 }];
                }
                if (host === 'pin-once.test') {
                    return [{ address: '127.0.0.1', family: 4 }];
                }
                throw new Error('ENOTFOUND');
            },
            connect: opts => {
                dialed.push(opts);
                // Reject immediately via a real refused/destroyed socket to verify the exact dialed IP without real egress.
                const { Socket: NetSocket } = require('node:net') as typeof import('node:net');
                const s = new NetSocket();
                queueMicrotask(() => s.destroy(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })));
                return s;
            },
        });

        const framesOut: BrowserTunnelFrame[] = [];
        const readerDone = (async () => {
            for await (const raw of tunnelFrames(response.body!)) {
                if (typeof raw !== 'string') {
                    const decoded = decodeBrowserTunnelFrame(raw);
                    if (decoded) framesOut.push(decoded);
                }
            }
        })();

        inputCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: 1, host: 'rebind-imds.test', port: 80 }))
        );
        inputCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: 2, host: 'rebind-daemon.test', port: 43111 }))
        );
        inputCtrl.enqueue(
            tunnelFrame(
                encodeBrowserTunnelFrame({ type: 'open', flowId: 3, host: 'metadata.google.internal', port: 80 })
            )
        );
        inputCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: 4, host: 'pin-once.test', port: 3000 }))
        );

        await waitFor(() => framesOut.length >= 4, '4 open responses');
        abort.abort();
        await readerDone;

        const byId = new Map(framesOut.map(f => [f.flowId, f]));
        expect(byId.get(1)).toMatchObject({ type: 'open-err', code: BrowserTunnelErrorCode.Denied });
        expect(byId.get(2)).toMatchObject({ type: 'open-err', code: BrowserTunnelErrorCode.Denied });
        expect(byId.get(3)).toMatchObject({ type: 'open-err', code: BrowserTunnelErrorCode.Denied });
        expect(byId.get(4)).toMatchObject({ type: 'open-err', code: BrowserTunnelErrorCode.Unreachable });

        // Only `pin-once.test` reached `connect`, and it dialed the exact resolved IP `127.0.0.1` (not the hostname).
        expect(dialed).toEqual([{ host: '127.0.0.1', port: 3000, family: 4, allowHalfOpen: true }]);
        // `metadata.google.internal` was rejected before DNS lookup.
        expect(lookupCalls).toBe(3);
    });

    test('aborts hung DNS, gives each candidate IP a fair connect budget, consults lazy protected ports at dial time, and caps pending control messages', async () => {
        const dir = tempDir('bt-policy-bounds-');
        const workerStore = new WorkerStore(dir);
        cleanup.push(() => workerStore.close());

        const okServer = createNetServer(s => s.end('ok'));
        await new Promise<void>(resolve => okServer.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => new Promise<void>(resolve => okServer.close(() => resolve())));
        const okPort = (okServer.address() as { port: number }).port;

        let lazyConnections = 0;
        const lazyServer = createNetServer(s => {
            lazyConnections += 1;
            s.end('should-not-connect');
        });
        await new Promise<void>(resolve => lazyServer.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => new Promise<void>(resolve => lazyServer.close(() => resolve())));
        const lazyPort = (lazyServer.address() as { port: number }).port;

        // 1. Hung DNS times out cleanly; multi-candidate failover dials working candidate 2 after candidate 1 stalls;
        //    lazy protected port appearing after DNS lookup is blocked at dial time.
        let lazyProtectedPort: number | undefined;
        let inputCtrl!: ReadableStreamDefaultController<Uint8Array>;
        const input = new ReadableStream<Uint8Array>({
            start(c) {
                inputCtrl = c;
            },
        });
        const abort = new AbortController();
        const response = openBrowserTunnel(workerStore, input, abort.signal, {
            connectTimeoutMs: 240,
            protectedLoopbackPorts: () => (lazyProtectedPort !== undefined ? [lazyProtectedPort] : []),
            lookup: async host => {
                if (host === 'hung-dns.test') return new Promise(() => {});
                if (host === 'multi-candidate.test') {
                    return [
                        { address: '198.51.100.1', family: 4 },
                        { address: '127.0.0.1', family: 4 },
                    ];
                }
                if (host === 'lazy-port.test') {
                    // Simulate MCP/ACP listener lazily binding right as DNS resolves.
                    lazyProtectedPort = lazyPort;
                    return [{ address: '127.0.0.1', family: 4 }];
                }
                throw new Error('ENOTFOUND');
            },
            connect: opts => {
                const { connect: realConnect, Socket: NetSocket } = require('node:net') as typeof import('node:net');
                if (opts.host === '198.51.100.1') {
                    // Blackhole candidate 1 without connecting until aborted by its fair per-attempt slice.
                    return new NetSocket();
                }
                return realConnect(opts);
            },
        });

        const out: BrowserTunnelFrame[] = [];
        const reading = (async () => {
            for await (const raw of tunnelFrames(response.body!)) {
                if (typeof raw !== 'string') {
                    const f = decodeBrowserTunnelFrame(raw);
                    if (f) out.push(f);
                }
            }
        })();

        inputCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: 1, host: 'hung-dns.test', port: 80 }))
        );
        inputCtrl.enqueue(
            tunnelFrame(
                encodeBrowserTunnelFrame({ type: 'open', flowId: 2, host: 'multi-candidate.test', port: okPort })
            )
        );
        inputCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: 3, host: 'lazy-port.test', port: lazyPort }))
        );

        await waitFor(
            () =>
                [1, 2, 3].every(id =>
                    out.some(f => f.flowId === id && (f.type === 'open-ok' || f.type === 'open-err'))
                ),
            'all 3 bounded open results',
            3000
        );
        abort.abort();
        await reading;

        const firstById = (id: number) =>
            out.find(f => f.flowId === id && (f.type === 'open-ok' || f.type === 'open-err'));
        expect(firstById(1)).toMatchObject({ type: 'open-err', code: BrowserTunnelErrorCode.Timeout });
        expect(firstById(2)).toMatchObject({ type: 'open-ok' });
        expect(firstById(3)).toMatchObject({ type: 'open-err', code: BrowserTunnelErrorCode.Denied });
        expect(lazyConnections).toBe(0);

        // 2. Control queue cap: once output stream is backpressured (desiredSize <= 0), flooding control frames
        //    overflows controlQueue and closes the session fail-closed.
        let burstAccepted = 0;
        const burstSockets = new Set<Socket>();
        const burstServer = createNetServer(s => {
            burstAccepted += 1;
            burstSockets.add(s);
            s.once('close', () => burstSockets.delete(s));
            s.write(Buffer.alloc(BROWSER_TUNNEL_FLOW_WINDOW, 0x58));
        });
        await new Promise<void>(resolve => burstServer.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => {
            for (const s of burstSockets) s.destroy();
            return new Promise<void>(resolve => burstServer.close(() => resolve()));
        });
        const burstPort = (burstServer.address() as { port: number }).port;

        let floodCtrl!: ReadableStreamDefaultController<Uint8Array>;
        const floodInput = new ReadableStream<Uint8Array>({
            start(c) {
                floodCtrl = c;
            },
        });
        const floodAbort = new AbortController();
        const floodResp = openBrowserTunnel(workerStore, floodInput, floodAbort.signal, {
            maxFlows: 5,
            maxControlQueueFrames: 4,
            maxControlQueueBytes: 512,
        });
        // Open 5 flows that immediately push 5 * 256 KiB = 1280 KiB > 1 MiB output highWaterMark while consumer is stalled.
        for (let i = 1; i <= 5; i++) {
            floodCtrl.enqueue(
                tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: i, host: '127.0.0.1', port: burstPort }))
            );
        }
        await waitFor(() => burstAccepted === 5, 'burst flows accepted', 2000);
        await new Promise(resolve => setTimeout(resolve, 60));

        // Now desiredSize <= 0; flooding rejected opens overflows controlQueue and closes the tunnel fail-closed.
        for (let i = 6; i <= 21; i++) {
            floodCtrl.enqueue(
                tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: i, host: '127.0.0.1', port: okPort }))
            );
        }
        // Drain floodResp.body and verify the stream closed cleanly rather than hanging.
        let openErrCount = 0;
        for await (const raw of tunnelFrames(floodResp.body!)) {
            if (typeof raw !== 'string') {
                const f = decodeBrowserTunnelFrame(raw);
                if (f?.type === 'open-err') openErrCount += 1;
            }
        }
        expect(openErrCount).toBeLessThan(16);
        floodAbort.abort();
    });

    test('returns residual upload credit on small writes across many long-lived flows and preserves writes through half-close until finish', async () => {
        const dir = tempDir('bt-credit-halfclose-');
        const workerStore = new WorkerStore(dir);
        cleanup.push(() => workerStore.close());

        // Target server 1: keeps connections open and discards small writes.
        const sinkSockets = new Set<Socket>();
        const sinkServer = createNetServer(s => {
            sinkSockets.add(s);
            s.once('close', () => sinkSockets.delete(s));
            s.resume();
        });
        await new Promise<void>(resolve => sinkServer.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => {
            for (const s of sinkSockets) s.destroy();
            return new Promise<void>(resolve => sinkServer.close(() => resolve()));
        });
        const sinkPort = (sinkServer.address() as { port: number }).port;

        // Target server 2: immediately closes its write side (`sentEof = true`) upon connect,
        // then reads the entire client upload until client TCP FIN (`allowHalfOpen: true`) and records its SHA-256!
        let halfCloseReceived = Buffer.alloc(0);
        let halfCloseDoneResolve!: () => void;
        const halfCloseDone = new Promise<void>(resolve => {
            halfCloseDoneResolve = resolve;
        });
        const hcSockets = new Set<Socket>();
        const hcServer = createNetServer({ allowHalfOpen: true }, s => {
            hcSockets.add(s);
            s.once('close', () => hcSockets.delete(s));
            // Close server->client half immediately while still reading client->server upload!
            s.end('SERVER_DONE');
            const chunks: Buffer[] = [];
            s.on('data', (c: Buffer) => chunks.push(c));
            s.once('end', () => {
                halfCloseReceived = Buffer.concat(chunks);
                halfCloseDoneResolve();
            });
        });
        await new Promise<void>(resolve => hcServer.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => {
            for (const s of hcSockets) s.destroy();
            return new Promise<void>(resolve => hcServer.close(() => resolve()));
        });
        const hcPort = (hcServer.address() as { port: number }).port;

        let inputCtrl!: ReadableStreamDefaultController<Uint8Array>;
        const input = new ReadableStream<Uint8Array>({
            start(c) {
                inputCtrl = c;
            },
        });
        const abort = new AbortController();
        const response = openBrowserTunnel(workerStore, input, abort.signal);

        const out: BrowserTunnelFrame[] = [];
        const reading = (async () => {
            for await (const raw of tunnelFrames(response.body!)) {
                if (typeof raw !== 'string') {
                    const f = decodeBrowserTunnelFrame(raw);
                    if (f) out.push(f);
                }
            }
        })();

        // A. 28 long-lived flows each send 24 KiB (< 32 KiB batch threshold; 672 KiB > 512 KiB session limit).
        //    Worker MUST return residual credit on every flow once its write queue drains.
        const smallChunk = new Uint8Array(24 * 1024).fill(0x41);
        for (let id = 1; id <= 28; id++) {
            inputCtrl.enqueue(
                tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: id, host: '127.0.0.1', port: sinkPort }))
            );
        }
        await waitFor(
            () => out.filter(f => f.type === 'open-ok' && f.flowId <= 28).length === 28,
            '28 sink flows opened'
        );
        for (let id = 1; id <= 28; id++) {
            inputCtrl.enqueue(tunnelFrame(encodeBrowserTunnelFrame({ type: 'data', flowId: id, data: smallChunk })));
        }
        await waitFor(() => {
            let totalCredited = 0;
            for (const f of out) {
                if (f.type === 'credit' && f.flowId <= 28) totalCredited += f.bytes;
            }
            return totalCredited === 28 * smallChunk.byteLength;
        }, 'residual upload credit returned for all 28 long-lived flows');

        // B. Half-close write preservation: server sends SERVER_DONE + FIN first (`sentEof = true`),
        //    then client writes 96 KiB + EOF. Every byte must arrive intact at the destination.
        inputCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: 100, host: '127.0.0.1', port: hcPort }))
        );
        await waitFor(
            () => out.some(f => f.flowId === 100 && f.type === 'eof'),
            'server-side EOF received before client finishes uploading'
        );
        const uploadBody = new Uint8Array(96 * 1024);
        for (let i = 0; i < uploadBody.length; i++) uploadBody[i] = (i * 17 + 3) & 0xff;
        for (let at = 0; at < uploadBody.length; at += BROWSER_TUNNEL_MAX_DATA_BYTES) {
            inputCtrl.enqueue(
                tunnelFrame(
                    encodeBrowserTunnelFrame({
                        type: 'data',
                        flowId: 100,
                        data: uploadBody.subarray(at, Math.min(uploadBody.length, at + BROWSER_TUNNEL_MAX_DATA_BYTES)),
                    })
                )
            );
        }
        inputCtrl.enqueue(tunnelFrame(encodeBrowserTunnelFrame({ type: 'eof', flowId: 100 })));
        await halfCloseDone;
        expect(halfCloseReceived.byteLength).toBe(uploadBody.byteLength);
        expect(createHash('sha256').update(halfCloseReceived).digest('hex')).toBe(
            createHash('sha256').update(uploadBody).digest('hex')
        );

        abort.abort();
        await reading;
    });

    test('aggregates pending upload credit during output stall, bounds half-close drain timeout, and counts unsettled DNS lookups across cancellations', async () => {
        const dir = tempDir('bt-rereview-bounds-');
        const workerStore = new WorkerStore(dir);
        cleanup.push(() => workerStore.close());

        // Sink server that accepts and drains uploads silently.
        let sinkBytesFlow6 = 0;
        const sinkSockets = new Set<Socket>();
        const sinkServer = createNetServer(s => {
            sinkSockets.add(s);
            s.once('close', () => sinkSockets.delete(s));
            s.on('data', (c: Buffer) => {
                sinkBytesFlow6 += c.byteLength;
            });
        });
        await new Promise<void>(resolve => sinkServer.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => {
            for (const s of sinkSockets) s.destroy();
            return new Promise<void>(resolve => sinkServer.close(() => resolve()));
        });
        const sinkPort = (sinkServer.address() as { port: number }).port;

        // Burst server that immediately pushes 256 KiB per connection to backpressure the 1 MiB output stream.
        let burstAccepted = 0;
        const burstSockets = new Set<Socket>();
        const burstServer = createNetServer(s => {
            burstAccepted += 1;
            burstSockets.add(s);
            s.once('close', () => burstSockets.delete(s));
            s.write(Buffer.alloc(BROWSER_TUNNEL_FLOW_WINDOW, 0x59));
        });
        await new Promise<void>(resolve => burstServer.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => {
            for (const s of burstSockets) s.destroy();
            return new Promise<void>(resolve => burstServer.close(() => resolve()));
        });
        const burstPort = (burstServer.address() as { port: number }).port;

        // 1A. Aggregated upload credit during downstream stall + discard on flow teardown.
        let stallCtrl!: ReadableStreamDefaultController<Uint8Array>;
        const stallInput = new ReadableStream<Uint8Array>({
            start(c) {
                stallCtrl = c;
            },
        });
        const stallAbort = new AbortController();
        const stallResp = openBrowserTunnel(workerStore, stallInput, stallAbort.signal, {
            maxFlows: 10,
            maxControlQueueFrames: 4,
            maxControlQueueBytes: 512,
        });

        // Open flows 6 and 7 to sink, plus 5 burst flows (1..5) while nobody reads stallResp.body yet.
        stallCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: 6, host: '127.0.0.1', port: sinkPort }))
        );
        stallCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: 7, host: '127.0.0.1', port: sinkPort }))
        );
        for (let id = 1; id <= 5; id++) {
            stallCtrl.enqueue(
                tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: id, host: '127.0.0.1', port: burstPort }))
            );
        }
        await waitFor(() => burstAccepted === 5 && sinkSockets.size === 2, 'burst and sink flows opened', 2000);
        // Let the 5 burst flows push 5 * 256 KiB = 1280 KiB > 1 MiB output highWaterMark so desiredSize <= 0.
        await new Promise(resolve => setTimeout(resolve, 60));

        // Send 60 small 1 KiB writes on flow 6 and 30 small 1 KiB writes on flow 7 while output is stalled.
        // Without per-flow credit aggregation, 90 credit frames would immediately trip maxControlQueueFrames = 4.
        const oneKib = new Uint8Array(1024).fill(0x61);
        for (let i = 0; i < 60; i++) {
            stallCtrl.enqueue(tunnelFrame(encodeBrowserTunnelFrame({ type: 'data', flowId: 6, data: oneKib })));
        }
        for (let i = 0; i < 30; i++) {
            stallCtrl.enqueue(tunnelFrame(encodeBrowserTunnelFrame({ type: 'data', flowId: 7, data: oneKib })));
        }
        await waitFor(() => sinkBytesFlow6 === 90 * 1024, 'all 90 small writes delivered to sink', 2000);
        // Tear down flow 7 before output drains; its pending 30 KiB credit must be discarded, never emitted.
        stallCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'rst', flowId: 7, code: BrowserTunnelErrorCode.Cancelled }))
        );
        await new Promise(resolve => setTimeout(resolve, 20));

        // Now start draining stallResp.body and open flow 8 to confirm the tunnel stayed alive.
        const stallOut: BrowserTunnelFrame[] = [];
        const stallReading = (async () => {
            for await (const raw of tunnelFrames(stallResp.body!)) {
                if (typeof raw !== 'string') {
                    const f = decodeBrowserTunnelFrame(raw);
                    if (f) stallOut.push(f);
                }
            }
        })();
        stallCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: 8, host: '127.0.0.1', port: sinkPort }))
        );
        await waitFor(
            () =>
                stallOut.some(f => f.type === 'open-ok' && f.flowId === 8) &&
                stallOut
                    .filter(f => f.type === 'credit' && f.flowId === 6)
                    .reduce((sum, f) => sum + (f.type === 'credit' ? f.bytes : 0), 0) ===
                    60 * 1024,
            'flow 6 aggregated credit flushed and flow 8 opened',
            3000
        );
        const flow6Credits = stallOut.filter(f => f.type === 'credit' && f.flowId === 6);
        const flow7Credits = stallOut.filter(f => f.type === 'credit' && f.flowId === 7);
        // Flow 6's 60 small writes collapsed into 1 aggregated credit frame while output was stalled.
        expect(flow6Credits).toHaveLength(1);
        expect(flow6Credits[0]).toEqual({ type: 'credit', flowId: 6, bytes: 60 * 1024 });
        // Flow 7's pending credit was discarded on teardown.
        expect(flow7Credits).toHaveLength(0);
        stallAbort.abort();
        await stallReading;

        // 1B. Future credit is not accounted until actually granted: exceeding the remaining window while
        //     output is stalled must still close the tunnel as a window violation.
        burstAccepted = 0;
        let vio2Ctrl!: ReadableStreamDefaultController<Uint8Array>;
        const vio2Input = new ReadableStream<Uint8Array>({
            start(c) {
                vio2Ctrl = c;
            },
        });
        const vio2Abort = new AbortController();
        const vio2Resp = openBrowserTunnel(workerStore, vio2Input, vio2Abort.signal, { maxFlows: 8 });
        vio2Ctrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: 10, host: '127.0.0.1', port: sinkPort }))
        );
        for (let id = 1; id <= 5; id++) {
            vio2Ctrl.enqueue(
                tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: id, host: '127.0.0.1', port: burstPort }))
            );
        }
        await waitFor(() => burstAccepted === 5, '5 burst flows opened for window violation check', 2000);
        await new Promise(resolve => setTimeout(resolve, 60));
        // Send 20 * 16 KiB = 320 KiB > 256 KiB window while output is stalled; wait for input processing before
        // draining output so credit has NOT been emitted yet and the 17th frame trips recvAllowed -> closeAll().
        const chunk16k = new Uint8Array(BROWSER_TUNNEL_MAX_DATA_BYTES).fill(0x62);
        for (let i = 0; i < 20; i++) {
            vio2Ctrl.enqueue(tunnelFrame(encodeBrowserTunnelFrame({ type: 'data', flowId: 10, data: chunk16k })));
        }
        await new Promise(resolve => setTimeout(resolve, 40));
        let vio2Frames = 0;
        for await (const raw of tunnelFrames(vio2Resp.body!)) {
            if (typeof raw !== 'string') vio2Frames += 1;
        }
        // Output stream closed cleanly because closeAll() fired on window violation rather than hanging.
        expect(vio2Frames).toBeGreaterThan(0);
        vio2Abort.abort();

        // 2. Bounded half-close destination write draining: a destination that stalls and never emits drain/finish
        //    after client EOF times out, destroys the socket, and frees the worker flow slot.
        let stalledDestroyed = false;
        const { EventEmitter } = require('node:events') as typeof import('node:events');
        const { connect: realConnect } = require('node:net') as typeof import('node:net');
        let hcCtrl!: ReadableStreamDefaultController<Uint8Array>;
        const hcInput = new ReadableStream<Uint8Array>({
            start(c) {
                hcCtrl = c;
            },
        });
        const hcAbort = new AbortController();
        const hcResp = openBrowserTunnel(workerStore, hcInput, hcAbort.signal, {
            maxFlows: 1,
            halfCloseTimeoutMs: 100,
            connect: opts => {
                if (opts.port === 44444) {
                    const emitter = new EventEmitter();
                    const fake = Object.assign(emitter, {
                        remoteAddress: opts.host,
                        remotePort: opts.port,
                        destroyed: false,
                        writableFinished: false,
                        setNoDelay() {},
                        pause() {},
                        resume() {},
                        write() {
                            return false;
                        },
                        end() {},
                        destroy() {
                            if (this.destroyed) return;
                            this.destroyed = true;
                            stalledDestroyed = true;
                            emitter.emit('close', false);
                        },
                    });
                    queueMicrotask(() => emitter.emit('connect'));
                    return fake as unknown as Socket;
                }
                return realConnect(opts);
            },
        });
        const hcOut: BrowserTunnelFrame[] = [];
        const hcReading = (async () => {
            for await (const raw of tunnelFrames(hcResp.body!)) {
                if (typeof raw !== 'string') {
                    const f = decodeBrowserTunnelFrame(raw);
                    if (f) hcOut.push(f);
                }
            }
        })();

        hcCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: 1, host: '127.0.0.1', port: 44444 }))
        );
        await waitFor(() => hcOut.some(f => f.flowId === 1 && f.type === 'open-ok'), 'stalled flow 1 opened');
        hcCtrl.enqueue(tunnelFrame(encodeBrowserTunnelFrame({ type: 'data', flowId: 1, data: oneKib })));
        hcCtrl.enqueue(tunnelFrame(encodeBrowserTunnelFrame({ type: 'eof', flowId: 1 })));
        // While flow 1 is draining, the sole flow slot (maxFlows = 1) is occupied.
        hcCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: 2, host: '127.0.0.1', port: sinkPort }))
        );
        await waitFor(
            () =>
                hcOut.some(
                    f => f.flowId === 2 && f.type === 'open-err' && f.code === BrowserTunnelErrorCode.LimitExceeded
                ),
            'flow 2 rejected while flow 1 occupies slot'
        );
        // Once halfCloseTimeoutMs expires, flow 1 resets with Timeout and destroys its stalled socket.
        await waitFor(
            () => hcOut.some(f => f.flowId === 1 && f.type === 'rst' && f.code === BrowserTunnelErrorCode.Timeout),
            'stalled half-close flow 1 timed out',
            2000
        );
        expect(stalledDestroyed).toBe(true);
        // The freed slot is immediately reusable for flow 3.
        hcCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: 3, host: '127.0.0.1', port: sinkPort }))
        );
        await waitFor(() => hcOut.some(f => f.flowId === 3 && f.type === 'open-ok'), 'flow 3 reused freed slot');
        hcAbort.abort();
        await hcReading;

        // 3. Count actual outstanding DNS lookups until they settle even after the open waiter cancels.
        let dnsCalls = 0;
        const deferredDns = new Map<
            string,
            { resolve: (addrs: { address: string; family: 4 | 6 }[]) => void; reject: (err: Error) => void }
        >();
        let dnsCtrl!: ReadableStreamDefaultController<Uint8Array>;
        const dnsInput = new ReadableStream<Uint8Array>({
            start(c) {
                dnsCtrl = c;
            },
        });
        const dnsAbort = new AbortController();
        const dnsResp = openBrowserTunnel(workerStore, dnsInput, dnsAbort.signal, {
            maxPendingOpens: 2,
            connectTimeoutMs: 2000,
            lookup: host => {
                dnsCalls += 1;
                if (host === 'fresh.test') {
                    return Promise.resolve([{ address: '127.0.0.1', family: 4 }]);
                }
                return new Promise((resolve, reject) => {
                    deferredDns.set(host, { resolve, reject });
                });
            },
        });
        const dnsOut: BrowserTunnelFrame[] = [];
        const dnsReading = (async () => {
            for await (const raw of tunnelFrames(dnsResp.body!)) {
                if (typeof raw !== 'string') {
                    const f = decodeBrowserTunnelFrame(raw);
                    if (f) dnsOut.push(f);
                }
            }
        })();

        // Start 2 slow DNS opens, then cancel both waiters via RST before either lookup settles.
        dnsCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: 1, host: 'slow-1.test', port: sinkPort }))
        );
        dnsCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: 2, host: 'slow-2.test', port: sinkPort }))
        );
        await waitFor(() => dnsCalls === 2, '2 slow DNS lookups started');
        dnsCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'rst', flowId: 1, code: BrowserTunnelErrorCode.Cancelled }))
        );
        dnsCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'rst', flowId: 2, code: BrowserTunnelErrorCode.Cancelled }))
        );
        await new Promise(resolve => setTimeout(resolve, 25));

        // Both open waiters cancelled, yet the 2 underlying lookups are still unsettled -> flow 3 must fail LimitExceeded
        // without invoking lookup() a 3rd time!
        dnsCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: 3, host: 'slow-3.test', port: sinkPort }))
        );
        await waitFor(
            () =>
                dnsOut.some(
                    f => f.flowId === 3 && f.type === 'open-err' && f.code === BrowserTunnelErrorCode.LimitExceeded
                ),
            'flow 3 rejected by active DNS lookup cap'
        );
        expect(dnsCalls).toBe(2);

        // Literal IP open (no DNS needed) still works cleanly while DNS slots are busy.
        dnsCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: 4, host: '127.0.0.1', port: sinkPort }))
        );
        await waitFor(() => dnsOut.some(f => f.flowId === 4 && f.type === 'open-ok'), 'literal IP open succeeded');

        // Settle the 2 cancelled lookups (one rejected, one resolved) and verify DNS capacity is restored with no
        // unhandled rejections.
        deferredDns.get('slow-1.test')!.reject(new Error('ETIMEDOUT'));
        deferredDns.get('slow-2.test')!.resolve([{ address: '127.0.0.1', family: 4 }]);
        await new Promise(resolve => setTimeout(resolve, 20));

        dnsCtrl.enqueue(
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId: 5, host: 'fresh.test', port: sinkPort }))
        );
        await waitFor(
            () => dnsOut.some(f => f.flowId === 5 && f.type === 'open-ok'),
            'fresh DNS open succeeded once unsettled lookups completed'
        );
        expect(dnsCalls).toBe(3);

        dnsAbort.abort();
        await dnsReading;
    });
});

describe('Cloud browser tunnel end-to-end over disposable relay and enrolled worker', () => {
    test('multiplexes 24 concurrent flows on one WS alongside ordinary workspace traffic, enforces admission/policy, backpressure, half-close, and legacy negotiation', async () => {
        const f = await fixture();

        // Start a deterministic local TCP echo / half-close / large-stream preview server on the worker host.
        const largePayload = new Uint8Array(768 * 1024);
        for (let i = 0; i < largePayload.length; i++) largePayload[i] = (i * 29 + 7) & 0xff;
        const largeSha = createHash('sha256').update(largePayload).digest('hex');

        const previewSockets = new Set<Socket>();
        const previewServer = createNetServer({ allowHalfOpen: true }, socket => {
            previewSockets.add(socket);
            socket.once('close', () => previewSockets.delete(socket));
            let acc = Buffer.alloc(0);
            let mode: 'init' | 'echo' | 'half-close' = 'init';
            socket.on('data', chunk => {
                if (mode === 'echo') {
                    socket.write(chunk);
                    return;
                }
                if (mode === 'half-close') {
                    acc = Buffer.concat([acc, chunk]);
                    return;
                }
                acc = Buffer.concat([acc, chunk]);
                const nl = acc.indexOf(10);
                if (nl === -1) return;
                const cmd = acc.subarray(0, nl).toString('utf8');
                const rest = acc.subarray(nl + 1);
                if (cmd === 'ECHO') {
                    mode = 'echo';
                    if (rest.length) socket.write(rest);
                } else if (cmd === 'LARGE') {
                    socket.end(largePayload);
                } else if (cmd === 'HALFCLOSE') {
                    mode = 'half-close';
                    acc = rest;
                }
            });
            socket.on('end', () => {
                if (mode === 'half-close') {
                    socket.end(`HALF:${acc.toString('utf8')}`);
                } else {
                    socket.end();
                }
            });
        });
        await new Promise<void>(resolve => previewServer.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => {
            for (const s of previewSockets) s.destroy();
            return new Promise<void>(resolve => previewServer.close(() => resolve()));
        });
        const previewPort = (previewServer.address() as { port: number }).port;

        // 1. Admission checks: bad token, unapproved client, non-owner, web `bs:` session (even with no Origin!), Origin, wrong subprotocol, query params.
        const untrustedAlice = await f.store.db.write(tx =>
            f.store.issue(tx, { backendId: f.backendId, kind: 'client', userId: f.user.id })
        );
        const bob = await f.store.db.write(tx => f.store.createUser(tx, f.admin.principal, 'Bob'));
        await f.store.db.write(tx => f.store.setMembership(tx, f.admin.principal, f.team.id, bob.user.id, 'member'));
        await f.store.db.write(async tx => {
            const trust = new BackendClientTrust(f.store);
            const pairing = await f.machines.createPairing(tx, bob.credential.principal);
            const host = await f.machines.pair(tx, {
                code: pairing.code,
                machineKey: crypto.randomUUID(),
                name: 'Bob Host',
                platform: 'linux',
                arch: process.arch,
            });
            const id = await f.store.credentialId(tx, bob.credential.token);
            const req = await trust.request(tx, bob.user.id, id);
            const code = await trust.physicalCode(tx, host.credential.token, req.id);
            expect(await trust.confirm(tx, bob.user.id, id, req.id, code.code)).toBe(true);
        });

        // Create a real APPROVED web browser session credential (`bs:<sessionId>`) for owner Alice to prove desktopOnly enforcement!
        const webSession = await f.store.db.write(async tx => {
            const auth = new BackendAuth(f.store);
            const opened = await auth.openSession(tx, f.user.id, 'https://web.example.test');
            const bsId = await f.store.credentialId(tx, opened.apiToken);
            const trust = new BackendClientTrust(f.store);
            const desktopCredId = await f.store.credentialId(tx, f.client.token);
            const req = await trust.request(tx, f.user.id, bsId, { name: 'Alice Web Browser' });
            const code = await trust.code(tx, f.user.id, desktopCredId, req.id);
            expect(await trust.confirm(tx, f.user.id, bsId, req.id, code.code)).toBe(true);
            return opened.apiToken;
        });

        expect(await rawUpgradeStatus(f.url, f.machine.id, 'bad-token')).toBe(401);
        expect(await rawUpgradeStatus(f.url, f.machine.id, untrustedAlice.token)).toBe(403);
        expect(await rawUpgradeStatus(f.url, f.machine.id, bob.credential.token)).toBe(404);
        // Even an approved web browser session of the owner with NO Origin header is rejected!
        expect(await rawUpgradeStatus(f.url, f.machine.id, webSession)).toBe(403);
        // Confirm that same approved web session CAN still use ordinary workspace health (proving rejection is specifically desktopOnly).
        expect((await f.remote(webSession, 'health')).status).toBe(200);
        expect(
            await rawUpgradeStatus(f.url, f.machine.id, f.client.token, {
                extraHeaders: { origin: 'https://evil.invalid' },
            })
        ).toBe(403);
        expect(await rawUpgradeStatus(f.url, f.machine.id, f.client.token, { subprotocol: 'wrong.proto' })).toBe(400);
        expect(await rawUpgradeStatus(f.url, f.machine.id, f.client.token, { query: 'host=localhost&port=80' })).toBe(
            400
        );

        // 2. Confirm health advertises browser-tunnel on current worker.
        const health = (await (await f.remote(f.client.token, 'health')).json()) as {
            workspace?: { operations?: string[] };
        };
        expect(health.workspace?.operations).toContain(BROWSER_TUNNEL_OPERATION);

        // 3. Open ONE browser-tunnel WebSocket and multiplex 24 simultaneous TCP flows (> MAX_ACTOR_STREAMS=12)
        //    while ordinary workspace traffic (health, snapshot, interactive WS) runs concurrently!
        const tunnel = await openTunnelWs(f.url, f.machine.id, f.client.token);
        cleanup.push(() => tunnel.close());

        const interactive = new WebSocket(
            `${f.url.replace(/^http/, 'ws')}/v1/machines/${f.machine.id}/daemon/v1/interactive`,
            {
                protocols: [INTERACTIVE_SUBPROTOCOL],
                headers: { authorization: `Bearer ${f.client.token}`, 'x-clowdy-backend-protocol': '1' },
            } as never
        );
        cleanup.push(() => interactive.close());
        await waitFor(
            () => interactive.readyState === WebSocket.OPEN,
            'interactive WS stays open alongside browser tunnel'
        );

        const concurrentCount = 24;
        for (let i = 1; i <= concurrentCount; i++) {
            tunnel.send({ type: 'open', flowId: i, host: '127.0.0.1', port: previewPort });
        }
        const openOks = await Promise.all(
            Array.from({ length: concurrentCount }, (_, i) => tunnel.next(frame => frame.flowId === i + 1))
        );
        for (const frame of openOks) expect(frame.type).toBe('open-ok');

        // Exchange distinct payloads concurrently across all 24 flows + run ordinary workspace requests.
        for (let i = 1; i <= concurrentCount; i++) {
            tunnel.send({ type: 'data', flowId: i, data: new TextEncoder().encode(`ECHO\nhello-${i}`) });
        }
        const [replies, healthDuring, snapDuring] = await Promise.all([
            Promise.all(
                Array.from({ length: concurrentCount }, (_, i) =>
                    tunnel.next(frame => frame.flowId === i + 1 && frame.type === 'data')
                )
            ),
            f.remote(f.client.token, 'health'),
            f.remote(f.client.token, 'snapshot'),
        ]);
        expect(healthDuring.status).toBe(200);
        expect(snapDuring.status).toBe(200);
        for (let i = 0; i < concurrentCount; i++) {
            const r = replies[i]!;
            expect(r.type).toBe('data');
            if (r.type === 'data') expect(new TextDecoder().decode(r.data)).toBe(`hello-${i + 1}`);
        }
        // Cancel all 24 echo flows cleanly.
        for (let i = 1; i <= concurrentCount; i++) {
            tunnel.send({ type: 'rst', flowId: i, code: BrowserTunnelErrorCode.Cancelled });
        }

        // 4. Protected Clowdy daemon port and loopback relay port are denied without hurting the session.
        const daemonPort = f.h.daemon.info.port;
        const relayPort = Number(new URL(f.url).port);
        tunnel.send({ type: 'open', flowId: 100, host: '127.0.0.1', port: daemonPort });
        tunnel.send({ type: 'open', flowId: 101, host: 'localhost', port: daemonPort });
        tunnel.send({ type: 'open', flowId: 102, host: '127.0.0.1', port: relayPort });
        tunnel.send({ type: 'open', flowId: 103, host: '169.254.169.254', port: 80 });
        for (const id of [100, 101, 102, 103]) {
            const err = await tunnel.next(frame => frame.flowId === id);
            expect(err).toMatchObject({ type: 'open-err', code: BrowserTunnelErrorCode.Denied });
        }

        // 5. Half-close (EOF) works cleanly while unrelated flow stays open.
        tunnel.send({ type: 'open', flowId: 200, host: '127.0.0.1', port: previewPort });
        expect((await tunnel.next(frame => frame.flowId === 200)).type).toBe('open-ok');
        tunnel.send({ type: 'data', flowId: 200, data: new TextEncoder().encode('HALFCLOSE\npayload-eof') });
        tunnel.send({ type: 'eof', flowId: 200 });
        const halfReply = await tunnel.next(frame => frame.flowId === 200 && frame.type === 'data');
        expect(halfReply.type === 'data' && new TextDecoder().decode(halfReply.data)).toBe('HALF:payload-eof');
        expect((await tunnel.next(frame => frame.flowId === 200 && frame.type === 'eof')).type).toBe('eof');

        // 6. Slow-consumer per-flow backpressure & fairness:
        //    Flow 300 starts a 768 KiB download and stops sending CREDIT; Flow 301 must still complete immediately!
        tunnel.send({ type: 'open', flowId: 300, host: '127.0.0.1', port: previewPort });
        expect((await tunnel.next(frame => frame.flowId === 300)).type).toBe('open-ok');
        tunnel.send({ type: 'data', flowId: 300, data: new TextEncoder().encode('LARGE\n') });

        // Drain the initial 256 KiB window for Flow 300 WITHOUT granting any CREDIT back.
        const receivedChunks: Uint8Array[] = [];
        let receivedBytes = 0;
        while (receivedBytes < BROWSER_TUNNEL_FLOW_WINDOW) {
            const chunk = await tunnel.next(frame => frame.flowId === 300 && frame.type === 'data');
            if (chunk.type === 'data') {
                receivedChunks.push(chunk.data);
                receivedBytes += chunk.data.byteLength;
            }
        }
        expect(receivedBytes).toBe(BROWSER_TUNNEL_FLOW_WINDOW);

        // While Flow 300 is completely stalled at 0 credit, Flow 301 opens and echoes with zero starvation!
        tunnel.send({ type: 'open', flowId: 301, host: '127.0.0.1', port: previewPort });
        expect((await tunnel.next(frame => frame.flowId === 301)).type).toBe('open-ok');
        tunnel.send({ type: 'data', flowId: 301, data: new TextEncoder().encode('ECHO\nunblocked') });
        const fast = await tunnel.next(frame => frame.flowId === 301 && frame.type === 'data');
        expect(fast.type === 'data' && new TextDecoder().decode(fast.data)).toBe('unblocked');
        tunnel.send({ type: 'rst', flowId: 301, code: BrowserTunnelErrorCode.Cancelled });

        // Now grant credit for Flow 300 and verify the entire 768 KiB arrives intact with matching SHA-256.
        let unacked = receivedBytes;
        while (receivedBytes < largePayload.byteLength) {
            if (unacked > 0) {
                const grant = Math.min(unacked, BROWSER_TUNNEL_FLOW_WINDOW);
                tunnel.send({ type: 'credit', flowId: 300, bytes: grant });
                unacked -= grant;
            }
            const chunk = await tunnel.next(frame => frame.flowId === 300 && frame.type === 'data');
            if (chunk.type === 'data') {
                receivedChunks.push(chunk.data);
                receivedBytes += chunk.data.byteLength;
                unacked += chunk.data.byteLength;
            }
        }
        expect((await tunnel.next(frame => frame.flowId === 300 && frame.type === 'eof')).type).toBe('eof');
        const combined = Buffer.concat(receivedChunks.map(c => Buffer.from(c)));
        expect(combined.byteLength).toBe(largePayload.byteLength);
        expect(createHash('sha256').update(combined).digest('hex')).toBe(largeSha);

        // 7. Mixed-version legacy worker compatibility: a worker that does not advertise `browser-tunnel` still serves `health`,
        //    and the relay rejects `browser/tunnel` with 400.
        const legacyPairing = await f.store.db.write(tx => f.machines.createPairing(tx, f.client.principal));
        const legacyHost = await f.store.db.write(tx =>
            f.machines.pair(tx, {
                code: legacyPairing.code,
                machineKey: crypto.randomUUID(),
                name: 'Legacy Worker',
                platform: 'linux',
                arch: process.arch,
            })
        );
        await f.store.db.write(tx =>
            f.machines.update(tx, f.client.principal, legacyHost.machine.id, { controllerRequired: true }, false)
        );
        const legacyWs = new WebSocket(`${f.url.replace(/^http/, 'ws')}/v1/workspace-worker/connect`, {
            headers: {
                authorization: `Bearer ${legacyHost.credential.token}`,
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
            },
        } as never);
        cleanup.push(() => legacyWs.close());
        await new Promise<void>((resolve, reject) => {
            legacyWs.onmessage = event => {
                if (typeof event.data !== 'string') return;
                const msg = JSON.parse(event.data) as { type: string; id?: string };
                if (msg.type === 'bound') {
                    // Advertise only base operations (no browser-tunnel).
                    legacyWs.send(
                        JSON.stringify({
                            type: 'ready',
                            backendId: f.backendId,
                            machineId: legacyHost.machine.id,
                            operations: ['health', 'snapshot', 'interactive', 'workspace-command'],
                            workspaceRevision: 1,
                        })
                    );
                    resolve();
                } else if (msg.type === 'request' && msg.id) {
                    legacyWs.send(
                        JSON.stringify({
                            type: 'response',
                            id: msg.id,
                            backendId: f.backendId,
                            machineId: legacyHost.machine.id,
                            status: 200,
                            headers: { 'content-type': 'application/json' },
                        })
                    );
                    const payload = new TextEncoder().encode(JSON.stringify({ ok: true }));
                    const frame = new Uint8Array(36 + payload.length);
                    frame.set(new TextEncoder().encode(msg.id), 0);
                    frame.set(payload, 36);
                    legacyWs.send(frame);
                    legacyWs.send(
                        JSON.stringify({
                            type: 'end',
                            id: msg.id,
                            backendId: f.backendId,
                            machineId: legacyHost.machine.id,
                        })
                    );
                }
            };
            legacyWs.onerror = () => reject(new Error('legacy worker WS error'));
        });
        expect((await f.call(f.client.token, `/v1/machines/${legacyHost.machine.id}/daemon/v1/health`)).status).toBe(
            200
        );
        expect(await rawUpgradeStatus(f.url, legacyHost.machine.id, f.client.token)).toBe(400);

        // 8. Malformed binary frame closes that browser-tunnel session without disrupting the worker.
        const badTunnel = await openTunnelWs(f.url, f.machine.id, f.client.token);
        badTunnel.ws.send(new Uint8Array([99, 1, 0, 0, 0, 1])); // invalid version 99
        await badTunnel.closed;
        // Original tunnel is still alive!
        tunnel.send({ type: 'open', flowId: 400, host: '127.0.0.1', port: previewPort });
        expect((await tunnel.next(frame => frame.flowId === 400)).type).toBe('open-ok');
        tunnel.send({ type: 'rst', flowId: 400, code: BrowserTunnelErrorCode.Cancelled });
    });

    test('immediately terminates open flows on session revocation, worker generation replacement, and machine revocation', async () => {
        const f = await fixture();

        // Issue a second approved Desktop credential for Alice so we can revoke token 1 and continue testing with token 2.
        const alice2 = await f.store.db.write(async tx => {
            const issued = await f.store.issue(tx, { backendId: f.backendId, kind: 'client', userId: f.user.id });
            const trust = new BackendClientTrust(f.store);
            const cred1Id = await f.store.credentialId(tx, f.client.token);
            const cred2Id = await f.store.credentialId(tx, issued.token);
            const req = await trust.request(tx, f.user.id, cred2Id, { name: 'Alice Desktop 2' });
            const code = await trust.code(tx, f.user.id, cred1Id, req.id);
            expect(await trust.confirm(tx, f.user.id, cred2Id, req.id, code.code)).toBe(true);
            return issued.token;
        });

        let activeSockets = 0;
        const previewSockets = new Set<Socket>();
        const previewServer = createNetServer(socket => {
            activeSockets++;
            previewSockets.add(socket);
            socket.on('close', () => {
                activeSockets--;
                previewSockets.delete(socket);
            });
            socket.on('data', chunk => socket.write(chunk));
        });
        await new Promise<void>(resolve => previewServer.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => {
            for (const s of previewSockets) s.destroy();
            return new Promise<void>(resolve => previewServer.close(() => resolve()));
        });
        const previewPort = (previewServer.address() as { port: number }).port;

        // A. Session revocation closes the browser tunnel and destroys worker target TCP sockets immediately.
        const tunnel1 = await openTunnelWs(f.url, f.machine.id, f.client.token);
        tunnel1.send({ type: 'open', flowId: 1, host: '127.0.0.1', port: previewPort });
        expect((await tunnel1.next(frame => frame.flowId === 1)).type).toBe('open-ok');
        await waitFor(() => activeSockets === 1, 'target socket open');

        expect((await f.call(f.client.token, '/v1/session/revoke', 'POST')).status).toBe(200);
        await tunnel1.closed;
        await waitFor(() => activeSockets === 0, 'target socket closed on session revoke');
        expect(await rawUpgradeStatus(f.url, f.machine.id, f.client.token)).toBe(401);

        // B. Worker generation replacement (`BackendDaemonTunnel.open` replacing old peer) cuts off active flows immediately.
        const tunnel2 = await openTunnelWs(f.url, f.machine.id, alice2);
        tunnel2.send({ type: 'open', flowId: 1, host: '127.0.0.1', port: previewPort });
        expect((await tunnel2.next(frame => frame.flowId === 1)).type).toBe('open-ok');
        await waitFor(() => activeSockets === 1, 'target socket open on tunnel2');

        const workerStore = new WorkerStore(f.h.config.dataDir);
        const membership = workerStore.membership(f.backendId)!;
        workerStore.close();

        const replacementPeer = new WebSocket(`${f.url.replace(/^http/, 'ws')}/v1/workspace-worker/connect`, {
            headers: {
                authorization: `Bearer ${membership.token}`,
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
            },
        } as never);
        cleanup.push(() => replacementPeer.close());
        await tunnel2.closed;
        await waitFor(() => activeSockets === 0, 'target socket closed on worker replacement');
        replacementPeer.close();

        // Wait for the real daemon worker to reconnect, then verify machine revocation cuts off access with 404.
        await f.waitReady(alice2);
        const tunnel3 = await openTunnelWs(f.url, f.machine.id, alice2);
        tunnel3.send({ type: 'open', flowId: 1, host: '127.0.0.1', port: previewPort });
        expect((await tunnel3.next(frame => frame.flowId === 1)).type).toBe('open-ok');
        await waitFor(() => activeSockets === 1, 'target socket open on tunnel3');

        expect((await f.call(alice2, `/v1/machines/${f.machine.id}`, 'DELETE')).status).toBe(200);
        await tunnel3.closed;
        await waitFor(() => activeSockets === 0, 'target socket closed on machine revoke');
        expect(await rawUpgradeStatus(f.url, f.machine.id, alice2)).toBe(404);
    });
});
