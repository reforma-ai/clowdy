import { afterAll, afterEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { type BackendWorkspaceRoute, INTERACTIVE_HIGH_WATER_BYTES, INTERACTIVE_VERSION } from '@clowdy/protocol';

import { BackendAuth } from '../src/backend/auth';
import { workerStoreFor } from '../src/backend/client';
import { ReconnectDelay } from '../src/backend/worker/reconnectDelay';
import { createWorkerTunnelHandler } from '../src/backend/worker/tunnel';
import { connectWorkspace } from '../src/backend/worker/workspace';
import { DEVICE_RETURN_MS, DeviceReturns } from '../src/backend/workspace/deviceReturns';
import { tunnelFrame, tunnelFrames } from '../src/backend/workspace/socket';
import { BackendDaemonTunnel } from '../src/backend/workspace/tunnel';
import { decodeChunk, encodeChunk, MAX_ACTOR_REQUESTS } from '../src/backend/workspace/wire';
import { closeFixtures, fixture } from './backend-workspace-fixture';
import { openFolder } from './fs-helpers';
import { cleanTempDirs, latch, waitFor } from './helpers';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

test('worker openInteractiveTunnel bounds buffering at 1 MiB for a stalled reader and resumes via pull/drain', async () => {
    const f = await fixture();
    const ws = workerStoreFor(f.h.daemon.services.config.dataDir);
    const membership = ws.membership(f.backendId)!;

    const payload = 'x'.repeat(300 * 1024);
    let dispatched = 0;
    const handler = createWorkerTunnelHandler(f.h.daemon.services, ws, async () => {
        dispatched++;
        return Response.json({ payload });
    });

    let inputController!: ReadableStreamDefaultController<Uint8Array>;
    const input = new ReadableStream<Uint8Array>({
        start(c) {
            inputController = c;
        },
    });
    const abort = new AbortController();
    const route: BackendWorkspaceRoute = {
        operation: 'interactive',
        transport: 'websocket',
        method: 'GET',
        target: '/v1/interactive',
    };

    const response = await handler(route, {
        headers: {},
        body: input,
        signal: abort.signal,
        membership,
        actor: { userId: f.user.id, owner: true, spaceIds: [f.space.id] },
    });
    expect(response.status).toBe(200);
    expect(response.body).not.toBeNull();

    try {
        // Send 20 background requests (~6 MiB of responses total) while the output reader is completely stalled.
        for (let i = 0; i < 20; i++) {
            inputController.enqueue(
                tunnelFrame(
                    JSON.stringify({
                        v: INTERACTIVE_VERSION,
                        type: 'request',
                        id: `req-${i}`,
                        lane: 'background',
                        method: 'GET',
                        path: '/v1/snapshot',
                    })
                )
            );
        }

        // Wait briefly for in-flight background permits (4) to enqueue their responses (~1.2 MiB).
        await waitFor(() => dispatched >= 1, 'initial interactive dispatch');
        await Bun.sleep(40);

        // With 1 MiB high-water + 512 KiB background headroom, the stalled worker must NOT buffer all 20 (~6 MiB).
        expect(dispatched).toBeLessThanOrEqual(6);
        const pausedCount = dispatched;

        // Now start draining the output stream; pull() drives session.drain() and all 20 responses complete.
        const responses: string[] = [];
        const drainTask = (async () => {
            for await (const frame of tunnelFrames(response.body!)) {
                if (typeof frame !== 'string') continue;
                const parsed = JSON.parse(frame) as { type: string; id?: string };
                if (parsed.type === 'response' && parsed.id) {
                    responses.push(parsed.id);
                    if (responses.length === 20) break;
                }
            }
        })();

        await waitFor(() => responses.length === 20, 'all 20 responses drained after pull/drain');
        expect(dispatched).toBe(20);
        expect(pausedCount).toBeLessThan(20);
        abort.abort();
        await drainTask.catch(() => undefined);
    } finally {
        abort.abort();
        try {
            inputController.close();
        } catch {
            // Already closed.
        }
    }
});

test('TunnelRequestProxy streams >1 MiB upload and download without a db.write per 64 KiB chunk and cancels promptly on revocation', async () => {
    const f = await fixture();
    const shared = openFolder(f.h, { 'seed.txt': 'ok' });
    const writeSpy = spyOn(f.store.db, 'write');

    try {
        // 1.5 MiB payload -> 24 chunks of 64 KiB each.
        const payloadSize = 1536 * 1024;
        const payload = 'A'.repeat(payloadSize);
        const path = `projects/${shared.project.id}/fs/file?folderId=${shared.folderId}&path=big.txt`;

        writeSpy.mockClear();
        const uploaded = await f.remote(f.client.token, path, 'PUT', { body: payload });
        expect(uploaded.status).toBe(200);
        const uploadWrites = writeSpy.mock.calls.length;
        // Authorize + begin + respond (plus at most a couple sweeps) — nowhere near 24 per-chunk db.writes.
        expect(uploadWrites).toBeLessThanOrEqual(8);

        writeSpy.mockClear();
        const downloaded = await f.remote(f.client.token, path, 'GET');
        expect(downloaded.status).toBe(200);
        const text = await downloaded.text();
        expect(text.length).toBe(payloadSize);
        expect(text).toBe(payload);
        const downloadWrites = writeSpy.mock.calls.length;
        // Authorize + begin + respond — nowhere near 48 per-chunk db.writes.
        expect(downloadWrites).toBeLessThanOrEqual(8);

        // Open an active SSE stream, then revoke the client session; the stream must terminate promptly.
        const events = await f.remote(f.client.token, 'events', 'GET');
        expect(events.status).toBe(200);
        const reader = events.body!.getReader();
        const revoked = await f.call(f.client.token, '/v1/session/revoke', 'POST');
        expect(revoked.status).toBe(200);

        const ended = await Promise.race([
            (async () => {
                try {
                    while (!(await reader.read()).done) {
                        // Drain until stream closes or errors.
                    }
                    return true;
                } catch {
                    return true;
                }
            })(),
            Bun.sleep(2000).then(() => false),
        ]);
        expect(ended).toBe(true);
    } finally {
        writeSpy.mockRestore();
    }
});

test('TunnelRequestProxy returns unified DaemonErrorEnvelope on pre-response worker error', async () => {
    const f = await fixture();
    const workerToken = workerStoreFor(f.h.daemon.services.config.dataDir).membership(f.backendId)!.token;
    const tunnel = new BackendDaemonTunnel(f.store, f.machines);
    try {
        const sent: string[] = [];
        const peer = {
            data: { workspaceToken: workerToken, machineId: f.machine.id, ready: false },
            send(frame: string | Uint8Array) {
                if (typeof frame === 'string') sent.push(frame);
                return typeof frame === 'string' ? frame.length : frame.byteLength;
            },
            close() {},
        } as unknown as Parameters<BackendDaemonTunnel['open']>[0];
        tunnel.open(peer);
        tunnel.message(
            peer,
            JSON.stringify({
                type: 'ready',
                backendId: f.backendId,
                machineId: f.machine.id,
                operations: ['snapshot'],
            })
        );
        await waitFor(() => peer.data.ready, 'tunnel ready');

        const reqPromise = tunnel.request(
            f.client.token,
            f.machine.id,
            new Request('http://127.0.0.1/v1/snapshot'),
            'snapshot',
            '',
            () => {}
        );
        await waitFor(() => sent.some(m => JSON.parse(m).type === 'request'), 'request forwarded');
        const reqMsg = sent.map(m => JSON.parse(m)).find(m => m.type === 'request') as { id: string };
        tunnel.message(peer, JSON.stringify({ type: 'error', id: reqMsg.id }));

        const response = await reqPromise;
        expect(response.status).toBe(502);
        expect(await response.json()).toEqual({
            ok: false,
            error: {
                code: 'unavailable',
                message: 'The machine could not complete the request',
            },
        });
    } finally {
        tunnel.stop();
    }
});

test('a JSON answer of a device is compressed for a client that takes it, and only then', async () => {
    const f = await fixture();
    const project = f.h.openRepo();
    const read = (encoding: string) =>
        f.remote(f.client.token, `projects/${project.id}/snapshot`, 'GET', {
            headers: { 'accept-encoding': encoding },
            decompress: false,
        } as RequestInit);
    const plain = await read('identity');
    expect(plain.headers.get('content-encoding')).toBeNull();
    const packed = await read('gzip, br');
    expect(packed.headers.get('content-encoding')).toBe('gzip');
    expect(packed.headers.get('vary')).toBe('Accept-Encoding');
    const text = new TextDecoder().decode(Bun.gunzipSync(await packed.arrayBuffer()));
    expect(JSON.parse(text)).toEqual(await plain.json());
    // Admitted on the whole way to the device, which does not have the run.
    expect((await f.remote(f.client.token, 'runs/run_nope/child-results')).status).toBe(404);
});

test('INTERACTIVE_HIGH_WATER_BYTES constant is 1 MiB', () => {
    expect(INTERACTIVE_HIGH_WATER_BYTES).toBe(1024 * 1024);
});

test('TunnelRequestProxy cancels worker request and errors stream when revocation trips inside pull()', async () => {
    const f = await fixture();
    const workerToken = workerStoreFor(f.h.daemon.services.config.dataDir).membership(f.backendId)!.token;
    const tunnel = new BackendDaemonTunnel(f.store, f.machines);
    try {
        const sent: string[] = [];
        const peer = {
            data: { workspaceToken: workerToken, machineId: f.machine.id, ready: false },
            send(frame: string | Uint8Array) {
                if (typeof frame === 'string') sent.push(frame);
                return typeof frame === 'string' ? frame.length : frame.byteLength;
            },
            close() {},
        } as unknown as Parameters<BackendDaemonTunnel['open']>[0];
        tunnel.open(peer);
        tunnel.message(
            peer,
            JSON.stringify({
                type: 'ready',
                backendId: f.backendId,
                machineId: f.machine.id,
                operations: ['fs-read'],
            })
        );
        await waitFor(() => peer.data.ready, 'tunnel ready');

        const reqPromise = tunnel.request(
            f.client.token,
            f.machine.id,
            new Request('http://127.0.0.1/v1/projects/prj_1/fs/file?folderId=fld_1&path=a.txt'),
            'projects/prj_1/fs/file',
            '?folderId=fld_1&path=a.txt',
            () => {}
        );
        await waitFor(() => sent.some(m => JSON.parse(m).type === 'request'), 'request forwarded');
        const reqMsg = sent.map(m => JSON.parse(m)).find(m => m.type === 'request') as { id: string };

        tunnel.message(
            peer,
            JSON.stringify({
                type: 'response',
                id: reqMsg.id,
                status: 200,
                headers: { 'content-type': 'application/octet-stream' },
            })
        );
        const response = await reqPromise;
        const reader = response.body!.getReader();

        // Fill the outer stream's 256 KiB highWaterMark (4 x 64 KiB) plus 1 extra 64 KiB chunk buffered
        // in the inner CreditedStream while the session is valid, so pull() hits ensureContextFresh() on chunk 5.
        const chunk = new Uint8Array(64 * 1024).fill(65);
        for (let i = 0; i < 5; i++) {
            tunnel.message(peer, Buffer.from(encodeChunk(reqMsg.id, chunk)));
        }
        await waitFor(
            () => sent.some(raw => JSON.parse(raw).type === 'credit'),
            'initial download chunks enqueued and credited'
        );

        // Revoke the client token and clear cached validation without sweeping, so the next pull() fails ensureContextFresh().
        const auth = new BackendAuth(f.store);
        await f.store.db.write(tx => auth.revokeToken(tx, f.user.id, f.client.token));
        tunnel.invalidateValidationCache();

        // Draining the already-enqueued chunks triggers pull() for chunk 5, which must fail and send cancel to the worker.
        let threw = false;
        try {
            for (;;) {
                const next = await reader.read();
                if (next.done) break;
            }
        } catch {
            threw = true;
        }
        expect(threw).toBe(true);
        await waitFor(
            () =>
                sent.some(raw => {
                    const parsed = JSON.parse(raw) as { type?: string; id?: string };
                    return parsed.type === 'cancel' && parsed.id === reqMsg.id;
                }),
            'worker notified with cancel frame on mid-stream pull revocation'
        );
    } finally {
        tunnel.stop();
    }
});

test('BackendDaemonTunnel.sweep() coalesces concurrent mutations into an immediate follow-up sweep', async () => {
    const f = await fixture();
    const workerToken = workerStoreFor(f.h.daemon.services.config.dataDir).membership(f.backendId)!.token;
    const tunnel = new BackendDaemonTunnel(f.store, f.machines);
    const gate = latch();
    let sweepReads = 0;
    const originalRead = f.store.db.read.bind(f.store.db);

    try {
        const sent: string[] = [];
        const peer = {
            data: { workspaceToken: workerToken, machineId: f.machine.id, ready: false },
            send(frame: string | Uint8Array) {
                if (typeof frame === 'string') sent.push(frame);
                return typeof frame === 'string' ? frame.length : frame.byteLength;
            },
            close() {},
        } as unknown as Parameters<BackendDaemonTunnel['open']>[0];
        tunnel.open(peer);
        tunnel.message(
            peer,
            JSON.stringify({
                type: 'ready',
                backendId: f.backendId,
                machineId: f.machine.id,
                operations: ['events'],
            })
        );
        await waitFor(() => peer.data.ready, 'tunnel ready');

        const reqPromise = tunnel.request(
            f.client.token,
            f.machine.id,
            new Request('http://127.0.0.1/v1/events'),
            'events',
            '',
            () => {}
        );
        await waitFor(() => sent.some(m => JSON.parse(m).type === 'request'), 'events request forwarded');
        const reqMsg = sent.map(m => JSON.parse(m)).find(m => m.type === 'request') as { id: string };
        tunnel.message(
            peer,
            JSON.stringify({
                type: 'response',
                id: reqMsg.id,
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
            })
        );
        await reqPromise;

        // A sweep reads the device's own token, then the access of the stream. Pause the first one after both, so revocation sweeps queue up mid-flight.
        let gateSweep = true;
        const readSpy = spyOn(f.store.db, 'read').mockImplementation(async fn => {
            if (gateSweep) {
                sweepReads++;
                if (sweepReads === 2) {
                    const result = await originalRead(fn);
                    await gate.wait();
                    return result;
                }
            }
            return originalRead(fn);
        });

        try {
            const firstSweep = tunnel.sweep();
            await waitFor(() => sweepReads === 2, 'first sweep paused mid-flight');

            // Revoke the session mid-sweep (bypassing the gate) and request two overlapping sweeps.
            gateSweep = false;
            const auth = new BackendAuth(f.store);
            await f.store.db.write(tx => auth.revokeToken(tx, f.user.id, f.client.token));
            gateSweep = true;

            const queued1 = tunnel.sweep();
            const queued2 = tunnel.sweep();
            expect(queued1).toBe(firstSweep);
            expect(queued2).toBe(firstSweep);

            // Release the first sweep; the coalesced follow-up sweep must run immediately and cancel the stream.
            gate.release();
            await firstSweep;

            expect(sweepReads).toBe(4);
            expect(
                sent.some(raw => {
                    const parsed = JSON.parse(raw) as { type?: string; id?: string };
                    return parsed.type === 'cancel' && parsed.id === reqMsg.id;
                })
            ).toBe(true);
        } finally {
            gate.release();
            readSpy.mockRestore();
        }
    } finally {
        tunnel.stop();
    }
});

test('openInteractiveTunnel closes InteractiveSession when the output ReadableStream is canceled directly', async () => {
    const f = await fixture();
    const ws = workerStoreFor(f.h.daemon.services.config.dataDir);
    const membership = ws.membership(f.backendId)!;

    let dispatchedSignal: AbortSignal | undefined;
    const handler = createWorkerTunnelHandler(f.h.daemon.services, ws, async request => {
        dispatchedSignal = request.signal;
        return new Promise<Response>((_resolve, reject) => {
            request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
        });
    });

    let inputController!: ReadableStreamDefaultController<Uint8Array>;
    const input = new ReadableStream<Uint8Array>({
        start(c) {
            inputController = c;
        },
    });
    const abort = new AbortController();
    const route: BackendWorkspaceRoute = {
        operation: 'interactive',
        transport: 'websocket',
        method: 'GET',
        target: '/v1/interactive',
    };

    const response = await handler(route, {
        headers: {},
        body: input,
        signal: abort.signal,
        membership,
        actor: { userId: f.user.id, owner: true, spaceIds: [f.space.id] },
    });
    expect(response.status).toBe(200);

    try {
        inputController.enqueue(
            tunnelFrame(
                JSON.stringify({
                    v: INTERACTIVE_VERSION,
                    type: 'request',
                    id: 'req-cancel-1',
                    lane: 'interactive',
                    method: 'GET',
                    path: '/v1/snapshot',
                })
            )
        );
        await waitFor(() => dispatchedSignal !== undefined, 'interactive request dispatched');
        expect(dispatchedSignal!.aborted).toBe(false);

        await response.body!.cancel();
        expect(dispatchedSignal!.aborted).toBe(true);
    } finally {
        abort.abort();
        try {
            inputController.close();
        } catch {
            // Already closed.
        }
    }
});

test('connectWorkspace returns a JSON daemonFailureEnvelope body on 403 ownerOnly refusal', async () => {
    const requestId = crypto.randomUUID();
    const backendId = 'bnd_test';
    const machineId = 'mch_test';
    let responseFrame: { status?: number; headers?: Record<string, string> } | undefined;
    const bodyChunks: Uint8Array[] = [];
    let ended = false;

    const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(request, srv) {
            if (srv.upgrade(request)) return;
            return new Response('nope', { status: 404 });
        },
        websocket: {
            open(ws) {
                ws.send(JSON.stringify({ type: 'bound', backendId, machineId, operations: ['server-update-get'] }));
            },
            message(ws, raw) {
                if (typeof raw === 'string') {
                    const msg = JSON.parse(raw) as Record<string, unknown>;
                    if (msg.type === 'ready') {
                        ws.send(
                            JSON.stringify({
                                type: 'request',
                                id: requestId,
                                backendId,
                                machineId,
                                operation: 'server-update-get',
                                method: 'GET',
                                target: '/v1/server-update',
                                transport: 'http',
                                headers: {},
                                body: false,
                                actor: { userId: 'usr_member', owner: false, spaceIds: [] },
                            })
                        );
                    } else if (msg.type === 'response' && msg.id === requestId) {
                        responseFrame = msg as { status?: number; headers?: Record<string, string> };
                    } else if (msg.type === 'end' && msg.id === requestId) {
                        ended = true;
                    }
                    return;
                }
                const chunk = decodeChunk(new Uint8Array(raw));
                if (chunk && chunk.id === requestId) bodyChunks.push(chunk.payload);
            },
        },
    });

    const disconnect = connectWorkspace(
        {
            backendId,
            url: `http://127.0.0.1:${server.port}`,
            machineId,
            token: 'worker-token',
            ca: null,
            createdAt: Date.now(),
        },
        async () => {
            throw new Error('local fetch should not run for refused ownerOnly route');
        }
    );

    try {
        await waitFor(() => ended, '403 ownerOnly response completed');
        expect(responseFrame?.status).toBe(403);
        expect(responseFrame?.headers?.['content-type']).toContain('application/json');
        const body = JSON.parse(Buffer.concat(bodyChunks).toString('utf8'));
        expect(body).toEqual({
            ok: false,
            error: {
                code: 'unauthorized',
                message: 'Only the machine owner can access this endpoint',
            },
        });
    } finally {
        disconnect();
        await server.stop(true);
    }
});

