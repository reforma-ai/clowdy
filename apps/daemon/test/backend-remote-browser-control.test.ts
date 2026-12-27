import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import {
    BACKEND_PROTOCOL_VERSION,
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    BROWSER_ACTION_TYPES,
    BROWSER_CONTRACT_VERSION,
    type BrowserResultMessage,
    type BrowserStateMessage,
    isOpaqueClientId,
    MAX_REMOTE_BROWSER_LEASES_PER_CONTROLLER,
    REMOTE_BROWSER_CONTROL_OPERATION,
    REMOTE_BROWSER_CONTROL_PATH,
    REMOTE_BROWSER_CONTROL_REST,
    REMOTE_BROWSER_CONTROL_SUBPROTOCOL,
    REMOTE_BROWSER_TURN_HEADER,
    REMOTE_BROWSER_TURN_REST,
    remoteBrowserControlRequestSchema,
    remoteBrowserTurnReplySchema,
    WORKSPACE_CONTRACT_REVISION,
} from '@clowdy/protocol';

import { authenticatedWorkerAuthority, type CloudExecutionGrant } from '../src/actor';
import { BackendAuth } from '../src/backend/auth';
import { workerStoreFor } from '../src/backend/client';
import { BackendClientTrust } from '../src/backend/clientTrust';
import {
    RemoteBrowserControllerRegistry,
    type RemoteBrowserControllerSession,
} from '../src/backend/worker/remoteBrowserControl';
import { WorkerStore } from '../src/backend/worker/store';
import { createWorkerTunnelHandler } from '../src/backend/worker/tunnel';
import { connectWorkspace } from '../src/backend/worker/workspace';
import { BrowserBroker, type BrowserConnection } from '../src/browser/broker';
import { cleanup, closeFixtures, fixture } from './backend-workspace-fixture';
import { cleanTempDirs, latch, ScriptEngine, scriptEngines, tempDir, waitFor } from './helpers';

import type { WorkerMembership } from '../src/backend/worker/store';
import type { Services } from '../src/commands';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

