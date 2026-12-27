import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { connect, createServer as createNetServer, Socket } from 'node:net';
import {
    BACKEND_PROTOCOL_VERSION,
    BROWSER_TUNNEL_OPERATION,
    BROWSER_TUNNEL_REST,
    BROWSER_TUNNEL_SUBPROTOCOL,
    BrowserTunnelErrorCode,
    type BrowserTunnelErrorCodeValue,
    encodeBrowserTunnelFrame,
    INTERACTIVE_SUBPROTOCOL,
} from '@clowdy/protocol';
import { type BrowserTunnelError, BrowserTunnelMux } from '@clowdy/protocol/browserTunnelMux';

import { BackendAuth } from '../src/backend/auth';
import { BackendClientTrust } from '../src/backend/clientTrust';
import { checkBrowserTunnelEndpoint, collectProtectedLoopbackPorts } from '../src/backend/worker/browserEgress';
import { type BrowserTunnelPolicyOptions, openBrowserTunnel } from '../src/backend/worker/browserTunnel';
import { WorkerStore } from '../src/backend/worker/store';
import { tunnelFrame, tunnelFrames } from '../src/backend/workspace/socket';
import { cleanup, closeFixtures, fixture } from './backend-workspace-fixture';
import { cleanTempDirs, tempDir, waitFor } from './helpers';

import type { Duplex } from 'node:stream';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

/** Reads to the end without closing the other half, which an async iterator would do. */
async function read(flow: Duplex): Promise<Buffer> {
    const chunks: Buffer[] = [];
    flow.on('data', chunk => chunks.push(chunk));
    await once(flow, 'end');
    return Buffer.concat(chunks);
}

async function failure(flow: Duplex): Promise<BrowserTunnelErrorCodeValue> {
    const [error] = (await once(flow, 'error')) as [BrowserTunnelError];
    return error.code;
}