/** A tunnel of its own with a device the test connects by hand. */
async function handTunnel() {
    const f = await fixture();
    const workspaceToken = workerStoreFor(f.h.daemon.services.config.dataDir).membership(f.backendId)!.token;
    const tunnel = new BackendDaemonTunnel(f.store, f.machines);
    const connect = async () => {
        const sent: { type: string }[] = [];
        const peer = {
            data: { workspaceToken, machineId: f.machine.id, ready: false },
            send(frame: string | Uint8Array) {
                if (typeof frame === 'string') sent.push(JSON.parse(frame));
                return frame.length;
            },
            close() {},
        } as unknown as Parameters<BackendDaemonTunnel['open']>[0];
        tunnel.open(peer);
        const { backendId, machine } = f;
        tunnel.message(
            peer,
            JSON.stringify({ type: 'ready', backendId, machineId: machine.id, operations: ['events', 'interactive'] })
        );
        await waitFor(() => peer.data.ready, 'the device');
        return { peer, asked: () => sent.some(message => message.type === 'request') };
    };
    const ask = (path = 'events', signal?: AbortSignal) => {
        const answer = tunnel.request(
            f.client.token,
            f.machine.id,
            new Request(`http://127.0.0.1/v1/${path}`, { signal }),
            path,
            '',
            () => {}
        );
        const outcome = answer.then(
            () => 'answered',
            error => String(error.message)
        );
        return { outcome };
    };
    return { tunnel, connect, ask };
}

