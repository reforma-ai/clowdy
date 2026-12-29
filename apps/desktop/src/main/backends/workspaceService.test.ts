import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    BROWSER_TUNNEL_OPERATION,
    PROTOCOL_VERSION,
    REMOTE_BROWSER_CONTROL_OPERATION,
} from '@clowdy/protocol';
import { afterEach, expect, it, vi } from 'vitest';

import { CloudBrowserTunnelError } from '../remote/browserCloudProxy';
import { type CloudBrowserControlClient } from '../remote/browserControlCloud';
import { openSshBrowserProxy } from '../remote/browserSshProxy';
import { CloudSocketError } from '../remote/cloudSocket';
import { BackendPool } from './client';
import { BackendSecrets } from './secrets';
import { BackendService, type BackendServiceDeps } from './service';
import { ConnectionStore } from './store';

import type { BrowserCarrier } from '../remote/connection';
import type { RemoteBrowserRoute } from '../remote/service';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    cleanups.length = 0;
});

async function fixture(
    options: {
        multipleMachines?: boolean;
        legacyBinding?: boolean;
        sshBrowserRoute?: BackendServiceDeps['sshBrowserRoute'];
        cloudBrowserEnabled?: boolean;
        openCloudBrowserProxy?: BackendServiceDeps['openCloudBrowserProxy'];
        remoteBrowserControlEnabled?: boolean;
        openCloudBrowserControl?: BackendServiceDeps['openCloudBrowserControl'];
        workspaceOperations?: readonly string[] | ((machineId: string) => readonly string[] | undefined);
        workspaceIdentityRecheckMs?: number;
    } = {}
) {
    const dir = await mkdtemp(path.join(tmpdir(), 'workspace-service-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    let bindingState: unknown;
    const bindingPaths: string[] = [];
    let userId = 'user';
    let backendId = 'backend';
    let releases = 0;
    let releasePause: Promise<void> | undefined;
    let releaseEntered: (() => void) | undefined;
    let pause: Promise<void> | undefined;
    let entered: (() => void) | undefined;
    const token = 'fixture_credential_1234567890';
    let revoked = false;
    let machineHealthRevoked = false;
    let offline = false;
    let identityRateLimited = false;
    let identityCalls = 0;
    let serversPause: Promise<void> | undefined;
    let serversEntered: (() => void) | undefined;
    let directoryOffline = false;
    let access = 'owner';
    const previewRequests: unknown[] = [];
    let sessionCounter = 0;
    const sessions = new Map<string, string>();
    const server = createServer(async (req, res) => {
        if (offline) {
            res.writeHead(503).end();
            return;
        }
        if (revoked) {
            res.writeHead(403).end();
            return;
        }
        if (req.headers.authorization !== `Bearer ${token}`) {
            res.writeHead(401).end();
            return;
        }
        res.setHeader('content-type', 'application/json');
        if (req.url === '/v1/identity') {
            identityCalls++;
            entered?.();
            await pause;
            if (identityRateLimited) {
                res.writeHead(429).end(JSON.stringify({ error: 'rate_limited', message: 'Too many requests' }));
                return;
            }
            res.end(
                JSON.stringify({
                    backendId,
                    protocol: 1,
                    principal: { kind: 'client', userId, backendId: 'backend' },
                })
            );
        } else if (
            req.url === '/v1/machines/machine' ||
            (options.multipleMachines && /^\/v1\/machines\/[^/]+$/.test(req.url ?? ''))
        ) {
            const id = req.url!.split('/')[3]!;
            if (directoryOffline) res.writeHead(503).end();
            else res.end(JSON.stringify({ id, workspace: { access } }));
        } else if (req.url === '/v1/spaces/space/chats')
            res.end(JSON.stringify([{ id: 'chat', spaceId: 'space', machineId: 'machine' }]));
        else if (req.url?.endsWith('/binding') || req.url?.endsWith('/binding/status')) {
            bindingPaths.push(req.url!);
            res.end(
                JSON.stringify(
                    bindingState ?? {
                        state: 'ready',
                        projectId: 'project',
                        chatId: 'local-chat',
                        folder: { id: 'folder', path: '/worker/project' },
                        backendSecret: 'must-not-escape',
                    }
                )
            );
        } else if (req.url === '/v1/users') res.end('[{"id":"user","name":"Member"}]');
        else if (req.url?.startsWith('/v1/machines/') && req.url.includes('/daemon/v1/')) {
            const machineId = req.url.split('/')[3]!;
            if (!options.multipleMachines && machineId !== 'machine') {
                res.writeHead(404).end();
                return;
            }
            if (req.url.endsWith('/servers')) {
                serversEntered?.();
                await serversPause;
                res.end(
                    JSON.stringify({
                        servers: [{ name: 'web', url: 'http://localhost:3000/app/start?mode=dev', status: 'external' }],
                    })
                );
            } else if (req.url.endsWith('/events')) {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                res.write('id: 1\ndata: live\n\n');
            } else if (req.url.endsWith('/health')) {
                if (machineHealthRevoked) {
                    res.writeHead(403).end();
                    return;
                }
                const ops =
                    typeof options.workspaceOperations === 'function'
                        ? options.workspaceOperations(machineId)
                        : options.workspaceOperations;
                res.end(
                    JSON.stringify({
                        ok: true,
                        machine: machineId,
                        ...(ops ? { workspace: { operations: ops, revision: 2 } } : {}),
                    })
                );
            } else {
                res.end(JSON.stringify({ ok: true, machine: machineId }));
            }
        } else if (req.url === '/v1/session/revoke') {
            releases++;
            releaseEntered?.();
            await releasePause;
            res.end('{"ok":true}');
        } else {
            res.writeHead(404).end();
        }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    });
    const store = new ConnectionStore(dir);
    await store.load();
    const secrets = new BackendSecrets(path.join(dir, 'secrets'), {
        isAsyncEncryptionAvailable: async () => true,
        encryptStringAsync: async value => Buffer.from(value),
        decryptStringAsync: async value => ({ result: value.toString() }),
    });
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const service = new BackendService({
        store,
        secrets,
        pool: new BackendPool(),
        sshBrowserRoute: options.sshBrowserRoute,
        cloudBrowserEnabled: options.cloudBrowserEnabled,
        openCloudBrowserProxy: options.openCloudBrowserProxy,
        remoteBrowserControlEnabled: options.remoteBrowserControlEnabled,
        openCloudBrowserControl: options.openCloudBrowserControl,
        workspaceIdentityRecheckMs: options.workspaceIdentityRecheckMs,
        daemon: async () => async () => ({ status: 200, body: { memberships: [] } }),
    });
    const connection = await service.addRemote({ name: 'Fixture', url, token });
    cleanups.push(async () => {
        await service.stopWorkspace(connection.id);
        service.dispose();
    });
    const selection = { connectionId: connection.id, backendId: 'backend', userId: 'user', machineId: 'machine' };
    return {
        service,
        previewRequests,
        setBinding: (binding: unknown) => {
            bindingState = binding;
        },
        bindingPaths,
        pauseServers: () => {
            let resume!: () => void;
            serversPause = new Promise<void>(resolve => {
                resume = resolve;
            });
            const waiting = new Promise<void>(resolve => {
                serversEntered = resolve;
            });
            return { waiting, resume };
        },
        selection,
        denyWorkspace: () => {
            access = 'none';
        },
        secrets,
        releases: () => releases,
        pauseRelease: () => {
            let resume!: () => void;
            releasePause = new Promise<void>(resolve => {
                resume = resolve;
            });
            const waiting = new Promise<void>(resolve => {
                releaseEntered = resolve;
            });
            return { waiting, resume };
        },
        setAccess: (value: string) => {
            access = value;
        },
        offline: () => {
            offline = true;
        },
        directoryOffline: () => {
            directoryOffline = true;
        },
        revoke: () => {
            revoked = true;
        },
        revokeMachineHealth: () => {
            machineHealthRevoked = true;
        },
        changeUser: () => {
            userId = 'other';
        },
        changeBackend: () => {
            backendId = 'other-backend';
        },
        identityCalls: () => identityCalls,
        rateLimitIdentity: (value: boolean) => {
            identityRateLimited = value;
        },
        pauseIdentity: () => {
            let resume!: () => void;
            pause = new Promise<void>(resolve => {
                resume = resolve;
            });
            const waiting = new Promise<void>(resolve => {
                entered = resolve;
            });
            return { waiting, resume };
        },
    };
}

it('opens the selected saved workspace and reads through its local credential', async () => {
    const f = await fixture();
    const workspace = await f.service.openWorkspace(f.selection);
    const address = workspace.address!;
    const result = await fetch(`${address.url}/v1/health`, { headers: { authorization: `Bearer ${address.token}` } });
    expect([workspace.status, await result.json()]).toEqual(['connected', { ok: true, machine: 'machine' }]);
});

it.each(['remove', 'signOut'] as const)('stops an active stream immediately on %s', async operation => {
    const f = await fixture();
    const workspace = await f.service.openWorkspace(f.selection);
    const address = workspace.address!;
    const stream = await fetch(`${address.url}/v1/events`, { headers: { authorization: `Bearer ${address.token}` } });
    const reader = stream.body!.getReader();
    await reader.read();
    const mutation = f.service[operation](f.selection.connectionId);
    expect(workspace.address).toBeUndefined();
    await mutation;
    expect(
        await reader
            .read()
            .then(value => value.done)
            .catch(() => true)
    ).toBe(true);
});

it('refuses a different saved account selection', async () => {
    const f = await fixture();
    await expect(f.service.openWorkspace({ ...f.selection, userId: 'other' })).rejects.toThrow();
});

it('does not use a cached credential after durable sign-out', async () => {
    const f = await fixture();
    await f.secrets.remove(f.selection.connectionId);
    const workspace = await f.service.openWorkspace(f.selection);
    expect(workspace.status).toBe('revoked');
});

it('rejects a changed remote identity without publishing a usable workspace', async () => {
    const f = await fixture();
    f.changeUser();
    await expect(f.service.openWorkspace(f.selection)).rejects.toThrow();
});

it('does not publish an open whose selection was stopped during identity resolution', async () => {
    const f = await fixture();
    const paused = f.pauseIdentity();
    const opening = f.service.openWorkspace(f.selection);
    const result = expect(opening).rejects.toThrow();
    await paused.waiting;
    const stopped = f.service.stopWorkspace(f.selection.connectionId);
    paused.resume();
    await stopped;
    await result;
});

it('rejects reopening while sign-out owns the selected connection', async () => {
    const f = await fixture();
    await f.service.openWorkspace(f.selection);
    const signOut = f.service.signOut(f.selection.connectionId);
    const replacement = expect(f.service.openWorkspace(f.selection)).rejects.toThrow();
    await signOut;
    await replacement;
});

it('rejects a malformed selection without touching a connection', async () => {
    const f = await fixture();
    await expect(f.service.openWorkspace({ connectionId: 'x' } as never)).rejects.toThrow('Select a saved connection');
    await expect(f.service.openWorkspace(undefined as never)).rejects.toThrow('Select a saved connection');
});

it('removes a connection even while its workspace waits on a hung identity answer', async () => {
    const f = await fixture();
    const sibling = await f.service.createWorkspaceContext().open(f.selection);
    const hung = f.pauseIdentity();
    const opening = f.service.createWorkspaceContext().open(f.selection);
    const refused = opening.then(
        () => 'opened',
        () => 'rejected'
    );
    await hung.waiting;
    await f.service.remove(f.selection.connectionId);
    expect((await f.service.list()).some(c => c.id === f.selection.connectionId)).toBe(false);
    expect(sibling.address).toBeUndefined();
    hung.resume();
    expect(await refused).toBe('rejected');
}, 15_000);

it('connects a remote machine through the backend with trusted status updates', async () => {
    const f = await fixture();
    const states: string[] = [];
    const workspace = await f.service.openWorkspace(f.selection, state => states.push(state));
    const address = workspace.address!;
    const response = await fetch(`${address.url}/v1/health`, { headers: { authorization: `Bearer ${address.token}` } });
    expect([states, await response.json()]).toEqual([['connecting', 'connected'], { ok: true, machine: 'machine' }]);
    f.revoke();
    await fetch(`${address.url}/v1/health`, { headers: { authorization: `Bearer ${address.token}` } });
    await vi.waitFor(() => expect(states.at(-1)).toBe('revoked'));
});

it('refuses changed account identity without switching to a different machine', async () => {
    const f = await fixture();
    f.changeUser();
    await expect(f.service.openWorkspace(f.selection)).rejects.toThrow();
});

it('contains trusted status listener errors and suppresses old generation events', async () => {
    const f = await fixture();
    const old: string[] = [];
    await f.service.openWorkspace(f.selection, state => old.push(state));
    const current = await f.service.openWorkspace(f.selection, () => {
        throw new Error('listener');
    });
    expect([current.status, old]).toEqual(['connected', ['connecting', 'connected']]);
});

it('keeps the selected machine immutable on the backend', async () => {
    const f = await fixture();
    const workspace = await f.service.openWorkspace({ ...f.selection, machineId: 'other-machine' });
    expect(workspace.status).toBe('revoked');
});

it('selects canonical machine authority', async () => {
    const f = await fixture();
    expect(await f.service.selectWorkspace(f.selection.connectionId, 'machine')).toEqual(f.selection);
    f.setAccess('member');
    expect(await f.service.selectWorkspace(f.selection.connectionId, 'machine')).toEqual(f.selection);
    f.denyWorkspace();
    await expect(f.service.selectWorkspace(f.selection.connectionId, 'machine')).rejects.toThrow();
    await expect(f.service.selectWorkspace(f.selection.connectionId, '../other')).rejects.toThrow();
});

async function readMachine(workspace: Awaited<ReturnType<BackendService['openWorkspace']>>) {
    const address = workspace.address!;
    const response = await fetch(`${address.url}/v1/health`, {
        headers: { authorization: `Bearer ${address.token}` },
    });
    return response.json();
}

it('keeps parallel machines and same-machine contexts independent of legacy replacement and context stop', async () => {
    const f = await fixture({ multipleMachines: true });
    const first = f.service.createWorkspaceContext();
    const second = f.service.createWorkspaceContext();
    const sameMachine = f.service.createWorkspaceContext();
    const [a, b, c] = await Promise.all([
        first.open(f.selection),
        second.open({ ...f.selection, machineId: 'second' }),
        sameMachine.open(f.selection),
    ]);
    const oldLegacy = await f.service.openWorkspace(f.selection);
    const legacy = await f.service.openWorkspace(f.selection);
    expect(oldLegacy.address).toBeUndefined();
    expect(new Set([a.address?.url, b.address?.url, c.address?.url, legacy.address?.url]).size).toBe(4);
    expect(await Promise.all([readMachine(a), readMachine(b), readMachine(c)])).toEqual([
        { ok: true, machine: 'machine' },
        { ok: true, machine: 'second' },
        { ok: true, machine: 'machine' },
    ]);
    await first.stop();
    expect(a.address).toBeUndefined();
    expect(await readMachine(b)).toEqual({ ok: true, machine: 'second' });
    expect(await readMachine(c)).toEqual({ ok: true, machine: 'machine' });
    await f.service.stopWorkspace(f.selection.connectionId);
    expect([b.address, c.address, legacy.address]).toEqual([undefined, undefined, undefined]);
});

it('replaces only its own context and refuses a superseded in-flight open', async () => {
    const f = await fixture({ multipleMachines: true });
    const context = f.service.createWorkspaceContext();
    const sibling = await f.service.createWorkspaceContext().open(f.selection);
    const paused = f.pauseIdentity();
    const opening = context.open(f.selection);
    const rejected = expect(opening).rejects.toThrow();
    await paused.waiting;
    const replacement = context.open({ ...f.selection, machineId: 'second' });
    paused.resume();
    await rejected;
    const current = await replacement;
    expect(await readMachine(current)).toEqual({ ok: true, machine: 'second' });
    expect(await readMachine(sibling)).toEqual({ ok: true, machine: 'machine' });
});

it.each(['signOut', 'remove'] as const)(
    'invalidates every context including an in-flight open on %s',
    async operation => {
        const f = await fixture();
        const a = await f.service.createWorkspaceContext().open(f.selection);
        const b = await f.service.createWorkspaceContext().open(f.selection);
        const paused = f.pauseIdentity();
        const opening = f.service.createWorkspaceContext().open(f.selection);
        const rejected = expect(opening).rejects.toThrow();
        await paused.waiting;
        const mutation = f.service[operation](f.selection.connectionId);
        expect([a.address, b.address]).toEqual([undefined, undefined]);
        paused.resume();
        await mutation;
        await rejected;
    }
);

it('disposes every independent context', async () => {
    const f = await fixture();
    const a = await f.service.createWorkspaceContext().open(f.selection);
    const b = await f.service.createWorkspaceContext().open(f.selection);
    f.service.dispose();
    expect([a.address, b.address]).toEqual([undefined, undefined]);
});

it('keeps sibling operations independent across repeated context stops', async () => {
    const f = await fixture();
    const first = f.service.createWorkspaceContext();
    const sibling = f.service.createWorkspaceContext();
    await first.open(f.selection);
    const [workspace] = await Promise.all([sibling.open(f.selection), first.stop(), first.stop()]);
    expect(await readMachine(workspace)).toEqual({ ok: true, machine: 'machine' });
    await sibling.stop();
});

it('ensureWorkspace idempotently reuses an active enrolled proxy per machine and exposes workspaceAddress without local fallback', async () => {
    const f = await fixture({ multipleMachines: true });
    const statuses: { daemonId: string; status: string }[] = [];
    const off = f.service.onWorkspaceStatus(event => statuses.push(event));
    try {
        const first = await f.service.ensureWorkspace({ connectionId: f.selection.connectionId, machineId: 'machine' });
        const second = await f.service.ensureWorkspace({
            connectionId: f.selection.connectionId,
            machineId: 'machine',
        });
        const other = await f.service.ensureWorkspace({ connectionId: f.selection.connectionId, machineId: 'second' });
        expect(first.daemonId).toBe(`enrolled:${f.selection.connectionId}:machine`);
        expect(second).toEqual(first);
        expect(other.daemonId).toBe(`enrolled:${f.selection.connectionId}:second`);
        expect(other.url).not.toBe(first.url);
        expect(f.service.workspaceAddress(first.daemonId)).toEqual({ url: first.url, token: first.token });
        expect(f.service.workspaceAddress('enrolled:missing:machine')).toBeUndefined();
        await f.service.signOut(f.selection.connectionId);
        expect(f.service.workspaceAddress(first.daemonId)).toBeUndefined();
        expect(statuses.some(s => s.daemonId === first.daemonId && s.status === 'revoked')).toBe(true);
    } finally {
        off();
    }
});

it('pauses outgoing enrolled workspaces and opens a fresh proxy after resuming', async () => {
    const { service, selection } = await fixture();
    const target = { connectionId: selection.connectionId, machineId: selection.machineId };
    const first = await service.ensureWorkspace(target);

    service.setRemoteWorkspacesPaused(true);
    expect(service.workspaceAddress(first.daemonId)).toBeUndefined();
    await expect(service.ensureWorkspace(target)).rejects.toThrow('paused');

    service.setRemoteWorkspacesPaused(false);
    const resumed = await service.ensureWorkspace(target);
    expect(resumed).toMatchObject({ daemonId: first.daemonId, status: 'connected' });
    expect(resumed.token).not.toBe(first.token);
});

const MEMBERSHIP = { backendId: 'backend', machineId: 'machine' };

/** One SSH connection of a device; `reconnect` replaces it with another that may lead to another device. */
async function browserFixture() {
    let route: RemoteBrowserRoute = { state: 'unavailable' };
    let current = new AbortController();
    const asked: string[] = [];
    const connect = (body: unknown = { memberships: [MEMBERSHIP] }) => {
        current.abort();
        const generation = new AbortController();
        current = generation;
        const carrier: BrowserCarrier = {
            signal: generation.signal,
            get: async path => {
                asked.push(path);
                return { kind: 'answer', status: 200, body: JSON.stringify(body) };
            },
            openProxy: signal =>
                openSshBrowserProxy('/unused.sock', AbortSignal.any([generation.signal, signal])).then(proxy => {
                    cleanups.push(proxy.close);
                    return proxy;
                }),
        };
        route = { state: 'available', environmentId: 'env_a', carrier };
        return carrier;
    };
    const f = await fixture({
        multipleMachines: true,
        sshBrowserRoute: ({ backendId, machineId }) =>
            backendId === 'backend' && machineId === 'machine' ? route : { state: 'unsupported' },
    });
    const target = { connectionId: f.selection.connectionId, machineId: 'machine' };
    const { daemonId, url, token } = await f.service.ensureWorkspace(target);
    /** Makes the workspace ask the backend again. */
    const recheck = () => fetch(`${url}/v1/health`, { headers: { authorization: `Bearer ${token}` } });
    const open = (signal = new AbortController().signal) => f.service.openBrowserRoute(daemonId, signal);
    return { ...f, target, daemonId, asked, connect, open, recheck, drop: () => current.abort() };
}

it('opens a browser proxy only for the enrolled device behind the current SSH connection', async () => {
    const f = await browserFixture();
    expect(f.service.browserRouteState(f.daemonId)).toBe('unavailable');
    await expect(f.open()).rejects.toMatchObject({ reason: 'unavailable' });

    f.connect();
    expect(f.service.browserRouteState(f.daemonId)).toBe('available');
    const first = await f.open();
    f.connect();
    expect(first.proxy.signal.aborted).toBe(true);
    expect((await fetch(`http://127.0.0.1:${first.proxy.port}/`)).status).toBe(503);

    const second = await f.open();
    expect(second.deviceKey).toBe(first.deviceKey);
    expect(second.deviceKey).toMatch(/^[a-f0-9]{64}$/);
    expect(second.proxy.port).not.toBe(first.proxy.port);
    expect(f.asked).toEqual(['/v1/backend-worker', '/v1/backend-worker']);
});

it('has no browser route for a relay-only machine or this computer', async () => {
    const f = await browserFixture();
    f.connect();
    const { daemonId } = await f.service.ensureWorkspace({ ...f.target, machineId: 'second' });
    for (const id of [daemonId, 'local']) {
        expect(f.service.browserRouteState(id)).toBe('unsupported');
        await expect(f.service.openBrowserRoute(id, new AbortController().signal)).rejects.toMatchObject({
            reason: 'unsupported',
        });
    }
});

it.each([
    ['another machine', { memberships: [{ ...MEMBERSHIP, machineId: 'second' }] }],
    ['another backend', { memberships: [{ ...MEMBERSHIP, backendId: 'other' }] }],
    ['no memberships', {}],
])('refuses a reconnect that leads to a daemon with %s', async (_what, body) => {
    const f = await browserFixture();
    f.connect();
    await f.open();
    f.connect(body);
    await expect(f.open()).rejects.toMatchObject({ reason: 'unsupported' });
});

it('refuses a browser route when the account does not own the machine or the backend cannot say', async () => {
    const f = await browserFixture();
    f.connect();
    f.denyWorkspace();
    await expect(f.open()).rejects.toMatchObject({ reason: 'unsupported' });
    f.directoryOffline();
    await expect(f.open()).rejects.toMatchObject({ reason: 'unavailable' });
});

it.each(['pause', 'sign-out', 'dispose', 'revocation', 'request'] as const)(
    'ends the browser proxy on %s',
    async how => {
        const f = await browserFixture();
        f.connect();
        const request = new AbortController();
        const { proxy } = await f.open(request.signal);
        if (how === 'pause') f.service.setRemoteWorkspacesPaused(true);
        else if (how === 'dispose') f.service.dispose();
        else if (how === 'request') request.abort();
        else if (how === 'sign-out') await f.service.signOut(f.target.connectionId);
        else {
            f.revoke();
            await f.recheck();
        }
        await vi.waitFor(() => expect(proxy.signal.aborted).toBe(true));
        expect((await fetch(`http://127.0.0.1:${proxy.port}/`)).status).toBe(503);
        // Only a pause can end by itself.
        const state = how === 'request' ? 'available' : how === 'pause' ? 'unavailable' : 'unsupported';
        expect(f.service.browserRouteState(f.daemonId)).toBe(state);
        if (state !== 'available') await expect(f.open()).rejects.toMatchObject({ reason: state });
    }
);

it.each(['request', 'connection', 'workspace'] as const)(
    'refuses at once when the %s ends while the backend stays silent',
    async what => {
        const f = await browserFixture();
        const openProxy = vi.spyOn(f.connect(), 'openProxy');
        const request = new AbortController();
        const reason = new Error('The panel closed');
        const paused = f.pauseIdentity();
        const opening = f.open(request.signal);
        const result = opening.catch(error => error);
        await paused.waiting;
        expect(f.asked).toHaveLength(1);
        if (what === 'request') request.abort(reason);
        else if (what === 'connection') f.drop();
        else f.service.setRemoteWorkspacesPaused(true);

        const error = await result;
        if (what === 'request') expect(error).toBe(reason);
        else expect(error).toMatchObject({ reason: 'unavailable' });
        paused.resume();
        await f.service.selectWorkspace(f.target.connectionId, 'machine');
        expect(openProxy).not.toHaveBeenCalled();
    }
);

it('closes a proxy that was made after the request ended', async () => {
    const f = await browserFixture();
    const carrier = f.connect();
    const made = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    let port = 0;
    vi.spyOn(carrier, 'openProxy').mockImplementation(async () => {
        const proxy = await openSshBrowserProxy('/unused.sock', new AbortController().signal);
        port = proxy.port;
        asked.resolve();
        await made.promise;
        return proxy;
    });
    const request = new AbortController();
    const result = expect(f.open(request.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await asked.promise;
    request.abort();
    made.resolve();
    await result;
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
});

it('has no browser route for a connection that is not saved', async () => {
    const f = await browserFixture();
    f.connect();
    expect(f.service.browserRouteState('enrolled:missing:machine')).toBe('unsupported');
    await f.service.remove(f.target.connectionId);
    expect(f.service.browserRouteState(f.daemonId)).toBe('unsupported');
});

it('ends the browser proxy when its device is enrolled as another machine on the same SSH connection', async () => {
    const f = await browserFixture();
    f.connect();
    const url = (await f.service.list()).find(({ id }) => id === f.target.connectionId)?.url;
    const enroll = (environmentId: string, machineId: string) =>
        f.service.enrollSshDaemon({
            environmentId,
            name: environmentId,
            address: { url: 'http://127.0.0.1:1', token: 'token' },
            daemon: async () => ({ status: 200, body: { memberships: [{ backendId: 'backend', url, machineId }] } }),
            // What the environment held when its connection was made.
            remoteMachineIds: { backend: 'machine' },
        });
    await enroll('env_a', 'machine');
    await enroll('env_b', 'machine');
    const { proxy } = await f.open();

    // Another SSH connection that leaves this machine is not the one that carries the proxy.
    await enroll('env_b', 'other');
    expect(proxy.signal.aborted).toBe(false);

    const paused = f.pauseIdentity();
    const opening = expect(f.open()).rejects.toMatchObject({ reason: 'unsupported' });
    await paused.waiting;
    const enrolling = enroll('env_a', 'second');
    await vi.waitFor(() => expect(proxy.signal.aborted).toBe(true));
    await opening;
    paused.resume();
    expect(await enrolling).toEqual({ backend: 'second' });
    // A reconnect that still brings the old binding does not bring the old machine back.
    expect(await enroll('env_a', 'second')).toEqual({ backend: 'second' });
});

async function cloudBrowserFixture(
    options: {
        sshRoute?: () => RemoteBrowserRoute;
        cloudBrowserEnabled?: boolean;
        workspaceOperations?: readonly string[] | ((machineId: string) => readonly string[] | undefined);
        openCloud?: BackendServiceDeps['openCloudBrowserProxy'];
    } = {}
) {
    const cloudOpens: Array<{ url: string; token: string; machineId: string; ca?: string | null }> = [];
    const openCloud: NonNullable<BackendServiceDeps['openCloudBrowserProxy']> =
        options.openCloud ??
        (async (target, lifetime) => {
            cloudOpens.push({ url: target.url, token: target.token, machineId: target.machineId, ca: target.ca });
            const proxy = await openSshBrowserProxy('/unused-cloud.sock', lifetime);
            cleanups.push(proxy.close);
            return proxy;
        });
    const f = await fixture({
        multipleMachines: true,
        cloudBrowserEnabled: options.cloudBrowserEnabled ?? true,
        workspaceOperations: options.workspaceOperations ?? BACKEND_WORKSPACE_LIVE_OPERATIONS,
        sshBrowserRoute: options.sshRoute
            ? ({ backendId, machineId }) =>
                  backendId === 'backend' && machineId === 'machine' ? options.sshRoute!() : { state: 'unsupported' }
            : undefined,
        openCloudBrowserProxy: openCloud,
    });
    const target = { connectionId: f.selection.connectionId, machineId: 'machine' };
    const { daemonId, url, token } = await f.service.ensureWorkspace(target);
    const recheck = () => fetch(`${url}/v1/health`, { headers: { authorization: `Bearer ${token}` } });
    const open = (signal = new AbortController().signal) => f.service.openBrowserRoute(daemonId, signal);
    return { ...f, target, daemonId, cloudOpens, open, recheck };
}

it('opens an advertised Cloud native browser route for a relay-only macOS device without SSH', async () => {
    const f = await cloudBrowserFixture();
    expect(f.service.browserRouteState(f.daemonId)).toBe('available');
    const route = await f.open();
    expect(route.deviceKey).toMatch(/^[a-f0-9]{64}$/);
    expect(route.proxy.signal.aborted).toBe(false);
    expect(f.cloudOpens).toHaveLength(1);
    expect(f.cloudOpens[0]).toMatchObject({ machineId: 'machine', token: 'fixture_credential_1234567890' });

    // Local computer remains outside remote device routing.
    expect(f.service.browserRouteState('local')).toBe('unsupported');
});

it('prefers a verified SSH route when available, falls back to Cloud on open/retry while SSH is down, and never swaps a live Cloud tab when SSH returns', async () => {
    let sshState: RemoteBrowserRoute = { state: 'unavailable' };
    let sshOpens = 0;
    const makeSshAvailable = () => {
        const gen = new AbortController();
        const carrier: BrowserCarrier = {
            signal: gen.signal,
            get: async () => ({ kind: 'answer', status: 200, body: JSON.stringify({ memberships: [MEMBERSHIP] }) }),
            openProxy: signal => {
                sshOpens++;
                return openSshBrowserProxy('/unused-ssh.sock', AbortSignal.any([gen.signal, signal])).then(proxy => {
                    cleanups.push(proxy.close);
                    return proxy;
                });
            },
        };
        sshState = { state: 'available', environmentId: 'env_a', carrier };
        return gen;
    };

    const f = await cloudBrowserFixture({ sshRoute: () => sshState });

    // 1. SSH is temporarily down -> Cloud route is available and opens with the device's stable key.
    expect(f.service.browserRouteState(f.daemonId)).toBe('available');
    const cloudRoute = await f.open();
    expect(f.cloudOpens).toHaveLength(1);
    expect(sshOpens).toBe(0);

    // 2. SSH comes back while Cloud tab is live -> live Cloud proxy stays untouched (no background swap).
    const sshGen = makeSshAvailable();
    expect(cloudRoute.proxy.signal.aborted).toBe(false);

    // 3. A subsequent open prefers the verified SSH route and preserves the exact same deviceKey.
    const sshRoute = await f.open();
    expect(sshOpens).toBe(1);
    expect(f.cloudOpens).toHaveLength(1);
    expect(sshRoute.deviceKey).toBe(cloudRoute.deviceKey);

    // 4. SSH drops -> live SSH proxy aborts with 503; retry opens Cloud while SSH is down.
    sshGen.abort();
    sshState = { state: 'unavailable' };
    expect(sshRoute.proxy.signal.aborted).toBe(true);
    expect((await fetch(`http://127.0.0.1:${sshRoute.proxy.port}/`)).status).toBe(503);
    const retryCloud = await f.open();
    expect(f.cloudOpens).toHaveLength(2);
    expect(retryCloud.deviceKey).toBe(sshRoute.deviceKey);
});

it('keeps hosted fallback for older workers, older relays, and non-macOS shells', async () => {
    // Older worker: advertises workspace capabilities without `browser-tunnel`.
    const legacyOps = BACKEND_WORKSPACE_LIVE_OPERATIONS.filter(op => op !== BROWSER_TUNNEL_OPERATION);
    const olderWorker = await cloudBrowserFixture({ workspaceOperations: legacyOps });
    expect(olderWorker.service.browserRouteState(olderWorker.daemonId)).toBe('unsupported');
    await expect(olderWorker.open()).rejects.toMatchObject({ reason: 'unsupported' });
    expect(olderWorker.cloudOpens).toHaveLength(0);

    // Older relay: omits `workspace` capabilities from health.
    const olderRelay = await cloudBrowserFixture({ workspaceOperations: () => undefined });
    expect(olderRelay.service.browserRouteState(olderRelay.daemonId)).toBe('unsupported');
    await expect(olderRelay.open()).rejects.toMatchObject({ reason: 'unsupported' });

    // Non-macOS shell (`cloudBrowserEnabled: false`): Cloud route stays disabled.
    const nonMac = await cloudBrowserFixture({ cloudBrowserEnabled: false });
    expect(nonMac.service.browserRouteState(nonMac.daemonId)).toBe('unsupported');
    await expect(nonMac.open()).rejects.toMatchObject({ reason: 'unsupported' });

    // Relay returning 400 (capability missing on worker) maps to `unsupported` and clears cached advertisement.
    const downgraded = await cloudBrowserFixture({
        openCloud: async () => {
            throw new CloudBrowserTunnelError('Not supported', 400);
        },
    });
    await expect(downgraded.open()).rejects.toMatchObject({ reason: 'unsupported' });
});

it.each(['pause', 'sign-out', 'dispose', 'revocation', 'request'] as const)(
    'ends the Cloud browser proxy and holds its port with 503 on %s',
    async how => {
        const f = await cloudBrowserFixture();
        const request = new AbortController();
        const { proxy } = await f.open(request.signal);
        if (how === 'pause') f.service.setRemoteWorkspacesPaused(true);
        else if (how === 'dispose') f.service.dispose();
        else if (how === 'request') request.abort();
        else if (how === 'sign-out') await f.service.signOut(f.target.connectionId);
        else {
            f.revoke();
            await f.recheck();
        }
        await vi.waitFor(() => expect(proxy.signal.aborted).toBe(true));
        expect((await fetch(`http://127.0.0.1:${proxy.port}/`)).status).toBe(503);
        const expectedState = how === 'request' ? 'available' : how === 'pause' ? 'unavailable' : 'unsupported';
        expect(f.service.browserRouteState(f.daemonId)).toBe(expectedState);
        if (expectedState !== 'available') {
            await expect(f.open()).rejects.toMatchObject({ reason: expectedState });
        }
    }
);

it('maps Cloud relay 401/403/404 denials to unsupported and 409/5xx to unavailable', async () => {
    for (const status of [401, 403, 404]) {
        const f = await cloudBrowserFixture({
            openCloud: async () => {
                throw new CloudBrowserTunnelError(`Denied ${status}`, status);
            },
        });
        await expect(f.open()).rejects.toMatchObject({ reason: 'unsupported' });
    }
    for (const status of [409, 502]) {
        const f = await cloudBrowserFixture({
            openCloud: async () => {
                throw new CloudBrowserTunnelError(`Unavailable ${status}`, status);
            },
        });
        await expect(f.open()).rejects.toMatchObject({ reason: 'unavailable' });
    }
});

it('refuses Cloud browser routes when the account is not the machine owner and drops saved device identity on sign-out', async () => {
    const f = await cloudBrowserFixture();
    const keyBefore = f.service.browserDeviceKey(f.daemonId);
    expect(keyBefore).toMatch(/^[a-f0-9]{64}$/);

    f.denyWorkspace();
    await expect(f.open()).rejects.toMatchObject({ reason: 'unsupported' });
    expect(f.cloudOpens).toHaveLength(0);

    await f.service.signOut(f.target.connectionId);
    expect(f.service.browserDeviceKey(f.daemonId)).toBeUndefined();
    expect(f.service.browserRouteState(f.daemonId)).toBe('unsupported');
});

it('holds lost SSH tabs on their error across panel remount and space switches even when Cloud is ready, opening Cloud only on explicit reload', async () => {
    const { DeviceBrowsers } = await import('../browser/deviceBrowsers');
    let sshGen = new AbortController();
    let sshOpens = 0;
    let sshState: RemoteBrowserRoute = {
        state: 'available',
        environmentId: 'env_a',
        carrier: {
            signal: sshGen.signal,
            get: async () => ({ kind: 'answer', status: 200, body: JSON.stringify({ memberships: [MEMBERSHIP] }) }),
            openProxy: signal => {
                sshOpens++;
                return openSshBrowserProxy('/unused-ssh.sock', AbortSignal.any([sshGen.signal, signal])).then(proxy => {
                    cleanups.push(proxy.close);
                    return proxy;
                });
            },
        },
    };
    const f = await cloudBrowserFixture({ sshRoute: () => sshState });

    // Minimal views double matching BrowserViews so we exercise real DeviceBrowsers + real BackendService.
    let profileSeq = 0;
    const createdProfiles: number[] = [];
    const browsers = new DeviceBrowsers({
        routes: {
            state: daemonId => f.service.browserRouteState(daemonId),
            deviceKey: daemonId => f.service.browserDeviceKey(daemonId),
            open: (daemonId, signal) => f.service.openBrowserRoute(daemonId, signal),
        },
        openProfile: async proxy => {
            const id = ++profileSeq;
            createdProfiles.push(id);
            return {
                session: { id } as unknown as import('electron').Session,
                retire: () => proxy.close(),
                clear: async () => undefined,
            };
        },
        createViews: (_window, _session, _daemonId, notify) => {
            let tabs: Array<{ url: string; title: string; space: string | null }> = [];
            let selected: Array<{ space: string | null; index: number }> = [];
            let space: string | null = null;
            const state = () => {
                const chosen = selected.find(item => item.space === space);
                return {
                    tabs: tabs.flatMap((t, index) =>
                        t.space === space
                            ? [
                                  {
                                      id: String(index),
                                      url: t.url,
                                      title: t.title,
                                      loading: false,
                                      canGoBack: false,
                                      canGoForward: false,
                                      error: null,
                                  },
                              ]
                            : []
                    ),
                    selectedId: chosen ? String(chosen.index) : null,
                };
            };
            return {
                annotation: async () => ({ active: false }),
                execute: cmd => {
                    if (cmd.type === 'space') space = cmd.space;
                    if (cmd.type === 'new') {
                        tabs.push({ url: cmd.url ?? 'about:blank', title: 'App', space });
                        selected = [
                            ...selected.filter(item => item.space !== space),
                            { space, index: tabs.length - 1 },
                        ];
                    }
                    notify(state());
                    return state();
                },
                state,
                snapshot: () => ({ tabs: [...tabs], selected: [...selected] }),
                restore: saved => {
                    tabs = saved.tabs.map(t => ({ url: t.url, title: t.title, space: t.space ?? null }));
                    selected = Object.entries(saved.selected).map(([key, index]) => ({ space: key, index }));
                    notify(state());
                },
                hide: () => undefined,
                retire: () => notify({ tabs: [], selectedId: null }),
                freeze: async () => null,
                hasPages: () => tabs.length > 0,
                closeAll: async () => true,
                resumeAfterClose: () => undefined,
                forgetClosedTabs: () => undefined,
            };
        },
        publish: () => undefined,
        routeChanged: () => undefined,
    });

    const win = { id: 1, isDestroyed: () => false } as unknown as import('electron').BrowserWindow;
    const spaceA = { daemonId: f.daemonId, space: 'space-a' };
    const spaceB = { daemonId: f.daemonId, space: 'space-b' };

    // 1. Opening prefers verified SSH and creates profile #1.
    expect(await browsers.open(win, spaceA)).toBe('native');
    await browsers.command(win, spaceA, { type: 'new', url: 'http://localhost:3000/dashboard' });
    expect(sshOpens).toBe(1);
    expect(f.cloudOpens).toHaveLength(0);
    expect(createdProfiles).toEqual([1]);

    // 2. Drop SSH while Cloud is ALREADY advertised and available -> tab must hold its URL and error with NO silent Cloud open!
    sshGen.abort();
    sshState = { state: 'unavailable' };
    expect(f.service.browserRouteState(f.daemonId)).toBe('available');
    await vi.waitFor(async () => {
        const current = await browsers.command(win, spaceA, { type: 'state' });
        expect(current.tabs).toHaveLength(1);
        expect(current.tabs[0]?.url).toBe('http://localhost:3000/dashboard');
        expect(current.tabs[0]?.error).toBeTruthy();
    });
    expect(f.cloudOpens).toHaveLength(0);

    // 3. Panel hide + remount + worktree/space switch MUST NOT silently open a Cloud route.
    browsers.hide(win);
    expect(await browsers.open(win, spaceB)).toBe('native');
    expect(await browsers.open(win, spaceA)).toBe('native');
    expect(f.cloudOpens).toHaveLength(0);
    expect(createdProfiles).toEqual([1]);
    const held = await browsers.command(win, spaceA, { type: 'state' });
    expect(held.tabs[0]).toMatchObject({ url: 'http://localhost:3000/dashboard' });
    expect(held.tabs[0]?.error).toBeTruthy();

    // 4. Explicit Reload opens a brand-new isolated Cloud route (profile #2) for the same device.
    const reloaded = await browsers.command(win, spaceA, { type: 'reload' });
    expect(f.cloudOpens).toHaveLength(1);
    expect(sshOpens).toBe(1);
    expect(createdProfiles).toEqual([1, 2]);
    expect(reloaded.tabs[0]?.url).toBe('http://localhost:3000/dashboard');
    expect(reloaded.tabs[0]?.error).toBeNull();
});

it('falls back to an independently verified Cloud route when SSH verification is refused for the same current account/device, never on cancel or authorization refusal', async () => {
    let sshVerifyPause: Promise<void> | undefined;
    let sshVerifyEntered: (() => void) | undefined;
    const sshGen = new AbortController();
    let sshOpens = 0;
    const sshRoute: RemoteBrowserRoute = {
        state: 'available',
        environmentId: 'env_bad_ssh',
        carrier: {
            signal: sshGen.signal,
            get: async () => {
                sshVerifyEntered?.();
                await sshVerifyPause;
                // SSH daemon reports a different enrollment -> refused by #verifyBrowserDevice.
                return {
                    kind: 'answer',
                    status: 200,
                    body: JSON.stringify({ memberships: [{ backendId: 'other', machineId: 'other' }] }),
                };
            },
            openProxy: signal => {
                sshOpens++;
                return openSshBrowserProxy('/unused-ssh.sock', AbortSignal.any([sshGen.signal, signal]));
            },
        },
    };
    const f = await cloudBrowserFixture({ sshRoute: () => sshRoute });

    // 1. Refused SSH verification falls back to an independently verified advertised Cloud route for the same device.
    const route = await f.open();
    expect(sshOpens).toBe(0);
    expect(f.cloudOpens).toHaveLength(1);
    expect(route.deviceKey).toBe(f.service.browserDeviceKey(f.daemonId));
    expect(route.proxy.signal.aborted).toBe(false);

    // 2. Caller cancellation during SSH verification MUST NOT fall back to Cloud.
    const abortCtrl = new AbortController();
    let resumeVerify!: () => void;
    sshVerifyPause = new Promise<void>(resolve => {
        resumeVerify = resolve;
    });
    const entered = new Promise<void>(resolve => {
        sshVerifyEntered = resolve;
    });
    const cancelledOpen = f.open(abortCtrl.signal);
    await entered;
    abortCtrl.abort(new DOMException('Cancelled', 'AbortError'));
    resumeVerify();
    await expect(cancelledOpen).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.cloudOpens).toHaveLength(1);
    sshVerifyPause = undefined;
    sshVerifyEntered = undefined;

    // 3. Non-owner account refusal MUST NOT fall back to Cloud even when SSH verification also fails.
    f.denyWorkspace();
    await expect(f.open()).rejects.toMatchObject({ reason: 'unsupported' });
    expect(f.cloudOpens).toHaveLength(1);
});

it('clears cached Cloud advertisement when a workspace reconnects to a legacy relay omitting capabilities', async () => {
    let ops: readonly string[] | undefined = BACKEND_WORKSPACE_LIVE_OPERATIONS;
    const f = await cloudBrowserFixture({ workspaceOperations: () => ops });
    expect(f.service.browserRouteState(f.daemonId)).toBe('available');

    // Pausing preserves cached Cloud advertisement (`unavailable`), then reconnecting to a legacy relay omitting
    // `workspace` capabilities clears it back to `unsupported` even across a subsequent pause.
    f.service.setRemoteWorkspacesPaused(true);
    expect(f.service.browserRouteState(f.daemonId)).toBe('unavailable');

    ops = undefined;
    f.service.setRemoteWorkspacesPaused(false);
    await f.service.ensureWorkspace(f.target);
    expect(f.service.browserRouteState(f.daemonId)).toBe('unsupported');

    f.service.setRemoteWorkspacesPaused(true);
    expect(f.service.browserRouteState(f.daemonId)).toBe('unsupported');
});

it('keeps remote browser controller opt-in by default and binds it to the verified saved account and workspace generation when enabled', async () => {
    const disabled = await fixture({ workspaceOperations: BACKEND_WORKSPACE_LIVE_OPERATIONS });
    const disabledTarget = { connectionId: disabled.selection.connectionId, machineId: 'machine' };
    const { daemonId: disabledDaemonId } = await disabled.service.ensureWorkspace(disabledTarget);
    expect(disabled.service.remoteBrowserControlTargets()).toEqual([]);
    await expect(
        disabled.service.openRemoteBrowserControl(
            disabledDaemonId,
            { execute: async () => ({ url: 'https://example.test/', title: '', generation: 0 }) },
            new AbortController().signal
        )
    ).rejects.toMatchObject({ reason: 'unsupported' });

    const openedClients: Array<{
        url: string;
        token: string;
        machineId: string;
        lifetime: AbortSignal;
        closed: boolean;
    }> = [];
    let ops: readonly string[] = BACKEND_WORKSPACE_LIVE_OPERATIONS;
    const enabled = await fixture({
        remoteBrowserControlEnabled: true,
        workspaceOperations: () => ops,
        openCloudBrowserControl: async (options, lifetime) => {
            const abort = new AbortController();
            const record = {
                url: options.url,
                token: options.token,
                machineId: options.machineId,
                lifetime,
                closed: false,
            };
            openedClients.push(record);
            const close = () => {
                record.closed = true;
                if (!abort.signal.aborted) abort.abort();
            };
            lifetime.addEventListener('abort', close, { once: true });
            return {
                signal: abort.signal,
                get closed() {
                    return record.closed;
                },
                state: () => true,
                close,
            } as unknown as CloudBrowserControlClient;
        },
    });
    const enabledTarget = { connectionId: enabled.selection.connectionId, machineId: 'machine' };
    const { daemonId } = await enabled.service.ensureWorkspace(enabledTarget);

    const targets = enabled.service.remoteBrowserControlTargets();
    expect(targets).toHaveLength(1);
    expect(targets[0]!.daemonId).toBe(daemonId);

    const handle = await enabled.service.openRemoteBrowserControl(
        daemonId,
        { execute: async () => ({ url: 'https://example.test/', title: '', generation: 0 }) },
        new AbortController().signal
    );
    expect(openedClients).toHaveLength(1);
    expect(openedClients[0]).toMatchObject({ machineId: 'machine', token: 'fixture_credential_1234567890' });
    expect(handle.client.closed).toBe(false);

    // Pausing or revoking the workspace immediately aborts the controller lifetime and closes the client.
    enabled.service.setRemoteWorkspacesPaused(true);
    expect(handle.connected.aborted).toBe(true);
    expect(handle.client.closed).toBe(true);
    expect(enabled.service.remoteBrowserControlTargets()).toEqual([]);

    // Reconnecting without remote-browser-control advertised refuses opening fail-closed.
    ops = BACKEND_WORKSPACE_LIVE_OPERATIONS.filter(op => op !== REMOTE_BROWSER_CONTROL_OPERATION);
    enabled.service.setRemoteWorkspacesPaused(false);
    await enabled.service.ensureWorkspace(enabledTarget);
    expect(enabled.service.remoteBrowserControlTargets()).toEqual([]);
    await expect(
        enabled.service.openRemoteBrowserControl(
            daemonId,
            { execute: async () => ({ url: 'https://example.test/', title: '', generation: 0 }) },
            new AbortController().signal
        )
    ).rejects.toMatchObject({ reason: 'unsupported' });

    // 403 rejection from relay maps to unsupported.
    const rejected = await fixture({
        remoteBrowserControlEnabled: true,
        workspaceOperations: BACKEND_WORKSPACE_LIVE_OPERATIONS,
        openCloudBrowserControl: async () => {
            throw new CloudSocketError('Rejected', 403);
        },
    });
    const rejTarget = { connectionId: rejected.selection.connectionId, machineId: 'machine' };
    const { daemonId: rejDaemonId } = await rejected.service.ensureWorkspace(rejTarget);
    await expect(
        rejected.service.openRemoteBrowserControl(
            rejDaemonId,
            { execute: async () => ({ url: 'https://example.test/', title: '', generation: 0 }) },
            new AbortController().signal
        )
    ).rejects.toMatchObject({ reason: 'unsupported' });
});

it('skips /v1/identity inside the recheck window, then runs a bounded identity recheck without dropping on 429', async () => {
    const f = await fixture({ workspaceIdentityRecheckMs: 50 });
    const workspace = await f.service.openWorkspace(f.selection);
    const initialCalls = f.identityCalls();
    expect(workspace.status).toBe('connected');
    expect(initialCalls).toBeGreaterThan(0);

    // Rate limiting /v1/identity inside the recheck window hits zero /v1/identity calls and keeps connected.
    f.rateLimitIdentity(true);
    workspace.refreshDirect();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect([workspace.status, f.identityCalls()]).toEqual(['connected', initialCalls]);

    // After the recheck window elapses, the bounded /v1/identity check runs; a 429 stays inconclusive and connected.
    await new Promise(resolve => setTimeout(resolve, 45));
    workspace.refreshDirect();
    await vi.waitFor(() => expect(f.identityCalls()).toBeGreaterThan(initialCalls));
    expect(workspace.status).toBe('connected');

    const address = workspace.address!;
    expect(
        (await fetch(`${address.url}/v1/health`, { headers: { authorization: `Bearer ${address.token}` } })).status
    ).toBe(200);

    // Revocation on the tunneled health endpoint still transitions immediately to revoked.
    f.revoke();
    workspace.refreshDirect();
    await vi.waitFor(() => expect(workspace.status).toBe('revoked'));
});

it.each(['user', 'backend'] as const)(
    'disconnects an active workspace when the bounded identity recheck detects a changed %s',
    async changed => {
        const f = await fixture({ workspaceIdentityRecheckMs: 25 });
        const workspace = await f.service.openWorkspace(f.selection);
        expect(workspace.status).toBe('connected');
        expect(workspace.connectedSignal?.aborted).toBe(false);

        if (changed === 'user') f.changeUser();
        else f.changeBackend();

        await new Promise(resolve => setTimeout(resolve, 35));
        workspace.refreshDirect();

        await vi.waitFor(() => expect(workspace.address).toBeUndefined());
        expect(workspace.status).toBe('idle');
        await expect(f.service.openWorkspace(f.selection)).rejects.toThrow('The workspace selection changed');
    }
);

it('still probes tunneled health and revokes Cloud and direct routes when /v1/identity stays 429', async () => {
    const f = await fixture({ workspaceIdentityRecheckMs: 25 });
    const directServer = createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/v1/health') {
            res.end(
                JSON.stringify({ ok: true, protocol: PROTOCOL_VERSION, machineId: 'machine', backendId: 'backend' })
            );
        } else if (req.url === '/v1/backend-worker') {
            res.end(JSON.stringify({ memberships: [{ backendId: 'backend', machineId: 'machine' }] }));
        } else if (req.url === '/v1/snapshot') {
            res.end(JSON.stringify({ via: 'direct' }));
        } else {
            res.writeHead(404).end();
        }
    });
    await new Promise<void>(resolve => directServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
        directServer.closeAllConnections();
        await new Promise<void>(resolve => directServer.close(() => resolve()));
    });
    const directPort = (directServer.address() as { port: number }).port;
    await f.service.enrollSshDaemon({
        environmentId: 'ssh-env',
        name: 'Direct SSH',
        address: { url: `http://127.0.0.1:${directPort}`, token: 'direct-tok' },
        remoteMachineIds: { backend: 'machine' },
    });

    const workspace = await f.service.openWorkspace(f.selection);
    const local = workspace.address!;
    expect(workspace.status).toBe('connected');
    expect(
        await (await fetch(`${local.url}/v1/snapshot`, { headers: { authorization: `Bearer ${local.token}` } })).json()
    ).toEqual({ via: 'direct' });

    // Once the identity check is due and hits 429, identity stays due for retry without masking tunneled health.
    const beforeLimitCalls = f.identityCalls();
    f.rateLimitIdentity(true);
    await new Promise(resolve => setTimeout(resolve, 35));
    workspace.refreshDirect();
    await vi.waitFor(() => expect(f.identityCalls()).toBe(beforeLimitCalls + 1));
    expect(workspace.status).toBe('connected');

    // A second recheck retries /v1/identity immediately because the 429 did not satisfy the identity window, and 403 on tunneled health revokes Cloud + direct.
    f.revokeMachineHealth();
    workspace.refreshDirect();
    await vi.waitFor(() => expect(f.identityCalls()).toBe(beforeLimitCalls + 2));
    await vi.waitFor(() => expect(workspace.status).toBe('revoked'));
    expect(workspace.connectedSignal).toBeUndefined();
    expect(
        (await fetch(`${local.url}/v1/snapshot`, { headers: { authorization: `Bearer ${local.token}` } })).status
    ).not.toBe(200);
});