test.each([
    'cloud-open',
    'cloud-attach',
    'direct-open',
    'direct-attach',
    'direct-replaced',
    'direct-mismatch',
    'direct-rollback',
])(
    'ordinary turn selects its routed browser: %s',
    async scenario => {
        const attachSelected = scenario.endsWith('attach');
        const direct = scenario.startsWith('direct');
        const refused = scenario === 'direct-replaced' || scenario === 'direct-mismatch';
        const start = latch();
        const disconnected = latch();
        const firstResult = Promise.withResolvers<string>();
        const secondResult = Promise.withResolvers<string>();
        const url = 'https://routed-browser.test/';
        const engine = new ScriptEngine(async function* (turn) {
            yield { type: 'session', sessionId: 'routed-browser' };
            if (!(await turn.hold(start))) return;
            const input = {
                title: 'Read routed page',
                code: attachSelected ? 'await tab.attachSelected()' : `await tab.goto(${JSON.stringify(url)})`,
            };
            try {
                firstResult.resolve(String(yield* turn.call('computer_js', input)));
            } catch (error) {
                firstResult.resolve(String(error));
            }
            if (!(await turn.hold(disconnected))) return;
            try {
                yield* turn.call('computer_js', { title: 'Read after disconnect', code: 'await tab.getAXState()' });
                secondResult.resolve('unexpected success');
            } catch (error) {
                secondResult.resolve(String(error));
            }
            yield { type: 'done', result: 'finished' };
        });
        const f = await fixture({
            engines: scriptEngines(engine),
            enableRemoteBrowserControl: true,
            enableHostedBrowserTargets: false,
        });
        const { id: projectId } = f.h.openRepo();
        workerStoreFor(f.h.config.dataDir).link(projectId, f.backendId, f.space.id);
        const approved: string[] = [];
        const approve = spyOn(f.h.daemon.services.runs, 'approveSite').mockImplementation(async (_run, origin) => {
            approved.push(origin);
            return true;
        });
        cleanup.push(() => approve.mockRestore());
        const local: unknown[] = [];
        const localController = { send: (message: unknown) => local.push(message), close() {} };
        const broker = f.h.daemon.services.browser!;
        const hello = { type: 'hello' as const, version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] };
        broker.connect(localController);
        broker.hello(localController, hello);

        let registry: RemoteBrowserControllerRegistry | undefined;
        const bind = RemoteBrowserControllerRegistry.prototype.bind;
        const binding = spyOn(RemoteBrowserControllerRegistry.prototype, 'bind').mockImplementation(function (
            this: RemoteBrowserControllerRegistry,
            ...args
        ) {
            registry = this;
            return bind.apply(this, args);
        });
        let socket: OpenedControlSocket;
        try {
            socket = await openControlSocket(f.url, f.machine.id, f.client.token);
            cleanup.push(() => socket.ws.close());
            socket.ws.send(JSON.stringify(hello));
            await waitFor(
                () =>
                    registry?.listScopes().some(scope => registry?.get(scope)?.hello?.version === hello.version) ===
                    true,
                'routed controller negotiated hello'
            );
        } finally {
            binding.mockRestore();
        }
        const requests: Array<{
            spaceId: string;
            place: { folderId: string; workspaceId?: string };
            attach?: boolean;
        }> = [];
        const generation = crypto.randomUUID();
        socket.ws.onmessage = event => {
            const request = remoteBrowserControlRequestSchema.parse(JSON.parse(event.data));
            if (request.type !== 'action') return;
            const { action, leaseId, actionId, spaceId, place } = request;
            if (action.type === 'open') requests.push({ spaceId, place, attach: action.attachSelected });
            const result =
                action.type === 'context'
                    ? {
                          generation,
                          top: { kind: 'site', origin: new URL(url).origin, generation },
                          frames: [],
                          complete: false,
                      }
                    : { url, title: 'Routed page', generation: 1, tabId: 'routed-tab', text: 'routed page contents' };
            socket.ws.send(JSON.stringify({ type: 'result', leaseId, actionId, result }));
        };
        const command = async <T>(type: string, fields: object, admissionId?: string): Promise<T> => {
            const init = {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    ...(admissionId && { [REMOTE_BROWSER_TURN_HEADER]: admissionId }),
                },
                body: JSON.stringify({ type, requestId: crypto.randomUUID(), ...fields }),
            };
            const response = admissionId
                ? await f.h.fetch('/v1/commands', init)
                : await f.remote(f.client.token, 'commands', 'POST', init);
            const reply = (await response.json()) as { ok: boolean; data: T };
            expect(reply.ok).toBe(true);
            return reply.data;
        };
        const { chat } = await command<{ chat: { id: string } }>('chat.create', { projectId, engine: 'fake' });
        const launch = {
            requestId: crypto.randomUUID(),
            chatId: chat.id,
            text: 'Use the routed browser',
        };
        let admissionId: string | undefined;
        if (direct) {
            const body = JSON.stringify({ type: 'chat.send', requestId: launch.requestId, chatId: chat.id });
            if (scenario === 'direct-open') {
                const unauthenticatedOrigin = await f.h.fetch('/v1/browser/remote-turn', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body,
                });
                expect(unauthenticatedOrigin.ok).toBe(false);
            }
            const reservation = await f.remote(f.client.token, REMOTE_BROWSER_TURN_REST, 'POST', {
                headers: { 'content-type': 'application/json' },
                body,
            });
            expect(reservation.status).toBe(200);
            admissionId = remoteBrowserTurnReplySchema.parse(await reservation.json()).admissionId;
        }
        if (scenario === 'direct-replaced') {
            const original = registry!.listScopes()[0]!.controllerId;
            const replacement = await openControlSocket(f.url, f.machine.id, f.client.token);
            cleanup.push(() => replacement.ws.close());
            replacement.ws.send(JSON.stringify(hello));
            await waitFor(
                () =>
                    registry!
                        .listScopes()
                        .some(scope => scope.controllerId !== original && registry!.get(scope)?.hello),
                'replacement controller negotiated hello'
            );
        }
        if (scenario === 'direct-mismatch') launch.requestId = crypto.randomUUID();
        if (scenario === 'direct-rollback') {
            const beforeCommit = f.h.store.beforeCommit;
            f.h.store.beforeCommit = () => {
                throw new Error('Injected direct launch rollback');
            };
            try {
                await expect(command('chat.send', launch, admissionId)).rejects.toThrow();
            } finally {
                f.h.store.beforeCommit = beforeCommit;
            }
        }
        const { runId } = await command<{ runId: string }>('chat.send', launch, admissionId);
        const executions = f.h.daemon.services.hostedExecutions!;
        const owner = { runId, chatId: chat.id };
        const execution = executions.read(owner);
        if (refused) {
            expect(execution).toBeUndefined();
            expect(executions.hostedRequired(owner)).toBe(true);
            start.release();
            expect(await firstResult.promise).toContain('Browser execution is unavailable');
            expect(requests).toEqual([]);
            expect(local).toEqual([]);
            return;
        }
        expect(execution?.routedController).toBeDefined();
        if (direct) {
            expect(await command<{ runId: string }>('chat.send', launch, admissionId)).toMatchObject({ runId });
            expect(executions.read(owner)).toBe(execution);
        }
        start.release();
        expect(await firstResult.promise).toContain('routed page contents');
        expect(requests).toEqual([
            { spaceId: projectId, place: execution!.place, attach: attachSelected || undefined },
        ]);
        expect(approved).toContain(new URL(url).origin);
        socket.ws.close();
        await waitFor(() => execution!.lifetime.aborted, 'lost controller revoked the captured execution');
        disconnected.release();
        expect(await secondResult.promise).toContain('Browser admission is unavailable');
        expect(local).toEqual([]);
    },
    20_000
);

interface OpenedControlSocket {
    ws: WebSocket;
    received: unknown[];
    closed: Promise<{ code: number; reason: string }>;
}

