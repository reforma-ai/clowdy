import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BACKEND_WORKSPACE_LIVE_OPERATIONS } from '@clowdy/protocol';
import { afterEach, expect, it, vi } from 'vitest';

import { openSshBrowserProxy } from '../remote/browserSshProxy';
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
    } = {}
) {
    const dir = await mkdtemp(path.join(tmpdir(), 'workspace-service-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    let bindingState: unknown;
    const bindingPaths: string[] = [];
    let userId = 'user';
    let releases = 0;
    let releasePause: Promise<void> | undefined;
    let releaseEntered: (() => void) | undefined;
    let pause: Promise<void> | undefined;
    let entered: (() => void) | undefined;
    const token = 'fixture_credential_1234567890';
    const backendId = 'backend';
    let revoked = false;
    let offline = false;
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
            entered?.();
            await pause;
            res.end(
                JSON.stringify({
                    backendId,
                    protocol: 1,
                    principal: { kind: 'client', userId, backendId: 'backend' },
                })
            );
        } else if (req.url === '/v1/machines/machine') {
            if (directoryOffline) res.writeHead(503).end();
            else res.end(JSON.stringify({ id: 'machine', workspace: { access } }));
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
        offline: () => {
            offline = true;
        },
        directoryOffline: () => {
            directoryOffline = true;
        },
        revoke: () => {
            revoked = true;
        },
        changeUser: () => {
            userId = 'other';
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
    f.denyWorkspace();
    await expect(f.service.selectWorkspace(f.selection.connectionId, 'machine')).rejects.toThrow();
    await expect(f.service.selectWorkspace(f.selection.connectionId, '../other')).rejects.toThrow();
});

it('notifies backend mutation invalidation without recursing for ordinary stops', async () => {
    const f = await fixture();
    const invalidated: string[] = [];
    f.service.onWorkspaceInvalidated(id => {
        invalidated.push(id);
        void f.service.stopWorkspace(id);
    });
    await f.service.openWorkspace(f.selection);
    await f.service.stopWorkspace(f.selection.connectionId);
    expect(invalidated).toEqual([]);
    await f.service.signOut(f.selection.connectionId);
    expect(invalidated).toContain(f.selection.connectionId);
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
