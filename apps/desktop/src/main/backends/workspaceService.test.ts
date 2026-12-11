import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request as previewHttpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BACKEND_WORKSPACE_LIVE_OPERATIONS } from '@clowdy/protocol';
import { afterEach, expect, it, vi } from 'vitest';

import { LOCAL_BACKEND_CONNECTION_ID } from '../../shared/backends';
import { ROUTED_WORKSPACE_CHANNELS } from '../../shared/routedWorkspace';
import { BackendPool } from './client';
import { parseChatBinding, RoutedWorkspaces, registerRoutedWorkspaceIpc } from './routedWorkspace';
import { BackendSecrets } from './secrets';
import { BackendService } from './service';
import { ConnectionStore } from './store';

import type { WebContents } from 'electron';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    cleanups.length = 0;
});

async function fixture(
    options: { local?: boolean; deferLocalStart?: boolean; multipleMachines?: boolean; legacyBinding?: boolean } = {}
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
    let token = 'fixture_credential_1234567890';
    let backendId = 'backend';
    let revoked = false;
    let offline = false;
    let serversPause: Promise<void> | undefined;
    let serversEntered: (() => void) | undefined;
    let directoryOffline = false;
    let access = 'owner';
    const previewRequests: unknown[] = [];
    let sessionCounter = 0;
    const sessions = new Map<string, string>();
    let localPause: Promise<void> | undefined;
    let localEntered: (() => void) | undefined;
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
        else if (req.method === 'DELETE') {
            releases++;
            releaseEntered?.();
            await releasePause;
            res.end('{"ok":true}');
        } else if (req.url?.endsWith('/workspace-sessions') || req.url?.endsWith('/renew')) {
            const machineId = options.multipleMachines ? req.url.split('/')[3]! : 'machine';
            const id = `session-${++sessionCounter}`;
            sessions.set(id, machineId);
            res.end(
                JSON.stringify({
                    id,
                    backendId: 'backend',
                    userId: 'user',
                    machineId,
                    expiresAt: Date.now() + 30_000,
                    operations: options.legacyBinding
                        ? BACKEND_WORKSPACE_LIVE_OPERATIONS.filter(op => op !== 'chat-binding-status')
                        : BACKEND_WORKSPACE_LIVE_OPERATIONS,
                })
            );
        } else if (req.url?.endsWith('/servers')) {
            serversEntered?.();
            await serversPause;
            res.end(
                JSON.stringify({
                    servers: [{ name: 'web', url: 'http://localhost:3000/app/start?mode=dev', status: 'external' }],
                })
            );
        } else if (req.url?.endsWith('/preview')) {
            let body = '';
            for await (const chunk of req) body += chunk;
            previewRequests.push(JSON.parse(body));
            res.setHeader('content-type', 'text/html');
            res.end('preview-page');
        } else if (req.url?.endsWith('/events')) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('id: 1\ndata: live\n\n');
        } else {
            const sessionId = req.url?.split('/')[3] ?? '';
            res.end(JSON.stringify({ machine: sessions.get(sessionId) ?? 'machine' }));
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
        startLocal: async () => {
            localEntered?.();
            await localPause;
            return options.local
                ? {
                      kind: 'running',
                      launched: false,
                      endpoint: { backendId, url, port: Number(new URL(url).port), pid: 1 },
                      credentials: { token, userId: 'user', userName: 'Member' },
                  }
                : { kind: 'unavailable', detail: 'Fixture' };
        },
        daemon: async () => async () => ({ status: 200, body: { memberships: [] } }),
    });
    if (options.local && !options.deferLocalStart) await service.start();
    const connection = options.local
        ? { id: LOCAL_BACKEND_CONNECTION_ID }
        : await service.addRemote({
              name: 'Fixture',
              url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
              token,
          });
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
        pauseLocal: () => {
            let resume!: () => void;
            localPause = new Promise<void>(resolve => {
                resume = resolve;
            });
            const waiting = new Promise<void>(resolve => {
                localEntered = resolve;
            });
            return { waiting, resume };
        },
        rotateLocal: () => {
            token = 'replacement_credential_1234567890';
        },
        replaceLocal: () => {
            backendId = 'replacement-backend';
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
    expect([workspace.status, await result.json()]).toEqual(['connected', { machine: 'machine' }]);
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
    expect(f.releases()).toBeGreaterThan(0);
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

it('connects a remote machine through this computer backend with trusted status updates', async () => {
    const f = await fixture({ local: true });
    const states: string[] = [];
    const workspace = await f.service.openWorkspace(f.selection, state => states.push(state));
    const address = workspace.address!;
    const response = await fetch(`${address.url}/v1/health`, { headers: { authorization: `Bearer ${address.token}` } });
    expect([states, await response.json()]).toEqual([['connecting', 'connected'], { machine: 'machine' }]);
    f.revoke();
    await fetch(`${address.url}/v1/health`, { headers: { authorization: `Bearer ${address.token}` } });
    await vi.waitFor(() => expect(states.at(-1)).toBe('revoked'));
});

it.each(['rotateLocal', 'replaceLocal'] as const)('stops local workspaces before refreshing %s', async change => {
    const f = await fixture({ local: true });
    const states: string[] = [];
    const workspace = await f.service.openWorkspace(f.selection, state => states.push(state));
    const independent = await f.service.createWorkspaceContext().open(f.selection);
    f[change]();
    const refresh = f.service.retry(LOCAL_BACKEND_CONNECTION_ID);
    await refresh;
    expect([workspace.address, independent.address]).toEqual([undefined, undefined]);
    expect(states).toEqual(['connecting', 'connected']);
    if (change === 'replaceLocal') await expect(f.service.openWorkspace(f.selection)).rejects.toThrow();
    else expect((await f.service.openWorkspace(f.selection)).status).toBe('connected');
});

it('refuses changed local account identity without switching to a different machine', async () => {
    const f = await fixture({ local: true });
    f.changeUser();
    await expect(f.service.openWorkspace(f.selection)).rejects.toThrow();
});

it('contains trusted status listener errors and suppresses old generation events', async () => {
    const f = await fixture({ local: true });
    const old: string[] = [];
    await f.service.openWorkspace(f.selection, state => old.push(state));
    const current = await f.service.openWorkspace(f.selection, () => {
        throw new Error('listener');
    });
    expect([current.status, old]).toEqual(['connected', ['connecting', 'connected']]);
});

it('keeps the selected machine immutable on the local backend', async () => {
    const f = await fixture({ local: true });
    const workspace = await f.service.openWorkspace({ ...f.selection, machineId: 'other-machine' });
    expect(workspace.status).toBe('revoked');
});

it('refuses a new local workspace while replacement credentials are being resolved', async () => {
    const f = await fixture({ local: true });
    const previous = await f.service.openWorkspace(f.selection);
    const paused = f.pauseLocal();
    f.rotateLocal();
    const refresh = f.service.retry(LOCAL_BACKEND_CONNECTION_ID);
    await paused.waiting;
    expect(previous.address).toBeUndefined();
    await expect(f.service.openWorkspace(f.selection)).rejects.toThrow();
    paused.resume();
    await refresh;
    expect((await f.service.openWorkspace(f.selection)).status).toBe('connected');
});

it.each([false, true])('selects canonical machine authority for backend local=%s', async local => {
    const f = await fixture({ local });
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

it('prepares local workspace identity before restoring a selected machine', async () => {
    const f = await fixture({ local: true, deferLocalStart: true });
    await f.service.prepareLocalWorkspace();
    const selected = await f.service.selectWorkspace('local', 'machine');
    expect([selected, (await f.service.openWorkspace(selected)).status]).toEqual([f.selection, 'connected']);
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
        { machine: 'machine' },
        { machine: 'second' },
        { machine: 'machine' },
    ]);
    await first.stop();
    expect(a.address).toBeUndefined();
    expect(await readMachine(b)).toEqual({ machine: 'second' });
    expect(await readMachine(c)).toEqual({ machine: 'machine' });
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
    expect(await readMachine(current)).toEqual({ machine: 'second' });
    expect(await readMachine(sibling)).toEqual({ machine: 'machine' });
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

it('keeps sibling operations independent while repeated stops await their own cleanup', async () => {
    const f = await fixture();
    const first = f.service.createWorkspaceContext();
    const sibling = f.service.createWorkspaceContext();
    await first.open(f.selection);
    const paused = f.pauseRelease();
    const stopped = first.stop();
    await paused.waiting;
    let repeatedDone = false;
    const repeated = first.stop().then(() => {
        repeatedDone = true;
    });
    const workspace = await sibling.open(f.selection);
    expect(await readMachine(workspace)).toEqual({ machine: 'machine' });
    expect(repeatedDone).toBe(false);
    paused.resume();
    await Promise.all([stopped, repeated]);
    await sibling.stop();
});

function windowFixture() {
    const sender = new EventEmitter() as EventEmitter & { isDestroyed(): boolean; send: ReturnType<typeof vi.fn> };
    sender.isDestroyed = () => false;
    sender.send = vi.fn();
    return sender as unknown as WebContents;
}

function routedSelection(f: Awaited<ReturnType<typeof fixture>>) {
    return {
        connectionId: f.selection.connectionId,
        backendId: 'backend',
        accountId: 'user',
        spaceId: 'space',
        chatId: 'chat',
        machineId: 'machine',
    };
}

it('resolves canonical worker bindings independently in two windows and tears down on navigation and destroy', async () => {
    const f = await fixture();
    const controller = new RoutedWorkspaces(f.service);
    const a = windowFixture();
    const b = windowFixture();
    const first = await controller.open(a, 'a', routedSelection(f));
    const second = await controller.open(b, 'b', routedSelection(f));
    expect(first.status).toBe('connected');
    expect(second.status).toBe('connected');
    if (first.status !== 'connected' || second.status !== 'connected') throw new Error('Fixture unavailable');
    expect(first.binding).toEqual({
        state: 'ready',
        projectId: 'project',
        chatId: 'local-chat',
        folder: { id: 'folder', path: '/worker/project' },
    });
    expect(first.address.url).not.toBe(second.address.url);
    a.emit('did-start-navigation', {}, 'app://clowdy', false, true);
    await expect(fetch(first.address.url)).rejects.toThrow();
    expect(
        (
            await fetch(`${second.address.url}/v1/health`, {
                headers: { authorization: `Bearer ${second.address.token}` },
            })
        ).status
    ).toBe(200);
    b.emit('destroyed');
    await expect(fetch(second.address.url)).rejects.toThrow();
});

it('refuses renderer account and machine tuples without exposing an adapter', async () => {
    const f = await fixture();
    const controller = new RoutedWorkspaces(f.service);
    expect(await controller.open(windowFixture(), 'a', { ...routedSelection(f), accountId: 'other' })).toEqual({
        requestId: 'a',
        status: 'revoked',
    });
    expect(await controller.open(windowFixture(), 'b', { ...routedSelection(f), chatId: 'hidden' })).toEqual({
        requestId: 'b',
        status: 'missing',
    });
});

it('cancels a stale routed open and preserves the newer selection', async () => {
    const f = await fixture();
    const controller = new RoutedWorkspaces(f.service);
    const sender = windowFixture();
    const paused = f.pauseIdentity();
    const stale = controller.open(sender, 'old', routedSelection(f));
    await paused.waiting;
    const current = controller.open(sender, 'new', routedSelection(f));
    paused.resume();
    expect(await stale).toEqual({ requestId: 'old', status: 'cancelled' });
    expect((await current).status).toBe('connected');
    controller.close(sender, 'old');
    expect(sender.send).not.toHaveBeenCalledWith(ROUTED_WORKSPACE_CHANNELS.status, {
        requestId: 'new',
        status: 'cancelled',
    });
    controller.close(sender, 'new');
});

it('withdraws every routed window on account invalidation', async () => {
    const f = await fixture();
    const controller = new RoutedWorkspaces(f.service);
    const sender = windowFixture();
    const result = await controller.open(sender, 'a', routedSelection(f));
    expect(result.status).toBe('connected');
    await f.service.signOut(f.selection.connectionId);
    expect(sender.send).toHaveBeenCalledWith(ROUTED_WORKSPACE_CHANNELS.status, { requestId: 'a', status: 'revoked' });
    if (result.status === 'connected') await expect(fetch(result.address.url)).rejects.toThrow();
});

it('reports a transient directory failure as offline rather than revoking the workspace', async () => {
    const f = await fixture();
    f.directoryOffline();
    const result = await new RoutedWorkspaces(f.service).open(windowFixture(), 'a', routedSelection(f));
    expect(result).toEqual({ requestId: 'a', status: 'offline' });
});

it('reports backend refusal without an address and rejects untrusted workspace IPC', async () => {
    const f = await fixture();
    f.offline();
    const controller = new RoutedWorkspaces(f.service);
    expect(await controller.open(windowFixture(), 'a', routedSelection(f))).toEqual({
        requestId: 'a',
        status: 'offline',
    });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerRoutedWorkspaceIpc(
        {
            handle: (channel, handler) => {
                handlers.set(channel, handler as never);
            },
        },
        () => {
            throw new Error('Untrusted sender');
        },
        f.service
    );
    expect(() => handlers.get(ROUTED_WORKSPACE_CHANNELS.open)!({}, 'a', routedSelection(f))).toThrow(
        'Untrusted sender'
    );
    expect(() => handlers.get(ROUTED_WORKSPACE_CHANNELS.close)!({}, 'a')).toThrow('Untrusted sender');
    expect(
        parseChatBinding({
            state: 'ready',
            projectId: 'p',
            chatId: 'c',
            folder: { id: 'f', path: '/x' },
            workspace: { id: 'w', folderId: 'other' },
        })
    ).toBeUndefined();
});

it('reports refused canonical account authority as revoked', async () => {
    const f = await fixture();
    f.revoke();
    expect(await new RoutedWorkspaces(f.service).open(windowFixture(), 'refused', routedSelection(f))).toEqual({
        requestId: 'refused',
        status: 'revoked',
    });
});

async function readRoutedPreview(origin: string) {
    const url = new URL(origin);
    return new Promise<string>((resolve, reject) => {
        const req = previewHttpRequest(
            { hostname: '127.0.0.1', port: url.port, path: '/asset?x=1', headers: { host: url.host } },
            res => {
                let body = '';
                res.on('data', chunk => {
                    body += chunk;
                });
                res.on('end', () => resolve(body));
            }
        );
        req.on('error', reject);
        req.end();
    });
}

it('pins preview requests to the selected place and configured name and closes on selection replacement', async () => {
    const f = await fixture();
    const controller = new RoutedWorkspaces(f.service);
    const sender = windowFixture();
    expect((await controller.open(sender, 'preview', routedSelection(f))).status).toBe('connected');
    const { url } = await controller.openPreview(sender, 'preview', 'web');
    expect(new URL(url).pathname + new URL(url).search).toBe('/app/start?mode=dev');
    expect(await readRoutedPreview(url)).toBe('preview-page');
    expect(f.previewRequests).toEqual([
        {
            expectedPlace: { projectId: 'project', chatId: 'local-chat', folderId: 'folder', workspaceId: null },
            expectedEndpoint: '661235261d1154f97623997c3af002bd8d837ffe91209e7c8fc369ed331e2489',
            name: 'web',
            path: '/asset?x=1',
        },
    ]);
    await controller.open(sender, 'replacement', routedSelection(f));
    await expect(readRoutedPreview(url)).rejects.toThrow();
    await expect(controller.openPreview(sender, 'preview', 'web')).rejects.toThrow();
    const next = await controller.openPreview(sender, 'replacement', 'web');
    await f.service.signOut(f.selection.connectionId);
    await expect(readRoutedPreview(next.url)).rejects.toThrow();
});

it('refuses a preview whose selection closes during configured endpoint lookup', async () => {
    const f = await fixture();
    const controller = new RoutedWorkspaces(f.service);
    const sender = windowFixture();
    await controller.open(sender, 'preview', routedSelection(f));
    const paused = f.pauseServers();
    const opening = controller.openPreview(sender, 'preview', 'web');
    const rejected = expect(opening).rejects.toThrow();
    await paused.waiting;
    controller.close(sender, 'preview');
    paused.resume();
    await rejected;
});

it.each(['missing-worktree', 'unavailable'] as const)(
    'revalidates an active binding as %s without conflating access errors and absent paths',
    async state => {
        const f = await fixture();
        const sender = windowFixture();
        const controller = new RoutedWorkspaces(f.service);
        expect((await controller.open(sender, 'request', routedSelection(f))).status).toBe('connected');
        f.setBinding(
            state === 'missing-worktree'
                ? {
                      state,
                      projectId: 'project',
                      chatId: 'local-chat',
                      folder: { id: 'folder', path: '/worker/project' },
                      workspace: {
                          id: 'tree',
                          folderId: 'folder',
                          path: '/worker/missing',
                          managed: true,
                          ready: true,
                      },
                  }
                : { state }
        );
        await controller.check(sender, 'request');
        expect(sender.send).toHaveBeenLastCalledWith(
            'desktop:routed-workspace-status',
            expect.objectContaining({
                status: state,
                ...(state === 'missing-worktree'
                    ? { lastPlace: { machineId: 'machine', path: '/worker/missing' } }
                    : {}),
            })
        );
        await expect(controller.openPreview(sender, 'request', 'web')).rejects.toThrow('unavailable');
        expect(f.bindingPaths.every(path => path.endsWith('/binding/status'))).toBe(true);
    }
);

it('keeps legacy binding negotiation on the original route', async () => {
    const f = await fixture({ legacyBinding: true });
    const sender = windowFixture();
    const controller = new RoutedWorkspaces(f.service);
    expect((await controller.open(sender, 'legacy', routedSelection(f))).status).toBe('connected');
    await controller.check(sender, 'legacy');
    expect(f.bindingPaths.every(path => path.endsWith('/binding'))).toBe(true);
    controller.close(sender, 'legacy');
});
