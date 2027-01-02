import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import {
    BACKEND_PROTOCOL_VERSION,
    BROWSER_ERROR,
    REMOTE_BROWSER_CONTROL_REST,
    REMOTE_BROWSER_CONTROL_SUBPROTOCOL,
    remoteBrowserPlaceKey,
} from '@clowdy/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';

import { enrolledDaemonId, sshDaemonId } from '../../shared/daemons';
import { BrowserRouteError, type DeviceChannelTarget } from '../backends/service';
import { CloudBrowserControlClient } from '../remote/browserControlCloud';
import { parseDeviceBrowserTarget } from './deviceBrowserIpc';
import { parseBrowserPanelContext, RemoteBrowserControllers } from './remoteBrowserControllers';

import type { BrowserActionRequest, BrowserContext, BrowserResult } from '@clowdy/protocol';
import type { BrowserWindow } from 'electron';
import type { RoutedBrowserController, RoutedBrowserScope } from './deviceBrowserAgent';

interface StubRelay {
    url: string;
    socketsByMachine: Map<string, WebSocket[]>;
    messagesByMachine: Map<string, unknown[]>;
    close(): Promise<void>;
}

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
    for (const fn of cleanups.reverse()) await fn();
    cleanups.length = 0;
});

async function startMultiMachineRelay(expectedToken = 'tok_desktop'): Promise<StubRelay> {
    const socketsByMachine = new Map<string, WebSocket[]>();
    const messagesByMachine = new Map<string, unknown[]>();
    const server = createHttpServer((_req, res) => res.writeHead(404).end());
    const wss = new WebSocketServer({
        noServer: true,
        handleProtocols: protocols =>
            protocols.has(REMOTE_BROWSER_CONTROL_SUBPROTOCOL) ? REMOTE_BROWSER_CONTROL_SUBPROTOCOL : false,
    });

    server.on('upgrade', (req, socket, head) => {
        const match = new RegExp(`^/v1/machines/([^/]+)/daemon/v1/${REMOTE_BROWSER_CONTROL_REST}$`).exec(req.url ?? '');
        if (!match) {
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
        const machineId = decodeURIComponent(match[1]!);
        wss.handleUpgrade(req, socket, head, ws => {
            const list = socketsByMachine.get(machineId) ?? [];
            list.push(ws);
            socketsByMachine.set(machineId, list);
            ws.on('message', data => {
                const msgs = messagesByMachine.get(machineId) ?? [];
                msgs.push(JSON.parse(data.toString()));
                messagesByMachine.set(machineId, msgs);
            });
            wss.emit('connection', ws, req);
        });
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind relay');
    const relay: StubRelay = {
        url: `http://127.0.0.1:${addr.port}`,
        socketsByMachine,
        messagesByMachine,
        close: async () => {
            for (const list of socketsByMachine.values()) {
                for (const ws of list) ws.terminate();
            }
            await new Promise<void>(resolve => wss.close(() => server.close(() => resolve())));
        },
    };
    cleanups.push(() => relay.close());
    return relay;
}

function fakeWindow(id: number): BrowserWindow {
    return { id, isDestroyed: () => false } as unknown as BrowserWindow;
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
    const start = Date.now();
    while (!check()) {
        if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition');
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

describe('parseBrowserPanelContext', () => {
    const daemonA = enrolledDaemonId('conn_1', 'mch_a');
    const sshDaemon = sshDaemonId('env_abc12345');

    it('accepts valid enrolled and direct SSH panel context and null, and rejects local/malformed/extra inputs', () => {
        expect(parseBrowserPanelContext(null)).toBeNull();
        expect(
            parseBrowserPanelContext({
                daemonId: daemonA,
                projectId: 'prj_1',
                place: { folderId: 'fld_1', workspaceId: 'wsp_1' },
                chatId: 'cht_1',
            })
        ).toEqual({
            daemonId: daemonA,
            projectId: 'prj_1',
            place: { folderId: 'fld_1', workspaceId: 'wsp_1' },
            chatId: 'cht_1',
        });
        expect(
            parseBrowserPanelContext({
                daemonId: sshDaemon,
                projectId: 'prj_1',
                place: { folderId: 'fld_1' },
            })
        ).toEqual({
            daemonId: sshDaemon,
            projectId: 'prj_1',
            place: { folderId: 'fld_1' },
        });
        expect(
            parseBrowserPanelContext({
                daemonId: daemonA,
                projectId: 'prj_1',
                place: { folderId: 'fld_1' },
            })
        ).toEqual({
            daemonId: daemonA,
            projectId: 'prj_1',
            place: { folderId: 'fld_1' },
        });

        for (const bad of [
            undefined,
            'str',
            [],
            { daemonId: 'local', projectId: 'prj_1', place: { folderId: 'fld_1' } },
            { daemonId: 'ssh:', projectId: 'prj_1', place: { folderId: 'fld_1' } },
            { daemonId: 'ssh:a:b', projectId: 'prj_1', place: { folderId: 'fld_1' } },
            { daemonId: 'ssh:../bad', projectId: 'prj_1', place: { folderId: 'fld_1' } },
            { daemonId: daemonA, projectId: '', place: { folderId: 'fld_1' } },
            { daemonId: daemonA, projectId: 'prj_1', place: { folderId: '../bad' } },
            { daemonId: daemonA, projectId: 'prj_1', place: { folderId: 'fld_1', extra: 'no' } },
            { daemonId: daemonA, projectId: 'prj_1', place: { folderId: 'fld_1' }, chatId: '' },
            { daemonId: daemonA, projectId: 'prj_1', place: { folderId: 'fld_1' }, token: 'secret' },
        ]) {
            expect(parseBrowserPanelContext(bad)).toBeUndefined();
        }
    });

    it('parseDeviceBrowserTarget accepts enrolled and direct SSH targets and rejects local or malformed ids', () => {
        expect(parseDeviceBrowserTarget({ daemonId: daemonA, space: 'prj_1' })).toEqual({
            daemonId: daemonA,
            space: 'prj_1',
        });
        expect(parseDeviceBrowserTarget({ daemonId: sshDaemon, space: 'prj_1' })).toEqual({
            daemonId: sshDaemon,
            space: 'prj_1',
        });

        for (const bad of [
            null,
            {},
            { daemonId: 'local', space: 'prj_1' },
            { daemonId: 'ssh:', space: 'prj_1' },
            { daemonId: 'ssh:a:b', space: 'prj_1' },
            { daemonId: 'ssh:../bad', space: 'prj_1' },
            { daemonId: sshDaemon, space: '' },
        ]) {
            expect(() => parseDeviceBrowserTarget(bad)).toThrow('Invalid device browser');
        }
    });
});

describe('RemoteBrowserControllers', () => {
    const daemonA = enrolledDaemonId('conn_1', 'mch_a');
    const daemonB = enrolledDaemonId('conn_1', 'mch_b');

    it('separates two devices, refuses stale or ambiguous window/place matches without fallback, and retains window scope across hide/switch', async () => {
        const relay = await startMultiMachineRelay();
        const win1 = fakeWindow(1);
        const win2 = fakeWindow(2);
        const windows = [win1, win2];
        const unusable = new Set<number>();
        const connA = new AbortController();
        const connB = new AbortController();

        const targets: DeviceChannelTarget[] = [
            { daemonId: daemonA, deviceKey: 'key_a', connected: connA.signal },
            { daemonId: daemonB, deviceKey: 'key_b', connected: connB.signal },
        ];
        const calls: Array<{
            controller: RoutedBrowserController;
            scope: RoutedBrowserScope;
            req: BrowserActionRequest;
        }> = [];
        const ended: Array<{ controller: RoutedBrowserController; leaseId: string }> = [];
        const titles: Array<{ leaseId: string; title?: string }> = [];

        const controllers = new RemoteBrowserControllers({
            backends: {
                remoteBrowserControlTargets: () => targets,
                openRemoteBrowserControl: async (daemonId, handlers, signal) => {
                    const target = targets.find(t => t.daemonId === daemonId)!;
                    const machineId = daemonId === daemonA ? 'mch_a' : 'mch_b';
                    const client = await CloudBrowserControlClient.connect(
                        { url: relay.url, token: 'tok_desktop', machineId, handlers },
                        AbortSignal.any([signal, target.connected])
                    );
                    return { client, deviceKey: target.deviceKey, connected: target.connected };
                },
            },
            agent: {
                execute: async (controller, scope, request): Promise<BrowserResult | BrowserContext> => {
                    calls.push({ controller, scope, req: request });
                    return { url: 'https://example.test/', title: 'Example', generation: 1, tabId: 'tab_1' };
                },
                end: (controller, leaseId) => ended.push({ controller, leaseId }),
                setCallTitle: (_controller, leaseId, title) => titles.push({ leaseId, title }),
            },
            windows: () => windows,
            usable: w => !unusable.has(w.id),
            retryBaseMs: 25,
            retryMaxMs: 100,
        });
        cleanups.push(() => controllers.dispose());

        controllers.sync();
        await waitFor(
            () =>
                (relay.messagesByMachine.get('mch_a')?.length ?? 0) === 1 &&
                (relay.messagesByMachine.get('mch_b')?.length ?? 0) === 1
        );
        const wsA = relay.socketsByMachine.get('mch_a')![0]!;
        const wsB = relay.socketsByMachine.get('mch_b')![0]!;

        // 1. Stale/missing context: no window shows device A -> refused fail-closed, never falls back.
        wsA.send(
            JSON.stringify({
                type: 'action',
                actionId: 'act_stale',
                leaseId: 'lse_stale',
                runId: 'run_1',
                chatId: 'cht_1',
                spaceId: 'prj_a',
                place: { folderId: 'fld_1', workspaceId: 'wsp_1' },
                action: { type: 'open', url: 'https://example.test/' },
            })
        );
        await waitFor(() => (relay.messagesByMachine.get('mch_a')?.length ?? 0) === 2);
        expect(relay.messagesByMachine.get('mch_a')![1]).toEqual({
            type: 'result',
            leaseId: 'lse_stale',
            actionId: 'act_stale',
            error: BROWSER_ERROR.tabHidden,
        });
        expect(calls).toHaveLength(0);

        // 2. Ambiguous multi-window match (both win1 and win2 show the same device/project/place/chat) -> refused fail-closed.
        const ctxA = {
            daemonId: daemonA,
            projectId: 'prj_a',
            place: { folderId: 'fld_1', workspaceId: 'wsp_1' },
            chatId: 'cht_1',
        };
        controllers.setPanelContext(win1.id, ctxA);
        controllers.setPanelContext(win2.id, ctxA);
        wsA.send(
            JSON.stringify({
                type: 'action',
                actionId: 'act_ambig',
                leaseId: 'lse_ambig',
                runId: 'run_1',
                chatId: 'cht_1',
                spaceId: 'prj_a',
                place: { folderId: 'fld_1', workspaceId: 'wsp_1' },
                action: { type: 'open', url: 'https://example.test/', attachSelected: true },
            })
        );
        await waitFor(() => (relay.messagesByMachine.get('mch_a')?.length ?? 0) === 3);
        expect(relay.messagesByMachine.get('mch_a')![2]).toEqual({
            type: 'result',
            leaseId: 'lse_ambig',
            actionId: 'act_ambig',
            error: BROWSER_ERROR.noSelectedPage,
        });
        expect(calls).toHaveLength(0);

        // 3. Two devices separated: win1 shows device A (wsp_1), win2 shows device B (wsp_2).
        controllers.setPanelContext(win2.id, {
            daemonId: daemonB,
            projectId: 'prj_b',
            place: { folderId: 'fld_2', workspaceId: 'wsp_2' },
            chatId: 'cht_2',
        });

        // Wrong worktree on device A still fails closed.
        wsA.send(
            JSON.stringify({
                type: 'action',
                actionId: 'act_wrong_wt',
                leaseId: 'lse_wrong_wt',
                runId: 'run_1',
                chatId: 'cht_1',
                spaceId: 'prj_a',
                place: { folderId: 'fld_1', workspaceId: 'wsp_other' },
                action: { type: 'open', url: 'https://example.test/' },
            })
        );
        await waitFor(() => (relay.messagesByMachine.get('mch_a')?.length ?? 0) === 4);
        expect(relay.messagesByMachine.get('mch_a')![3]).toMatchObject({
            type: 'result',
            actionId: 'act_wrong_wt',
            error: BROWSER_ERROR.tabHidden,
        });

        // Exact match on device A opens on win1; exact match on device B opens on win2 with a distinct controller object.
        wsA.send(
            JSON.stringify({
                type: 'action',
                actionId: 'act_open_a',
                leaseId: 'lse_a',
                runId: 'run_1',
                chatId: 'cht_1',
                spaceId: 'prj_a',
                place: { folderId: 'fld_1', workspaceId: 'wsp_1' },
                action: { type: 'open', url: 'https://example.test/' },
            })
        );
        wsB.send(
            JSON.stringify({
                type: 'action',
                actionId: 'act_open_b',
                leaseId: 'lse_b',
                runId: 'run_2',
                chatId: 'cht_2',
                spaceId: 'prj_b',
                place: { folderId: 'fld_2', workspaceId: 'wsp_2' },
                action: { type: 'open', url: 'https://other.test/' },
            })
        );
        await waitFor(
            () =>
                (relay.messagesByMachine.get('mch_a')?.length ?? 0) === 5 &&
                (relay.messagesByMachine.get('mch_b')?.length ?? 0) === 2
        );
        expect(calls).toHaveLength(2);
        const callA = calls.find(c => c.req.leaseId === 'lse_a')!;
        const callB = calls.find(c => c.req.leaseId === 'lse_b')!;
        expect(callA.scope).toEqual({
            window: win1,
            daemonId: daemonA,
            projectId: 'prj_a',
            place: remoteBrowserPlaceKey('prj_a', { folderId: 'fld_1', workspaceId: 'wsp_1' }),
        });
        expect(callB.scope.window).toBe(win2);
        expect(callA.controller).not.toBe(callB.controller);

        // 4. Hide/switch panel on win1: subsequent action on lse_a STILL uses retained (win1, prj_a, wsp_1) and same controller object!
        controllers.setPanelContext(win1.id, null);
        expect(controllers.panelOf(win1)).toBeUndefined();
        wsA.send(JSON.stringify({ type: 'activity', leaseId: 'lse_a', callTitle: 'Reading page' }));
        wsA.send(
            JSON.stringify({
                type: 'action',
                actionId: 'act_obs_a',
                leaseId: 'lse_a',
                runId: 'run_1',
                chatId: 'cht_1',
                spaceId: 'prj_a',
                place: { folderId: 'fld_1', workspaceId: 'wsp_1' },
                action: { type: 'observe' },
            })
        );
        await waitFor(() => (relay.messagesByMachine.get('mch_a')?.length ?? 0) === 6);
        const obsCall = calls.find(c => c.req.actionId === 'act_obs_a')!;
        expect(obsCall.controller).toBe(callA.controller);
        expect(obsCall.scope).toEqual(callA.scope);
        expect(titles).toEqual([{ leaseId: 'lse_a', title: 'Reading page' }]);

        // Ending lse_a notifies DeviceBrowserAgent and releases retention.
        wsA.send(JSON.stringify({ type: 'end', leaseId: 'lse_a' }));
        await waitFor(() => ended.length === 1);
        expect(ended[0]).toEqual({ controller: callA.controller, leaseId: 'lse_a' });
    });

    it('keeps originally acquired window across a paused first open even after panel hide or chat move to another window', async () => {
        const relay = await startMultiMachineRelay();
        const win1 = fakeWindow(21);
        const win2 = fakeWindow(22);
        const connA = new AbortController();
        const targetA: DeviceChannelTarget = { daemonId: daemonA, deviceKey: 'key_a', connected: connA.signal };

        // Executor double mirrors DeviceBrowserAgent: keeps the lease on paused first open and rejects window drift.
        const boundWindows = new Map<string, BrowserWindow>();
        const observedWindows: BrowserWindow[] = [];
        let firstAttempt = true;

        const controllers = new RemoteBrowserControllers({
            backends: {
                remoteBrowserControlTargets: () => [targetA],
                openRemoteBrowserControl: async (_daemonId, handlers, signal) => {
                    const client = await CloudBrowserControlClient.connect(
                        { url: relay.url, token: 'tok_desktop', machineId: 'mch_a', handlers },
                        AbortSignal.any([signal, targetA.connected])
                    );
                    return { client, deviceKey: targetA.deviceKey, connected: targetA.connected };
                },
            },
            agent: {
                execute: async (controller, scope, request) => {
                    observedWindows.push(scope.window);
                    const existing = boundWindows.get(request.leaseId);
                    if (existing && existing !== scope.window) throw new Error('Browser lease is unavailable');
                    if (!existing) boundWindows.set(request.leaseId, scope.window);
                    if (firstAttempt) {
                        firstAttempt = false;
                        controller.state(request.leaseId, 'paused');
                        throw new Error(BROWSER_ERROR.paused);
                    }
                    return { url: 'https://resumed.test/', title: 'Resumed', generation: 2 };
                },
                end: (_c, id) => {
                    boundWindows.delete(id);
                },
                setCallTitle: vi.fn(),
            },
            windows: () => [win1, win2],
            usable: () => true,
        });
        cleanups.push(() => controllers.dispose());

        const ctx = {
            daemonId: daemonA,
            projectId: 'prj_a',
            place: { folderId: 'fld_1', workspaceId: 'wsp_1' },
            chatId: 'cht_1',
        };
        controllers.setPanelContext(win1.id, ctx);
        controllers.sync();
        await waitFor(() => (relay.messagesByMachine.get('mch_a')?.length ?? 0) === 1);
        const ws = relay.socketsByMachine.get('mch_a')![0]!;

        // 1. First open acquires win1, then fails with BROWSER_ERROR.paused (lease kept on win1).
        ws.send(
            JSON.stringify({
                type: 'action',
                actionId: 'act_p1',
                leaseId: 'lse_paused',
                runId: 'run_1',
                chatId: 'cht_1',
                spaceId: 'prj_a',
                place: { folderId: 'fld_1', workspaceId: 'wsp_1' },
                action: { type: 'open', url: 'https://resumed.test/' },
            })
        );
        await waitFor(() => (relay.messagesByMachine.get('mch_a')?.length ?? 0) === 3);
        expect(relay.messagesByMachine.get('mch_a')![1]).toEqual({
            type: 'state',
            leaseId: 'lse_paused',
            state: 'paused',
        });
        expect(relay.messagesByMachine.get('mch_a')![2]).toEqual({
            type: 'result',
            leaseId: 'lse_paused',
            actionId: 'act_p1',
            error: BROWSER_ERROR.paused,
        });

        // 2. Hide win1 and show the exact same chat in win2: retry open MUST reuse win1, never fail tabHidden or overwrite with win2.
        controllers.setPanelContext(win1.id, null);
        controllers.setPanelContext(win2.id, ctx);
        ws.send(
            JSON.stringify({
                type: 'action',
                actionId: 'act_p2',
                leaseId: 'lse_paused',
                runId: 'run_1',
                chatId: 'cht_1',
                spaceId: 'prj_a',
                place: { folderId: 'fld_1', workspaceId: 'wsp_1' },
                action: { type: 'open', url: 'https://resumed.test/' },
            })
        );
        await waitFor(() => (relay.messagesByMachine.get('mch_a')?.length ?? 0) === 4);
        expect(relay.messagesByMachine.get('mch_a')![3]).toEqual({
            type: 'result',
            leaseId: 'lse_paused',
            actionId: 'act_p2',
            result: { url: 'https://resumed.test/', title: 'Resumed', generation: 2 },
        });
        expect(observedWindows).toEqual([win1, win1]);
    });

    it('drops late replies after disconnect, isolates reconnect generations, and stops retrying unsupported workspaces', async () => {
        const relay = await startMultiMachineRelay();
        const win1 = fakeWindow(10);
        const connA = new AbortController();
        const targetA: DeviceChannelTarget = { daemonId: daemonA, deviceKey: 'key_a', connected: connA.signal };

        let resolvePending!: (result: BrowserResult) => void;
        let firstController: RoutedBrowserController | undefined;
        let secondController: RoutedBrowserController | undefined;

        const controllers = new RemoteBrowserControllers({
            backends: {
                remoteBrowserControlTargets: () => (connA.signal.aborted ? [] : [targetA]),
                openRemoteBrowserControl: async (_daemonId, handlers, signal) => {
                    const client = await CloudBrowserControlClient.connect(
                        { url: relay.url, token: 'tok_desktop', machineId: 'mch_a', handlers },
                        AbortSignal.any([signal, targetA.connected])
                    );
                    return { client, deviceKey: targetA.deviceKey, connected: targetA.connected };
                },
            },
            agent: {
                execute: async (controller, _scope, request) => {
                    if (!firstController) {
                        firstController = controller;
                        return new Promise<BrowserResult>(resolve => {
                            resolvePending = resolve;
                        });
                    }
                    secondController = controller;
                    return { url: 'https://fresh.test/', title: request.actionId, generation: 2 };
                },
                end: vi.fn(),
                setCallTitle: vi.fn(),
            },
            windows: () => [win1],
            usable: () => true,
            retryBaseMs: 20,
            retryMaxMs: 40,
        });
        cleanups.push(() => controllers.dispose());

        controllers.setPanelContext(win1.id, {
            daemonId: daemonA,
            projectId: 'prj_a',
            place: { folderId: 'fld_1' },
            chatId: 'cht_1',
        });
        controllers.sync();

        await waitFor(() => (relay.socketsByMachine.get('mch_a')?.length ?? 0) === 1);
        const ws1 = relay.socketsByMachine.get('mch_a')![0]!;
        await waitFor(() => (relay.messagesByMachine.get('mch_a')?.length ?? 0) === 1);

        // Start a hung action on generation 1, then drop the socket mid-action.
        ws1.send(
            JSON.stringify({
                type: 'action',
                actionId: 'act_hung',
                leaseId: 'lse_hung',
                runId: 'run_1',
                chatId: 'cht_1',
                spaceId: 'prj_a',
                place: { folderId: 'fld_1' },
                action: { type: 'open', url: 'https://slow.test/' },
            })
        );
        await waitFor(() => firstController !== undefined);
        ws1.close(1001, 'Relay disconnected');
        await waitFor(() => firstController!.signal.aborted);

        // Wait for generation 2 to reconnect on the still-connected workspace.
        await waitFor(() => (relay.socketsByMachine.get('mch_a')?.length ?? 0) === 2);
        await waitFor(() => (relay.messagesByMachine.get('mch_a')?.length ?? 0) === 2);

        // Resolving the old hung action produces NO reply on either generation 1 or generation 2!
        resolvePending({ url: 'https://stale.test/', title: 'Stale', generation: 1 });
        await new Promise(resolve => setTimeout(resolve, 40));
        expect(relay.messagesByMachine.get('mch_a')).toHaveLength(2);

        // A new open on generation 2 gets a brand-new RoutedBrowserController object.
        const ws2 = relay.socketsByMachine.get('mch_a')![1]!;
        ws2.send(
            JSON.stringify({
                type: 'action',
                actionId: 'act_gen2',
                leaseId: 'lse_gen2',
                runId: 'run_2',
                chatId: 'cht_1',
                spaceId: 'prj_a',
                place: { folderId: 'fld_1' },
                action: { type: 'open', url: 'https://fresh.test/' },
            })
        );
        await waitFor(() => (relay.messagesByMachine.get('mch_a')?.length ?? 0) === 3);
        expect(secondController).toBeDefined();
        expect(secondController).not.toBe(firstController);
        expect(secondController!.signal.aborted).toBe(false);

        // Workspace disconnect immediately aborts generation 2.
        connA.abort();
        await waitFor(() => secondController!.signal.aborted);

        // Unsupported refusal stops retries for that connected generation.
        const connUnsup = new AbortController();
        let openAttempts = 0;
        const unsupControllers = new RemoteBrowserControllers({
            backends: {
                remoteBrowserControlTargets: () => [
                    { daemonId: daemonB, deviceKey: 'key_b', connected: connUnsup.signal },
                ],
                openRemoteBrowserControl: async () => {
                    openAttempts++;
                    throw new BrowserRouteError('unsupported', 'Not supported');
                },
            },
            agent: {
                execute: vi.fn(),
                end: vi.fn(),
                setCallTitle: vi.fn(),
            },
            windows: () => [],
            usable: () => true,
            retryBaseMs: 15,
            retryMaxMs: 30,
        });
        cleanups.push(() => unsupControllers.dispose());
        unsupControllers.sync();
        await new Promise(resolve => setTimeout(resolve, 80));
        expect(openAttempts).toBe(1);
    });
});