async function listen(serve: (socket: Socket) => void): Promise<{ port: number; sockets: Set<Socket> }> {
    const sockets = new Set<Socket>();
    const server = createNetServer({ allowHalfOpen: true }, socket => {
        sockets.add(socket);
        socket.on('error', () => {});
        socket.once('close', () => sockets.delete(socket));
        serve(socket);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => {
        for (const socket of sockets) socket.destroy();
        return new Promise<void>(resolve => server.close(() => resolve()));
    });
    return { port: (server.address() as { port: number }).port, sockets };
}

/** The worker side alone, with a client on the other end of its two streams. */
function workerTunnel(options: BrowserTunnelPolicyOptions = {}) {
    const store = new WorkerStore(tempDir('browser-tunnel-'));
    const abort = new AbortController();
    let input!: ReadableStreamDefaultController<Uint8Array>;
    const response = openBrowserTunnel(
        store,
        new ReadableStream<Uint8Array>({
            start: controller => {
                input = controller;
            },
        }),
        abort.signal,
        options
    );
    const client = new BrowserTunnelMux(
        { send: frame => input.enqueue(tunnelFrame(frame)), ready: () => true },
        {
            violation: reason => {
                throw new Error(reason);
            },
        }
    );
    const ended = (async () => {
        for await (const raw of tunnelFrames(response.body!)) client.receive(raw as Uint8Array);
    })();
    cleanup.push(async () => {
        abort.abort();
        await ended;
        store.close();
    });
    return { client, abort, ended };
}

async function openTunnelWs(url: string, machineId: string, token: string) {
    const wsUrl = `${url.replace(/^http/, 'ws')}/v1/machines/${machineId}/daemon/v1/${BROWSER_TUNNEL_REST}`;
    const ws = new WebSocket(wsUrl, {
        protocols: [BROWSER_TUNNEL_SUBPROTOCOL],
        headers: {
            authorization: `Bearer ${token}`,
            'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
        },
    } as never);
    ws.binaryType = 'arraybuffer';
    const mux = new BrowserTunnelMux(
        { send: frame => ws.send(frame), ready: () => true },
        { violation: () => ws.close() }
    );
    ws.onmessage = event => mux.receive(new Uint8Array(event.data as ArrayBuffer));
    const closed = new Promise<void>(resolve => {
        ws.onclose = () => {
            mux.close();
            resolve();
        };
    });
    await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error('Browser tunnel open failed'));
    });
    cleanup.push(() => ws.close());
    return { ws, mux, closed };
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

    test('resolves a name once, dials that address, and refuses a name with any forbidden record', async () => {
        const lookups: string[] = [];
        const dialed: unknown[] = [];
        const { client } = workerTunnel({
            protectedLoopbackPorts: () => [43111],
            lookup: async host => {
                lookups.push(host);
                if (host === 'rebind-imds.test')
                    return [
                        { address: '93.184.216.34', family: 4 },
                        { address: '169.254.169.254', family: 4 },
                    ];
                if (host === 'rebind-daemon.test') return [{ address: '::ffff:127.0.0.1', family: 6 }];
                if (host === 'pin-once.test') return [{ address: '127.0.0.1', family: 4 }];
                throw new Error('ENOTFOUND');
            },
            connect: options => {
                dialed.push(options);
                const socket = new Socket();
                queueMicrotask(() => socket.destroy(new Error('ECONNREFUSED')));
                return socket;
            },
        });
        const codes = await Promise.all(
            [
                ['rebind-imds.test', 80],
                ['rebind-daemon.test', 43111],
                ['metadata.google.internal', 80],
                ['pin-once.test', 3000],
                ['unknown.test', 80],
            ].map(([host, port]) => failure(client.open(host as string, port as number)))
        );
        const { Denied, Unreachable } = BrowserTunnelErrorCode;
        expect(codes).toEqual([Denied, Denied, Denied, Unreachable, Unreachable]);
        expect(dialed).toEqual([{ host: '127.0.0.1', port: 3000, family: 4, allowHalfOpen: true }]);
        expect(lookups).not.toContain('metadata.google.internal');
    });

    test('gives up on a silent lookup, tries the next address, and checks the ports again right before dialing', async () => {
        const site = await listen(socket => socket.end('ok'));
        let connections = 0;
        const own = await listen(() => connections++);
        let ownPort: number | undefined;
        const { client } = workerTunnel({
            connectTimeoutMs: 240,
            protectedLoopbackPorts: () => (ownPort === undefined ? [] : [ownPort]),
            lookup: async host => {
                if (host === 'silent.test') return new Promise(() => {});
                if (host === 'late-listener.test') setTimeout(() => (ownPort = own.port), 20);
                return [
                    { address: '198.51.100.1', family: 4 },
                    { address: '127.0.0.1', family: 4 },
                ];
            },
            // The first address swallows packets.
            connect: options => (options.host === '198.51.100.1' ? new Socket() : connect(options)),
        });
        const silent = failure(client.open('silent.test', 80));
        const late = failure(client.open('late-listener.test', own.port));
        expect((await read(client.open('two-addresses.test', site.port))).toString()).toBe('ok');
        expect(await late).toBe(BrowserTunnelErrorCode.Denied);
        expect(connections).toBe(0);
        expect(await silent).toBe(BrowserTunnelErrorCode.Timeout);
    });

    test('counts lookups the system has not answered after their flows are gone', async () => {
        const site = await listen(socket => socket.end('ok'));
        const answers: ((found: { address: string; family: 4 | 6 }[]) => void)[] = [];
        const { client } = workerTunnel({ lookup: () => new Promise(resolve => answers.push(resolve)) });
        for (let i = 0; i < 64; i++) client.open(`slow-${i}.test`, 80).destroy();
        await waitFor(() => answers.length === 64, 'every lookup started');
        expect(await failure(client.open('one-more.test', 80))).toBe(BrowserTunnelErrorCode.LimitExceeded);
        expect((await read(client.open('127.0.0.1', site.port))).toString()).toBe('ok');
        answers[0]!([{ address: '127.0.0.1', family: 4 }]);
        await Bun.sleep(0);
        const flow = client.open('fresh.test', site.port);
        await waitFor(() => answers.length === 65, 'a lookup after one was answered');
        answers[64]!([{ address: '127.0.0.1', family: 4 }]);
        expect((await read(flow)).toString()).toBe('ok');
    });

    test('delivers a whole upload to a site that answered and closed its half first', async () => {
        const body = Buffer.from(Uint8Array.from({ length: 700_000 }, (_, i) => (i * 17 + (i >> 8)) & 255));
        const received = Promise.withResolvers<Buffer>();
        const site = await listen(socket => {
            socket.end('done');
            void read(socket).then(received.resolve);
        });
        const { client } = workerTunnel();
        const flow = client.open('127.0.0.1', site.port);
        expect((await read(flow)).toString()).toBe('done');
        flow.end(body);
        expect((await received.promise).equals(body)).toBe(true);
        await waitFor(() => site.sockets.size === 0 && client.size === 0, 'nothing left open');
    });

    test('closes the connection of a dropped flow, and of every flow when the tunnel ends', async () => {
        const site = await listen(socket => socket.on('data', () => {}));
        const { client, abort } = workerTunnel();
        const dropped = client.open('127.0.0.1', site.port);
        client.open('127.0.0.1', site.port);
        await waitFor(() => site.sockets.size === 2, 'both connected');
        const closed = () => [...site.sockets].filter(socket => !socket.readableEnded).length;
        dropped.destroy();
        await waitFor(() => closed() === 1, 'one connection left');
        abort.abort();
        await waitFor(() => closed() === 0, 'no connection left');
    });

    test('ends a client that opens flows and never reads the answers', async () => {
        const store = new WorkerStore(tempDir('browser-tunnel-flood-'));
        cleanup.push(() => store.close());
        let input!: ReadableStreamDefaultController<Uint8Array>;
        const response = openBrowserTunnel(
            store,
            new ReadableStream<Uint8Array>({
                start: controller => {
                    input = controller;
                },
            }),
            new AbortController().signal,
            { maxFlows: 0 }
        );
        const open = (flowId: number) =>
            tunnelFrame(encodeBrowserTunnelFrame({ type: 'open', flowId, host: '127.0.0.1', port: 80 }));
        for (let id = 1; id <= 100_000; id++) input.enqueue(open(id));
        input.close();
        let refusals = 0;
        await Bun.sleep(100);
        for await (const _ of tunnelFrames(response.body!)) refusals++;
        expect(refusals).toBeGreaterThan(0);
        expect(refusals).toBeLessThan(100_000);
    });
});