async function openControlSocket(
    baseUrl: string,
    machineId: string,
    token: string,
    options: { subprotocol?: string | null; rest?: string; includeProtocolHeader?: boolean } = {}
): Promise<OpenedControlSocket> {
    const rest = options.rest ?? REMOTE_BROWSER_CONTROL_REST;
    const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/v1/machines/${encodeURIComponent(machineId)}/daemon/v1/${rest}`;
    const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        ...(options.includeProtocolHeader !== false && {
            'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
        }),
    };
    const subprotocol = options.subprotocol === undefined ? REMOTE_BROWSER_CONTROL_SUBPROTOCOL : options.subprotocol;
    const ws = new WebSocket(wsUrl, {
        ...(subprotocol ? { protocols: [subprotocol] } : {}),
        headers,
    } as unknown as string[]);
    const received: unknown[] = [];
    const closedDeferred = Promise.withResolvers<{ code: number; reason: string }>();
    ws.onmessage = event => {
        if (typeof event.data === 'string') {
            try {
                received.push(JSON.parse(event.data));
            } catch {
                received.push(event.data);
            }
        } else {
            received.push(event.data);
        }
    };
    ws.onclose = event => closedDeferred.resolve({ code: event.code, reason: event.reason });

    await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error('WebSocket failed to open'));
        ws.onclose = event => {
            closedDeferred.resolve({ code: event.code, reason: event.reason });
            reject(new Error(`WebSocket closed before open (${event.code})`));
        };
    });
    ws.onclose = event => closedDeferred.resolve({ code: event.code, reason: event.reason });
    return { ws, received, closed: closedDeferred.promise };
}

async function expectUpgradeStatus(
    baseUrl: string,
    machineId: string,
    token: string,
    expectedStatus: number,
    options: { subprotocol?: string | null; rest?: string; includeProtocolHeader?: boolean } = {}
): Promise<void> {
    const rest = options.rest ?? REMOTE_BROWSER_CONTROL_REST;
    const res = await fetch(`${baseUrl}/v1/machines/${encodeURIComponent(machineId)}/daemon/v1/${rest}`, {
        method: 'GET',
        headers: {
            authorization: `Bearer ${token}`,
            connection: 'Upgrade',
            upgrade: 'websocket',
            'sec-websocket-version': '13',
            'sec-websocket-key': Buffer.from('0123456789abcdef').toString('base64'),
            ...(options.includeProtocolHeader !== false && {
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
            }),
            ...(options.subprotocol !== null && {
                'sec-websocket-protocol': options.subprotocol ?? REMOTE_BROWSER_CONTROL_SUBPROTOCOL,
            }),
        },
    });
    expect(res.status).toBe(expectedStatus);
    await res.body?.cancel().catch(() => undefined);
}

async function pairDedicatedWorker(
    f: Awaited<ReturnType<typeof fixture>>,
    name: string
): Promise<{ workerStore: WorkerStore; membership: WorkerMembership }> {
    const workerDir = tempDir('rbc-worker-');
    const workerStore = new WorkerStore(workerDir);
    cleanup.push(() => workerStore.close());

    const pairCode = (await f.store.db.write(tx => f.machines.createPairing(tx, f.client.principal))).code;
    const paired = await f.store.db.write(tx =>
        f.machines.pair(tx, {
            code: pairCode,
            machineKey: crypto.randomUUID(),
            name,
            platform: 'darwin',
            arch: process.arch,
        })
    );
    await f.store.db.write(tx =>
        f.machines.update(tx, f.client.principal, paired.machine.id, { controllerRequired: true }, false)
    );
    const membership: WorkerMembership = {
        backendId: f.backendId,
        url: f.url,
        machineId: paired.machine.id,
        token: paired.credential.token,
        ca: null,
        createdAt: Date.now(),
    };
    workerStore.saveMembership(membership);
    workerStore.assignProject('prj_1', f.backendId, f.space.id);
    return { workerStore, membership };
}

async function issueApprovedDesktopToken(f: Awaited<ReturnType<typeof fixture>>, name: string): Promise<string> {
    return f.store.db.write(async tx => {
        const issued = await f.store.issue(tx, { backendId: f.backendId, kind: 'client', userId: f.user.id });
        const trust = new BackendClientTrust(f.store);
        const approverCred = await f.store.credentialId(tx, f.client.token);
        const newCred = await f.store.credentialId(tx, issued.token);
        const req = await trust.request(tx, f.user.id, newCred, { name });
        const code = await trust.code(tx, f.user.id, approverCred, req.id);
        expect(await trust.confirm(tx, f.user.id, newCred, req.id, code.code)).toBe(true);
        return issued.token;
    });
}

describe('Scoped remote Desktop browser controller transport (CLO-1032)', () => {
    test('enforces owner/desktop auth, separates two Desktops under one user, binds grants past HTTP finish, and isolates local BrowserBroker', async () => {
        const f = await fixture();
        const { workerStore, membership } = await pairDedicatedWorker(f, 'Control Worker 1');
        const desktop2Token = await issueApprovedDesktopToken(f, 'Desktop 2');

        // Unapproved desktop token for the same owner.
        const unapprovedDesktopToken = await f.store.db.write(
            async tx => (await f.store.issue(tx, { backendId: f.backendId, kind: 'client', userId: f.user.id })).token
        );

        // Approved web browser session (`bs:*`) for the same owner: must still be refused (`desktopOnly`).
        const webToken = await f.store.db.write(async tx => {
            const auth = new BackendAuth(f.store);
            const trust = new BackendClientTrust(f.store);
            const approverCred = await f.store.credentialId(tx, f.client.token);
            const session = await auth.openSession(tx, f.user.id, 'https://web.example.test');
            const webCred = await f.store.credentialId(tx, session.apiToken);
            const req = await trust.request(tx, f.user.id, webCred, { name: 'Web Browser' });
            const code = await trust.code(tx, f.user.id, approverCred, req.id);
            expect(await trust.confirm(tx, f.user.id, webCred, req.id, code.code)).toBe(true);
            return session.apiToken;
        });

        // Approved non-owner Space member desktop: must be refused (`ownerOnly`).
        const memberDesktopToken = await f.store.db.write(async tx => {
            const created = await f.store.createUser(tx, f.admin.principal, 'Member');
            await f.store.setMembership(tx, f.admin.principal, f.team.id, created.user.id, 'member');
            const trust = new BackendClientTrust(f.store);
            const pairing = await f.machines.createPairing(tx, created.credential.principal);
            const host = await f.machines.pair(tx, {
                code: pairing.code,
                machineKey: crypto.randomUUID(),
                name: 'Member Host',
                platform: 'linux',
                arch: process.arch,
            });
            const memberCred = await f.store.credentialId(tx, created.credential.token);
            const req = await trust.request(tx, created.user.id, memberCred, { name: 'Member Desktop' });
            const code = await trust.physicalCode(tx, host.credential.token, req.id);
            expect(await trust.confirm(tx, created.user.id, memberCred, req.id, code.code)).toBe(true);
            return created.credential.token;
        });

        // Local singleton BrowserBroker stays completely separate from remote controller registrations.
        const broker = new BrowserBroker(5_000);
        cleanup.push(() => broker.stop());
        const localSent: unknown[] = [];
        let localClosed = false;
        const localConnection: BrowserConnection = {
            send: message => localSent.push(message),
            close: () => {
                localClosed = true;
            },
        };
        broker.connect(localConnection);
        broker.hello(localConnection, {
            type: 'hello',
            version: BROWSER_CONTRACT_VERSION,
            actions: [...BROWSER_ACTION_TYPES],
        });

        const registry = new RemoteBrowserControllerRegistry();
        cleanup.push(() => registry.closeAll());
        const resultsByController = new Map<string, BrowserResultMessage[]>();
        const statesByController = new Map<string, BrowserStateMessage[]>();
        const grants: CloudExecutionGrant[] = [];

        const handler = createWorkerTunnelHandler(
            { browser: broker } as Services,
            workerStore,
            async (_req, actor) => {
                const authority = authenticatedWorkerAuthority(actor);
                if (!authority?.acquireExecutionGrant) return Response.json({ ok: false }, { status: 403 });
                const grant = await authority.acquireExecutionGrant('prj_1');
                grants.push(grant);
                return Response.json({ ok: true, grantId: grant.grantId, clientId: grant.clientId });
            },
            undefined,
            undefined,
            session =>
                registry.bind(session, s => ({
                    onResult: msg => {
                        const list = resultsByController.get(s.scope.controllerId) ?? [];
                        list.push(msg);
                        resultsByController.set(s.scope.controllerId, list);
                    },
                    onState: msg => {
                        const list = statesByController.get(s.scope.controllerId) ?? [];
                        list.push(msg);
                        statesByController.set(s.scope.controllerId, list);
                    },
                }))
        );

        const stopWorker = connectWorkspace(membership, handler, undefined, {
            backoffMs: 25,
            maxBackoffMs: 100,
            remoteBrowserControl: true,
        });
        cleanup.push(stopWorker);

        // Wait until worker is ready and advertising remote-browser-control.
        await waitFor(async () => {
            const health = await fetch(`${f.url}/v1/machines/${membership.machineId}/daemon/v1/health`, {
                headers: {
                    authorization: `Bearer ${f.client.token}`,
                    'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                },
            });
            if (health.status !== 200) return false;
            const body = (await health.json()) as { workspace?: { operations?: string[] } };
            return body.workspace?.operations?.includes(REMOTE_BROWSER_CONTROL_OPERATION) === true;
        }, 'worker advertises remote-browser-control');

        // Auth & route policy denials on the real relay.
        // Non-owner without machine grant is refused at workspace auth (404); even with a direct non-owner actor, worker refuses (403).
        await expectUpgradeStatus(f.url, membership.machineId, memberDesktopToken, 404);
        const directNonOwner = await handler(
            {
                operation: REMOTE_BROWSER_CONTROL_OPERATION,
                method: 'GET',
                target: REMOTE_BROWSER_CONTROL_PATH,
                transport: 'websocket',
                ownerOnly: true,
            },
            {
                headers: {},
                body: new ReadableStream<Uint8Array>(),
                signal: new AbortController().signal,
                membership,
                actor: { userId: 'usr_member', owner: false, spaceIds: [f.space.id] },
                requestId: crypto.randomUUID(),
                operations: [REMOTE_BROWSER_CONTROL_OPERATION],
            }
        );
        expect(directNonOwner.status).toBe(403);
        await expectUpgradeStatus(f.url, membership.machineId, webToken, 403);
        await expectUpgradeStatus(f.url, membership.machineId, unapprovedDesktopToken, 403);
        await expectUpgradeStatus(f.url, membership.machineId, f.client.token, 400, { subprotocol: null });
        await expectUpgradeStatus(f.url, membership.machineId, f.client.token, 400, { rest: 'browser/control' });

        // Connect Desktop 1 and Desktop 2 under the same owner account simultaneously.
        const sock1 = await openControlSocket(f.url, membership.machineId, f.client.token);
        const sock2 = await openControlSocket(f.url, membership.machineId, desktop2Token);
        cleanup.push(() => {
            sock1.ws.close();
            sock2.ws.close();
        });

        sock1.ws.send(
            JSON.stringify({ type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] })
        );
        sock2.ws.send(
            JSON.stringify({ type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] })
        );

        await waitFor(
            () => registry.size === 2 && registry.listScopes().every(s => registry.get(s)?.hello !== undefined),
            'both desktop controllers registered'
        );
        const scopes = registry.listScopes();
        expect(scopes).toHaveLength(2);
        expect(scopes[0]!.clientId).not.toBe(scopes[1]!.clientId);
        expect(isOpaqueClientId(scopes[0]!.clientId)).toBe(true);
        expect(isOpaqueClientId(scopes[1]!.clientId)).toBe(true);

        // Local singleton BrowserBroker must remain untouched.
        expect(broker.connected).toBe(true);
        expect(localClosed).toBe(false);
        expect(localSent).toEqual([]);

        // Start an ordinary HTTP request from Desktop 1 that mints a CloudExecutionGrant; HTTP finishes immediately.
        const cmdRes = await fetch(`${f.url}/v1/machines/${membership.machineId}/daemon/v1/health`, {
            headers: {
                authorization: `Bearer ${f.client.token}`,
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
            },
        });
        expect(cmdRes.status).toBe(200);
        const grant1 = grants[0]!;
        cleanup.push(() => grant1.release());

        // Scoped registration survives the finished HTTP request and resolves ONLY Desktop 1 (never Desktop 2).
        const resolved1 = registry.resolveForGrant(grant1);
        expect(resolved1).toBeDefined();
        expect(resolved1!.scope.clientId).toBe(grant1.clientId);
        const otherScope = scopes.find(s => s.clientId !== grant1.clientId)!;
        const resolved2 = registry.get(otherScope)!;
        expect(resolved2).not.toBe(resolved1);

        // Send a strictly browser-scoped action over Desktop 1's session with exact registered place.
        resolved1!.send({
            type: 'action',
            actionId: 'act_1',
            leaseId: 'lse_1',
            runId: 'run_1',
            chatId: 'cht_1',
            spaceId: 'prj_1',
            place: { folderId: 'fld_1', workspaceId: 'wsp_1' },
            action: { type: 'open', url: 'https://example.test/' },
        });
        await waitFor(() => sock1.received.length === 1, 'desktop 1 received action');
        expect(sock1.received[0]).toMatchObject({
            type: 'action',
            actionId: 'act_1',
            leaseId: 'lse_1',
            place: { folderId: 'fld_1', workspaceId: 'wsp_1' },
        });
        expect(sock2.received).toEqual([]);

        // Changing worktree/place on an already-bound lease is rejected at the worker boundary.
        expect(() =>
            resolved1!.send({
                type: 'action',
                actionId: 'act_drift',
                leaseId: 'lse_1',
                runId: 'run_1',
                chatId: 'cht_1',
                spaceId: 'prj_1',
                place: { folderId: 'fld_1', workspaceId: 'wsp_2' },
                action: { type: 'observe' },
            })
        ).toThrow('Remote browser lease place mismatch');

        // Desktop 1 replies with result + state.
        sock1.ws.send(
            JSON.stringify({
                type: 'result',
                leaseId: 'lse_1',
                actionId: 'act_1',
                result: { url: 'https://example.test/', title: 'Example', generation: 1, tabId: 'tab_1' },
            })
        );
        sock1.ws.send(JSON.stringify({ type: 'state', leaseId: 'lse_1', state: 'paused' }));
        await waitFor(
            () =>
                (resultsByController.get(resolved1!.scope.controllerId)?.length ?? 0) === 1 &&
                (statesByController.get(resolved1!.scope.controllerId)?.length ?? 0) === 1,
            'worker received result and state'
        );
        expect(resultsByController.get(resolved1!.scope.controllerId)![0]).toMatchObject({
            type: 'result',
            leaseId: 'lse_1',
            actionId: 'act_1',
        });
        expect(statesByController.get(resolved1!.scope.controllerId)![0]).toEqual({
            type: 'state',
            leaseId: 'lse_1',
            state: 'paused',
        });

        // Host computer-use requests are strictly rejected on the worker transport boundary.
        expect(() =>
            resolved1!.send({
                type: 'native-computer',
                actionId: 'act_bad',
                runId: 'run_1',
                chatId: 'cht_1',
                name: 'click',
                arguments: '{}',
            } as unknown as Parameters<RemoteBrowserControllerSession['send']>[0])
        ).toThrow();

        // A disallowed native-computer-result from Desktop 2 closes Desktop 2 fail-closed without affecting Desktop 1.
        sock2.ws.send(JSON.stringify({ type: 'native-computer-result', actionId: 'act_bad', result: 'ok' }));
        await sock2.closed;
        await waitFor(() => resolved2.signal.aborted && registry.size === 1, 'desktop 2 closed fail-closed');
        expect(resolved1!.signal.aborted).toBe(false);
        expect(localClosed).toBe(false);
    });

    test('tears down pending actions on disconnect, replaces same-client cleanly, and closes on revocation, worker peer replacement, and enrollment change', async () => {
        const f = await fixture();
        const { workerStore, membership } = await pairDedicatedWorker(f, 'Lifecycle Worker');
        const desktop2Token = await issueApprovedDesktopToken(f, 'Desktop Revoke');

        const registry = new RemoteBrowserControllerRegistry();
        cleanup.push(() => registry.closeAll());
        const closedReasons: Array<{ id: string; reason: string }> = [];

        const handler = createWorkerTunnelHandler(
            {} as Services,
            workerStore,
            async () => Response.json({ ok: true }),
            undefined,
            undefined,
            session =>
                registry.bind(session, s => ({
                    onClose: reason => closedReasons.push({ id: s.scope.controllerId, reason }),
                }))
        );

        const stopWorker1 = connectWorkspace(membership, handler, undefined, {
            backoffMs: 5_000,
            maxBackoffMs: 5_000,
            remoteBrowserControl: true,
        });
        cleanup.push(stopWorker1);

        await waitFor(async () => {
            const res = await fetch(`${f.url}/v1/machines/${membership.machineId}/daemon/v1/health`, {
                headers: {
                    authorization: `Bearer ${f.client.token}`,
                    'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                },
            });
            return res.status === 200;
        }, 'lifecycle worker online');

        // 1. Pending disconnect: Desktop drops mid-action -> worker session aborts immediately.
        const sock1 = await openControlSocket(f.url, membership.machineId, f.client.token);
        sock1.ws.send(
            JSON.stringify({ type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] })
        );
        await waitFor(() => registry.size === 1, 'session 1 registered');
        const session1 = registry.get(registry.listScopes()[0]!)!;
        const pendingAborted = new Promise<void>(resolve => {
            session1.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        session1.send({
            type: 'action',
            actionId: 'act_pending',
            leaseId: 'lse_pending',
            runId: 'run_1',
            chatId: 'cht_1',
            spaceId: 'prj_1',
            place: { folderId: 'fld_1' },
            action: { type: 'observe' },
        });
        await waitFor(() => sock1.received.length === 1, 'desktop received pending action');
        sock1.ws.close(1000, 'Desktop disconnected mid-action');
        await pendingAborted;
        await waitFor(() => registry.size === 0, 'session 1 unregistered');

        // 2. Same-client reconnect replaces only the prior session and keeps the new one registered.
        const sockA = await openControlSocket(f.url, membership.machineId, f.client.token);
        sockA.ws.send(
            JSON.stringify({ type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] })
        );
        await waitFor(() => registry.size === 1, 'session A registered');
        const sessionA = registry.get(registry.listScopes()[0]!)!;

        const sockB = await openControlSocket(f.url, membership.machineId, f.client.token);
        sockB.ws.send(
            JSON.stringify({ type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] })
        );
        await sockA.closed;
        await waitFor(() => sessionA.signal.aborted && registry.size === 1, 'session A replaced by session B');
        const sessionB = registry.get(registry.listScopes()[0]!)!;
        expect(sessionB.scope.controllerId).not.toBe(sessionA.scope.controllerId);
        expect(sessionB.signal.aborted).toBe(false);

        // 3. Session revocation on Desktop 2 immediately closes its controller socket and unregisters on worker.
        const sockRevoke = await openControlSocket(f.url, membership.machineId, desktop2Token);
        sockRevoke.ws.send(
            JSON.stringify({ type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] })
        );
        await waitFor(() => registry.size === 2, 'desktop 2 registered');
        const sessionRevoke = registry.listScopes().find(s => s.clientId !== sessionB.scope.clientId)!;
        const handleRevoke = registry.get(sessionRevoke)!;

        const revokeRes = await fetch(`${f.url}/v1/session/revoke`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${desktop2Token}`,
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
            },
        });
        expect(revokeRes.status).toBe(200);
        await sockRevoke.closed;
        await waitFor(() => handleRevoke.signal.aborted && registry.size === 1, 'desktop 2 revoked');
        // Desktop 1's session remains completely unaffected by Desktop 2's revocation.
        expect(sessionB.signal.aborted).toBe(false);

        // 4. Worker peer replacement tears down the active controller on the replaced worker immediately.
        const stopWorker2 = connectWorkspace(membership, handler, undefined, {
            backoffMs: 5_000,
            maxBackoffMs: 5_000,
            remoteBrowserControl: true,
        });
        cleanup.push(stopWorker2);
        await sockB.closed;
        await waitFor(() => sessionB.signal.aborted && registry.size === 0, 'peer replacement cleared controller');
        stopWorker1();
        await waitFor(async () => {
            const res = await fetch(`${f.url}/v1/machines/${membership.machineId}/daemon/v1/health`, {
                headers: {
                    authorization: `Bearer ${f.client.token}`,
                    'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                },
            });
            return res.status === 200;
        }, 'replacement worker online');

        // 5. Worker enrollment generation change aborts an active controller session fail-closed.
        const sockEnroll = await openControlSocket(f.url, membership.machineId, f.client.token);
        cleanup.push(() => sockEnroll.ws.close());
        sockEnroll.ws.send(
            JSON.stringify({ type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] })
        );
        await waitFor(() => registry.size === 1, 'enrollment session registered');
        const sessionEnroll = registry.get(registry.listScopes()[0]!)!;
        workerStore.removeMembership(f.backendId);
        await waitFor(() => sessionEnroll.signal.aborted && registry.size === 0, 'enrollment loss cleared controller');
        await sockEnroll.closed;
        expect(
            closedReasons.some(r => r.id === sessionEnroll.scope.controllerId && r.reason === 'enrollment_changed')
        ).toBe(true);
    });

    test('keeps remote-browser-control unadvertised by default, refuses legacy/downgraded peers, isolates different workers, and enforces registry bounds', async () => {
        const f = await fixture();
        const { workerStore: workerStore1, membership: membership1 } = await pairDedicatedWorker(
            f,
            'Default Off Worker'
        );
        const { workerStore: workerStore2, membership: membership2 } = await pairDedicatedWorker(f, 'Second Worker');

        // 1. Default opt-out: worker without `remoteBrowserControl: true` does not advertise it and relay rejects 400.
        const handlerDefault = createWorkerTunnelHandler({} as Services, workerStore1, async () =>
            Response.json({ ok: true })
        );
        const stopDefault = connectWorkspace(membership1, handlerDefault, undefined, {
            backoffMs: 25,
            maxBackoffMs: 100,
        });
        cleanup.push(stopDefault);

        await waitFor(async () => {
            const res = await fetch(`${f.url}/v1/machines/${membership1.machineId}/daemon/v1/health`, {
                headers: {
                    authorization: `Bearer ${f.client.token}`,
                    'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                },
            });
            return res.status === 200;
        }, 'default-off worker online');
        const healthBody = (await (
            await fetch(`${f.url}/v1/machines/${membership1.machineId}/daemon/v1/health`, {
                headers: {
                    authorization: `Bearer ${f.client.token}`,
                    'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                },
            })
        ).json()) as { workspace?: { operations?: string[] } };
        expect(healthBody.workspace?.operations).not.toContain(REMOTE_BROWSER_CONTROL_OPERATION);
        await expectUpgradeStatus(f.url, membership1.machineId, f.client.token, 400);

        // 2. Legacy relay omitting executionGrantVersion: even with remoteBrowserControl=true, worker omits the op.
        const legacyReady = Promise.withResolvers<string[]>();
        const legacyRelay = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch(req, server) {
                if (new URL(req.url).pathname === '/v1/workspace-worker/connect' && server.upgrade(req)) return;
                return new Response('not found', { status: 404 });
            },
            websocket: {
                open(ws) {
                    ws.send(
                        JSON.stringify({
                            type: 'bound',
                            backendId: membership1.backendId,
                            machineId: membership1.machineId,
                            operations: BACKEND_WORKSPACE_LIVE_OPERATIONS,
                        })
                    );
                },
                message(ws, raw) {
                    const msg = JSON.parse(String(raw)) as { type?: string; operations?: string[] };
                    if (msg.type === 'ready') {
                        legacyReady.resolve(msg.operations ?? []);
                        ws.close(1000);
                    }
                },
            },
        });
        cleanup.push(() => legacyRelay.stop(true));
        const stopLegacy = connectWorkspace(
            { ...membership1, url: `http://127.0.0.1:${legacyRelay.port}` },
            handlerDefault,
            undefined,
            { backoffMs: 500, maxBackoffMs: 1000, remoteBrowserControl: true }
        );
        cleanup.push(stopLegacy);
        expect(await legacyReady.promise).not.toContain(REMOTE_BROWSER_CONTROL_OPERATION);

        // 3. Cross-worker isolation & bounded registry quota (maxTotal=1 rejects a 2nd distinct Desktop fail-closed without evicting the 1st).
        const boundedRegistry = new RemoteBrowserControllerRegistry({ maxTotal: 1, maxPerBackend: 1 });
        cleanup.push(() => boundedRegistry.closeAll());
        const desktop2Token = await issueApprovedDesktopToken(f, 'Desktop Overflow');
        const handler2 = createWorkerTunnelHandler(
            {} as Services,
            workerStore2,
            async () => Response.json({ ok: true }),
            undefined,
            undefined,
            session => boundedRegistry.bind(session)
        );
        const stopWorker2 = connectWorkspace(membership2, handler2, undefined, {
            backoffMs: 25,
            maxBackoffMs: 100,
            remoteBrowserControl: true,
        });
        cleanup.push(stopWorker2);

        await waitFor(async () => {
            const res = await fetch(`${f.url}/v1/machines/${membership2.machineId}/daemon/v1/health`, {
                headers: {
                    authorization: `Bearer ${f.client.token}`,
                    'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                },
            });
            return res.status === 200;
        }, 'second worker online');

        const sockFirst = await openControlSocket(f.url, membership2.machineId, f.client.token);
        cleanup.push(() => sockFirst.ws.close());
        sockFirst.ws.send(
            JSON.stringify({ type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] })
        );
        await waitFor(() => boundedRegistry.size === 1, 'bounded controller registered');
        const firstScope = boundedRegistry.listScopes()[0]!;
        const firstSession = boundedRegistry.get(firstScope)!;

        // Different machineId never resolves this controller.
        expect(boundedRegistry.get({ ...firstScope, machineId: membership1.machineId })).toBeUndefined();

        // Worker-side lease-place tracking is strictly bounded per controller.
        for (let i = 0; i < MAX_REMOTE_BROWSER_LEASES_PER_CONTROLLER; i++) {
            firstSession.send({
                type: 'action',
                actionId: `act_cap_${i}`,
                leaseId: `lse_cap_${i}`,
                runId: 'run_1',
                chatId: 'cht_1',
                spaceId: 'prj_1',
                place: { folderId: 'fld_1' },
                action: { type: 'observe' },
            });
        }
        expect(() =>
            firstSession.send({
                type: 'action',
                actionId: 'act_cap_overflow',
                leaseId: 'lse_cap_overflow',
                runId: 'run_1',
                chatId: 'cht_1',
                spaceId: 'prj_1',
                place: { folderId: 'fld_1' },
                action: { type: 'observe' },
            })
        ).toThrow('Too many active remote browser leases');
        firstSession.send({ type: 'end', leaseId: 'lse_cap_0' });
        firstSession.send({
            type: 'action',
            actionId: 'act_cap_reclaimed',
            leaseId: 'lse_cap_reclaimed',
            runId: 'run_1',
            chatId: 'cht_1',
            spaceId: 'prj_1',
            place: { folderId: 'fld_1' },
            action: { type: 'observe' },
        });

        // Second distinct Desktop hits bounded quota (409) without evicting the live controller.
        await expectUpgradeStatus(f.url, membership2.machineId, desktop2Token, 409);
        expect(firstSession.signal.aborted).toBe(false);
        expect(boundedRegistry.size).toBe(1);

        // 4. Relay defense-in-depth: a peer claiming remote-browser-control with executionGrantVersion=0 is rejected by relay.
        const rawPeer = new WebSocket(`${f.url.replace(/^http/, 'ws')}/v1/workspace-worker/connect`, {
            headers: {
                authorization: `Bearer ${membership1.token}`,
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
            },
        } as unknown as string[]);
        cleanup.push(() => rawPeer.close());
        stopDefault();
        await new Promise<void>((resolve, reject) => {
            rawPeer.onmessage = event => {
                const msg = JSON.parse(String(event.data)) as { type?: string };
                if (msg.type === 'bound') {
                    rawPeer.send(
                        JSON.stringify({
                            type: 'ready',
                            backendId: f.backendId,
                            machineId: membership1.machineId,
                            operations: ['health', REMOTE_BROWSER_CONTROL_OPERATION],
                            workspaceRevision: WORKSPACE_CONTRACT_REVISION,
                            executionGrantVersion: 0,
                        })
                    );
                    resolve();
                }
            };
            rawPeer.onerror = () => reject(new Error('Raw peer failed'));
        });
        // Wait for relay to process ready frame, then verify upgrade is still refused (400).
        await new Promise(resolve => setTimeout(resolve, 40));
        await expectUpgradeStatus(f.url, membership1.machineId, f.client.token, 400);
        // Ensure REMOTE_BROWSER_CONTROL_PATH matches constant used by relay/worker.
        expect(REMOTE_BROWSER_CONTROL_PATH).toBe(`/v1/${REMOTE_BROWSER_CONTROL_REST}`);
    });
});
