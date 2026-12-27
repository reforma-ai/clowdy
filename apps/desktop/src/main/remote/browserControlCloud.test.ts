import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import {
    BACKEND_PROTOCOL_VERSION,
    BROWSER_CONTRACT_VERSION,
    MAX_REMOTE_BROWSER_ENDED_LEASES,
    MAX_REMOTE_BROWSER_IN_FLIGHT_ACTIONS,
    MAX_REMOTE_BROWSER_LEASES_PER_CONTROLLER,
    REMOTE_BROWSER_CONTROL_REST,
    REMOTE_BROWSER_CONTROL_SUBPROTOCOL,
} from '@clowdy/protocol';
import { describe, expect, it } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';

import { CloudBrowserControlClient, CloudBrowserControlError } from './browserControlCloud';

interface StubRelay {
    url: string;
    upgradeHeaders: Array<Record<string, string | string[] | undefined>>;
    messages: unknown[];
    sockets: Set<WebSocket>;
    close(): Promise<void>;
}

async function startStubControlRelay(
    options: {
        expectedToken?: string;
        expectedMachineId?: string;
        rejectStatus?: number;
        omitSubprotocol?: boolean;
        ignorePings?: boolean;
    } = {}
): Promise<StubRelay> {
    const expectedToken = options.expectedToken ?? 'tok_desktop';
    const expectedMachineId = options.expectedMachineId ?? 'mch_1';
    const upgradeHeaders: Array<Record<string, string | string[] | undefined>> = [];
    const messages: unknown[] = [];
    const sockets = new Set<WebSocket>();

    const server = createHttpServer((_req, res) => res.writeHead(404).end());
    const wss = new WebSocketServer({
        noServer: true,
        handleProtocols: protocols => {
            if (options.omitSubprotocol) return false;
            return protocols.has(REMOTE_BROWSER_CONTROL_SUBPROTOCOL) ? REMOTE_BROWSER_CONTROL_SUBPROTOCOL : false;
        },
    });

    server.on('upgrade', (req, socket, head) => {
        upgradeHeaders.push({ ...req.headers });
        if (options.rejectStatus) {
            socket.end(
                `HTTP/1.1 ${options.rejectStatus} Rejected\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{"error":"rejected"}`
            );
            return;
        }
        const expectedPath = `/v1/machines/${expectedMachineId}/daemon/v1/${REMOTE_BROWSER_CONTROL_REST}`;
        if (req.url !== expectedPath) {
            socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
            return;
        }
        if (req.headers.authorization !== `Bearer ${expectedToken}`) {
            socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
            return;
        }
        if (req.headers['x-clowdy-backend-protocol'] !== String(BACKEND_PROTOCOL_VERSION)) {
            socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n');
            return;
        }
        wss.handleUpgrade(req, socket, head, ws => {
            if (options.ignorePings) {
                (ws as unknown as { pong: () => void }).pong = () => undefined;
            }
            sockets.add(ws);
            ws.on('message', data => {
                messages.push(JSON.parse(data.toString()));
            });
            ws.on('close', () => sockets.delete(ws));
            wss.emit('connection', ws, req);
        });
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind stub relay');

    return {
        url: `http://127.0.0.1:${addr.port}`,
        upgradeHeaders,
        messages,
        sockets,
        close: async () => {
            for (const ws of sockets) ws.terminate();
            await new Promise<void>(resolve => wss.close(() => server.close(() => resolve())));
        },
    };
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
    const start = Date.now();
    while (!check()) {
        if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition');
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

describe('CloudBrowserControlClient', () => {
    it('validates endpoint inputs and surfaces relay HTTP rejection status', async () => {
        const lifetime = new AbortController();
        const noop = { execute: async () => ({ url: 'https://example.test/', title: '', generation: 0 }) };

        await expect(
            CloudBrowserControlClient.connect(
                { url: 'http://example.com', token: 'tok', machineId: 'mch_1', handlers: noop },
                lifetime.signal
            )
        ).rejects.toThrow(CloudBrowserControlError);
        await expect(
            CloudBrowserControlClient.connect(
                { url: 'https://example.com?token=leak', token: 'tok', machineId: 'mch_1', handlers: noop },
                lifetime.signal
            )
        ).rejects.toThrow(CloudBrowserControlError);

        const relay = await startStubControlRelay({ rejectStatus: 403 });
        try {
            let caught: unknown;
            try {
                await CloudBrowserControlClient.connect(
                    { url: relay.url, token: 'tok_desktop', machineId: 'mch_1', handlers: noop },
                    lifetime.signal
                );
            } catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(CloudBrowserControlError);
            expect((caught as CloudBrowserControlError).statusCode).toBe(403);
        } finally {
            await relay.close();
        }
    });

    it('sends hello, executes browser-scoped actions, auto-emits handoff state, and fences results after lease end', async () => {
        const relay = await startStubControlRelay();
        const lifetime = new AbortController();
        const activities: Array<{ leaseId: string; callTitle?: string }> = [];
        const ended: string[] = [];
        let pendingFinish: (() => void) | undefined;
        let disconnected = 0;

        try {
            const client = await CloudBrowserControlClient.connect(
                {
                    url: relay.url,
                    token: 'tok_desktop',
                    machineId: 'mch_1',
                    handlers: {
                        execute: async request => {
                            if (request.action.type === 'observe') {
                                await new Promise<void>(resolve => {
                                    pendingFinish = resolve;
                                });
                            }
                            return { url: 'https://example.test/', title: 'Example', generation: 1 };
                        },
                        activity: (leaseId, callTitle) => activities.push({ leaseId, callTitle }),
                        endLease: leaseId => ended.push(leaseId),
                        onDisconnect: () => {
                            disconnected++;
                        },
                    },
                },
                lifetime.signal
            );

            await waitFor(() => relay.messages.length === 1);
            expect(relay.upgradeHeaders[0]?.authorization).toBe('Bearer tok_desktop');
            expect(relay.upgradeHeaders[0]?.['x-clowdy-backend-protocol']).toBe(String(BACKEND_PROTOCOL_VERSION));
            expect(relay.messages[0]).toMatchObject({ type: 'hello', version: BROWSER_CONTRACT_VERSION });

            const serverWs = [...relay.sockets][0]!;

            // Activity + handoff action (binds lease place and auto-emits handed_off state).
            serverWs.send(JSON.stringify({ type: 'activity', leaseId: 'lse_1', callTitle: 'Sign in' }));
            serverWs.send(
                JSON.stringify({
                    type: 'action',
                    actionId: 'act_1',
                    leaseId: 'lse_1',
                    runId: 'run_1',
                    chatId: 'cht_1',
                    spaceId: 'prj_1',
                    place: { folderId: 'fld_1', workspaceId: 'wsp_1' },
                    action: { type: 'handoff', reason: 'authentication' },
                })
            );
            await waitFor(() => relay.messages.length === 3);
            expect(activities).toEqual([{ leaseId: 'lse_1', callTitle: 'Sign in' }]);
            expect(relay.messages[1]).toEqual({
                type: 'result',
                leaseId: 'lse_1',
                actionId: 'act_1',
                result: { url: 'https://example.test/', title: 'Example', generation: 1 },
            });
            expect(relay.messages[2]).toEqual({ type: 'state', leaseId: 'lse_1', state: 'handed_off' });

            // Subsequent action on the same lease with a mismatched worktree/place is rejected without calling execute.
            serverWs.send(
                JSON.stringify({
                    type: 'action',
                    actionId: 'act_1_mismatch',
                    leaseId: 'lse_1',
                    runId: 'run_1',
                    chatId: 'cht_1',
                    spaceId: 'prj_1',
                    place: { folderId: 'fld_1', workspaceId: 'wsp_2' },
                    action: { type: 'observe' },
                })
            );
            await waitFor(() => relay.messages.length === 4);
            expect(relay.messages[3]).toEqual({
                type: 'result',
                leaseId: 'lse_1',
                actionId: 'act_1_mismatch',
                error: 'Browser space changed',
            });

            // Lease end fences an in-flight action so its late resolution is dropped.
            serverWs.send(
                JSON.stringify({
                    type: 'action',
                    actionId: 'act_2',
                    leaseId: 'lse_2',
                    runId: 'run_1',
                    chatId: 'cht_1',
                    spaceId: 'prj_1',
                    place: { folderId: 'fld_1' },
                    action: { type: 'observe' },
                })
            );
            await waitFor(() => pendingFinish !== undefined);
            serverWs.send(JSON.stringify({ type: 'end', leaseId: 'lse_2' }));
            await waitFor(() => ended.includes('lse_2'));
            pendingFinish!();
            await new Promise(resolve => setTimeout(resolve, 40));
            expect(relay.messages).toHaveLength(4);

            // Action missing required remote place closes the controller fail-closed (no partial execution).
            serverWs.send(
                JSON.stringify({
                    type: 'action',
                    leaseId: 'lse_3',
                    actionId: 'act_3',
                    runId: 'run_1',
                    chatId: 'cht_1',
                    spaceId: 'prj_1',
                    action: { type: 'observe' },
                })
            );
            await waitFor(() => client.closed);
            expect(client.signal.aborted).toBe(true);
            expect(disconnected).toBe(1);
            expect(relay.messages).toHaveLength(4);
        } finally {
            await relay.close();
        }
    });

    it('enforces per-controller lease and concurrency bounds and isolates non-serializable results', async () => {
        const relay = await startStubControlRelay();
        const lifetime = new AbortController();

        try {
            // 1. Exceeding MAX_REMOTE_BROWSER_IN_FLIGHT_ACTIONS closes the controller fail-closed.
            const client1 = await CloudBrowserControlClient.connect(
                {
                    url: relay.url,
                    token: 'tok_desktop',
                    machineId: 'mch_1',
                    handlers: {
                        execute: () => new Promise(() => undefined),
                    },
                },
                lifetime.signal
            );
            await waitFor(() => relay.sockets.size === 1);
            const ws1 = [...relay.sockets][0]!;
            for (let i = 0; i <= MAX_REMOTE_BROWSER_IN_FLIGHT_ACTIONS; i++) {
                ws1.send(
                    JSON.stringify({
                        type: 'action',
                        actionId: `act_flood_${i}`,
                        leaseId: `lse_flood_${i % 4}`,
                        runId: 'run_1',
                        chatId: 'cht_1',
                        spaceId: 'prj_1',
                        place: { folderId: 'fld_1' },
                        action: { type: 'observe' },
                    })
                );
            }
            await waitFor(() => client1.closed);

            // 2. Exceeding MAX_REMOTE_BROWSER_LEASES_PER_CONTROLLER closes the controller fail-closed.
            const client2 = await CloudBrowserControlClient.connect(
                {
                    url: relay.url,
                    token: 'tok_desktop',
                    machineId: 'mch_1',
                    handlers: {
                        execute: async () => ({ url: 'https://example.test/', title: '', generation: 0 }),
                    },
                },
                lifetime.signal
            );
            await waitFor(() => relay.sockets.size === 1);
            const ws2 = [...relay.sockets][0]!;
            for (let i = 0; i <= MAX_REMOTE_BROWSER_LEASES_PER_CONTROLLER; i++) {
                ws2.send(
                    JSON.stringify({
                        type: 'action',
                        actionId: `act_lease_${i}`,
                        leaseId: `lse_cap_${i}`,
                        runId: 'run_1',
                        chatId: 'cht_1',
                        spaceId: 'prj_1',
                        place: { folderId: 'fld_1' },
                        action: { type: 'observe' },
                    })
                );
            }
            await waitFor(() => client2.closed);

            // 3. Exceeding MAX_REMOTE_BROWSER_ENDED_LEASES fails closed without evicting tombstones or un-fencing pending leases.
            let pendingValid: (() => boolean) | undefined;
            let finishPending: (() => void) | undefined;
            const clientEnded = await CloudBrowserControlClient.connect(
                {
                    url: relay.url,
                    token: 'tok_desktop',
                    machineId: 'mch_1',
                    handlers: {
                        execute: async (_req, valid) => {
                            pendingValid = valid;
                            await new Promise<void>(resolve => {
                                finishPending = resolve;
                            });
                            return { url: 'https://example.test/', title: '', generation: 0 };
                        },
                    },
                },
                lifetime.signal
            );
            await waitFor(() => relay.sockets.size === 1);
            const wsEnded = [...relay.sockets][0]!;
            wsEnded.send(
                JSON.stringify({
                    type: 'action',
                    actionId: 'act_first_end',
                    leaseId: 'lse_first_end',
                    runId: 'run_1',
                    chatId: 'cht_1',
                    spaceId: 'prj_1',
                    place: { folderId: 'fld_1' },
                    action: { type: 'observe' },
                })
            );
            await waitFor(() => finishPending !== undefined);
            wsEnded.send(JSON.stringify({ type: 'end', leaseId: 'lse_first_end' }));
            await waitFor(() => pendingValid!() === false);
            for (let i = 0; i < MAX_REMOTE_BROWSER_ENDED_LEASES; i++) {
                wsEnded.send(JSON.stringify({ type: 'end', leaseId: `lse_tomb_${i}` }));
            }
            await waitFor(() => clientEnded.closed);
            expect(pendingValid!()).toBe(false);
            finishPending!();

            // 4. Non-serializable execute result fails closed cleanly without an unhandled rejection.
            const client3 = await CloudBrowserControlClient.connect(
                {
                    url: relay.url,
                    token: 'tok_desktop',
                    machineId: 'mch_1',
                    handlers: {
                        execute: async () => {
                            const circular: Record<string, unknown> = {
                                url: 'https://example.test/',
                                title: '',
                                generation: 0,
                            };
                            circular.self = circular;
                            return circular as unknown as { url: string; title: string; generation: number };
                        },
                    },
                },
                lifetime.signal
            );
            await waitFor(() => relay.sockets.size === 1);
            const ws3 = [...relay.sockets][0]!;
            ws3.send(
                JSON.stringify({
                    type: 'action',
                    actionId: 'act_circ',
                    leaseId: 'lse_circ',
                    runId: 'run_1',
                    chatId: 'cht_1',
                    spaceId: 'prj_1',
                    place: { folderId: 'fld_1' },
                    action: { type: 'observe' },
                })
            );
            await waitFor(() => client3.closed);
        } finally {
            await relay.close();
        }
    });

    it('closes fail-closed on host computer-use requests, binary frames, and silent heartbeat timeout without reconnecting', async () => {
        const relay = await startStubControlRelay();
        const lifetime = new AbortController();
        let executed = 0;

        try {
            // 1. Host computer-use request closes the socket immediately.
            const client1 = await CloudBrowserControlClient.connect(
                {
                    url: relay.url,
                    token: 'tok_desktop',
                    machineId: 'mch_1',
                    handlers: {
                        execute: async () => {
                            executed++;
                            return { url: 'https://example.test/', title: '', generation: 0 };
                        },
                    },
                },
                lifetime.signal
            );
            await waitFor(() => relay.sockets.size === 1);
            const ws1 = [...relay.sockets][0]!;
            ws1.send(
                JSON.stringify({
                    type: 'native-computer',
                    actionId: 'act_bad',
                    runId: 'run_1',
                    chatId: 'cht_1',
                    name: 'click',
                    arguments: '{}',
                })
            );
            await waitFor(() => client1.closed);
            expect(executed).toBe(0);

            // 2. Binary frame closes the socket immediately.
            const client2 = await CloudBrowserControlClient.connect(
                {
                    url: relay.url,
                    token: 'tok_desktop',
                    machineId: 'mch_1',
                    handlers: { execute: async () => ({ url: 'https://example.test/', title: '', generation: 0 }) },
                },
                lifetime.signal
            );
            await waitFor(() => relay.sockets.size === 1);
            const ws2 = [...relay.sockets][0]!;
            ws2.send(Buffer.from([1, 2, 3, 4]), { binary: true });
            await waitFor(() => client2.closed);
        } finally {
            await relay.close();
        }

        // 3. Dead socket detected by heartbeat terminates promptly and never reconnects.
        const silentRelay = await startStubControlRelay({ ignorePings: true });
        try {
            const client3 = await CloudBrowserControlClient.connect(
                {
                    url: silentRelay.url,
                    token: 'tok_desktop',
                    machineId: 'mch_1',
                    heartbeatIntervalMs: 30,
                    heartbeatTimeoutMs: 60,
                    handlers: { execute: async () => ({ url: 'https://example.test/', title: '', generation: 0 }) },
                },
                lifetime.signal
            );
            await waitFor(() => client3.closed, 1_000);
            expect(silentRelay.upgradeHeaders).toHaveLength(1);
        } finally {
            await silentRelay.close();
        }
    });
});