test('a request for a device that just left waits for it, and goes out the moment it is back', async () => {
    const { tunnel, connect, ask } = await handTunnel();
    try {
        const first = await connect();
        tunnel.close(first.peer);

        const { outcome } = ask();
        // Neither a client's question about a refused socket nor a desktop's optional reservation waits.
        expect(await ask('interactive').outcome).toBe('The machine is offline');
        expect(await ask('browser/remote-turn').outcome).toBe('The machine is offline');
        expect(await Promise.race([outcome, Bun.sleep(100).then(() => 'waiting')])).toBe('waiting');

        const second = await connect();
        await waitFor(second.asked, 'the request on the new connection');
    } finally {
        tunnel.stop();
    }
});

test('a request waits for a device no longer than its return may take, and ends with its caller or the backend', async () => {
    const { tunnel, connect, ask } = await handTunnel();
    try {
        const { peer } = await connect();
        tunnel.close(peer);
        const caller = new AbortController();
        const left = ask('events', caller.signal);
        const stopped = ask();
        await Bun.sleep(50);
        caller.abort();
        expect(await left.outcome).toBe('The machine is offline');

        setSystemTime(new Date(Date.now() + DEVICE_RETURN_MS));
        expect(await ask().outcome).toBe('The machine is offline');
        setSystemTime();

        tunnel.stop();
        expect(await stopped.outcome).toBe('The machine is offline');
    } finally {
        setSystemTime();
        tunnel.stop();
    }
});

test('one person keeps no more requests waiting for a device than it would take from them', async () => {
    const returns = new DeviceReturns();
    const signal = new AbortController().signal;
    const state = (wait: Promise<void>) =>
        Promise.race([wait.then(() => 'went on'), Bun.sleep(5).then(() => 'waiting')]);
    const waits = Array.from({ length: MAX_ACTOR_REQUESTS }, () => returns.wait('mch', 'usr', signal));
    expect(await state(returns.wait('mch', 'usr', signal))).toBe('went on');
    expect(await state(returns.wait('mch', 'other', signal))).toBe('waiting');
    returns.settle('mch');
    await Promise.all(waits);
    const other = returns.wait('mch', 'usr', signal);
    expect(await state(other)).toBe('waiting');
    returns.stop();
    await other;
});

test('a lost backend is tried again quickly at first, then less and less often', () => {
    const delay = new ReconnectDelay(500, 3000);
    expect(Array.from({ length: 8 }, () => delay.next())).toEqual([500, 500, 500, 500, 1000, 2000, 3000, 3000]);
    delay.reset();
    expect(delay.next()).toBe(500);
});
