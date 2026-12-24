import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BACKEND_WORKSPACE_LIVE_OPERATIONS } from '@clowdy/protocol';
import { afterEach, expect, it, vi } from 'vitest';

import { LOCAL_BACKEND_CONNECTION_ID } from '../../shared/backends';
import { BackendPool } from './client';
import { BackendSecrets } from './secrets';
import { BackendService } from './service';
import { ConnectionStore } from './store';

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

it('connects a remote machine through this computer backend with trusted status updates', async () => {
    const f = await fixture({ local: true });
    const states: string[] = [];
    const workspace = await f.service.openWorkspace(f.selection, state => states.push(state));
    const address = workspace.address!;
    const response = await fetch(`${address.url}/v1/health`, { headers: { authorization: `Bearer ${address.token}` } });
    expect([states, await response.json()]).toEqual([['connecting', 'connected'], { ok: true, machine: 'machine' }]);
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