describe('Cloud browser tunnel end-to-end over disposable relay and enrolled worker', () => {
    test('multiplexes 24 concurrent flows on one WS alongside ordinary workspace traffic, enforces admission/policy, backpressure, half-close, and legacy negotiation', async () => {
        const f = await fixture();

        const large = Buffer.from(Uint8Array.from({ length: 3_000_000 }, (_, i) => (i * 29 + (i >> 8)) & 255));
        // Answers a line: ECHO repeats what follows, LARGE sends a file, UPLOAD tells how much came until the end.
        const preview = await listen(socket => {
            socket.once('data', chunk => {
                const line = chunk.toString();
                if (line.startsWith('ECHO ')) {
                    socket.write(line.slice(5));
                    socket.pipe(socket);
                } else if (line === 'LARGE') socket.end(large);
                else void read(socket).then(rest => socket.end(`${rest.length + chunk.length}`));
            });
        });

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

        // 3. One socket carries more flows than one member may have streams, next to ordinary workspace traffic.
        const { mux } = await openTunnelWs(f.url, f.machine.id, f.client.token);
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

        const echo = async (text: string) => {
            const flow = mux.open('127.0.0.1', preview.port);
            flow.write(`ECHO ${text}`);
            const [reply] = await once(flow, 'data');
            flow.destroy();
            return String(reply);
        };
        const names = Array.from({ length: 24 }, (_, i) => `hello-${i}`);
        const [replies, healthDuring, snapDuring] = await Promise.all([
            Promise.all(names.map(echo)),
            f.remote(f.client.token, 'health'),
            f.remote(f.client.token, 'snapshot'),
        ]);
        expect([healthDuring.status, snapDuring.status]).toEqual([200, 200]);
        expect(replies).toEqual(names);

        // 4. Clowdy's own ports are denied without hurting the session.
        const relayPort = Number(new URL(f.url).port);
        const denied = await Promise.all([
            failure(mux.open('127.0.0.1', f.h.daemon.info.port)),
            failure(mux.open('localhost', f.h.daemon.info.port)),
            failure(mux.open('127.0.0.1', relayPort)),
            failure(mux.open('169.254.169.254', 80)),
        ]);
        expect(denied.every(code => code === BrowserTunnelErrorCode.Denied)).toBe(true);

        // 5. A download nobody reads yet does not hold the others, and arrives whole once it is read.
        const download = mux.open('127.0.0.1', preview.port);
        download.write('LARGE');
        await once(download, 'readable');
        expect(await echo('unblocked')).toBe('unblocked');
        expect((await read(download)).equals(large)).toBe(true);

        // 6. An upload past every window arrives whole and is answered after its end.
        const upload = mux.open('127.0.0.1', preview.port);
        upload.end(large);
        expect((await read(upload)).toString()).toBe(`${large.length}`);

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
        const bad = await openTunnelWs(f.url, f.machine.id, f.client.token);
        bad.ws.send(new Uint8Array([99, 1, 0, 0, 0, 1])); // invalid version 99
        await bad.closed;
        expect(await echo('still here')).toBe('still here');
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

        const { port: previewPort, sockets } = await listen(socket => socket.pipe(socket));

        // A. Session revocation closes the browser tunnel and destroys worker target TCP sockets immediately.
        const tunnel1 = await openTunnelWs(f.url, f.machine.id, f.client.token);
        tunnel1.mux.open('127.0.0.1', previewPort);
        await waitFor(() => sockets.size === 1, 'target socket open');

        expect((await f.call(f.client.token, '/v1/session/revoke', 'POST')).status).toBe(200);
        await tunnel1.closed;
        await waitFor(() => sockets.size === 0, 'target socket closed on session revoke');
        expect(await rawUpgradeStatus(f.url, f.machine.id, f.client.token)).toBe(401);

        // B. Worker generation replacement (`BackendDaemonTunnel.open` replacing old peer) cuts off active flows immediately.
        const tunnel2 = await openTunnelWs(f.url, f.machine.id, alice2);
        tunnel2.mux.open('127.0.0.1', previewPort);
        await waitFor(() => sockets.size === 1, 'target socket open on tunnel2');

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
        await waitFor(() => sockets.size === 0, 'target socket closed on worker replacement');
        replacementPeer.close();

        // Wait for the real daemon worker to reconnect, then verify machine revocation cuts off access with 404.
        await f.waitReady(alice2);
        const tunnel3 = await openTunnelWs(f.url, f.machine.id, alice2);
        tunnel3.mux.open('127.0.0.1', previewPort);
        await waitFor(() => sockets.size === 1, 'target socket open on tunnel3');

        expect((await f.call(alice2, `/v1/machines/${f.machine.id}`, 'DELETE')).status).toBe(200);
        await tunnel3.closed;
        await waitFor(() => sockets.size === 0, 'target socket closed on machine revoke');
        expect(await rawUpgradeStatus(f.url, f.machine.id, alice2)).toBe(404);
    });
});
