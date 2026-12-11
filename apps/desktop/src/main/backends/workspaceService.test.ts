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

async function fixture(options: { local?: boolean; deferLocalStart?: boolean } = {}) {
    const dir = await mkdtemp(path.join(tmpdir(), 'workspace-service-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    let userId = 'user';
    let releases = 0;
    let pause: Promise<void> | undefined;
    let entered: (() => void) | undefined;
    let token = 'fixture_credential_1234567890';
    let backendId = 'backend';
    let revoked = false;
    let access = 'owner';
    let localPause: Promise<void> | undefined;
    let localEntered: (() => void) | undefined;
    const server = createServer(async (req, res) => {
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
        } else if (req.url === '/v1/machines/machine')
            res.end(JSON.stringify({ id: 'machine', workspace: { access } }));
        else if (req.url === '/v1/users') res.end('[{"id":"user","name":"Member"}]');
        else if (req.method === 'DELETE') {
            releases++;
            res.end('{"ok":true}');
        } else if (req.url?.endsWith('/workspace-sessions') || req.url?.endsWith('/renew'))
            res.end(
                JSON.stringify({
                    id: 'session',
                    backendId: 'backend',
                    userId: 'user',
                    machineId: 'machine',
                    expiresAt: Date.now() + 30_000,
                    operations: BACKEND_WORKSPACE_LIVE_OPERATIONS,
                })
            );
        else if (req.url?.endsWith('/events')) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('id: 1\ndata: live\n\n');
        } else res.end('{"machine":"machine"}');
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
        selection,
        denyWorkspace: () => {
            access = 'none';
        },
        secrets,
        releases: () => releases,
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
    const hung = f.pauseIdentity();
    const opening = f.service.openWorkspace(f.selection);
    const refused = opening.then(
        () => 'opened',
        () => 'rejected'
    );
    await hung.waiting;
    await f.service.remove(f.selection.connectionId);
    expect((await f.service.list()).some(c => c.id === f.selection.connectionId)).toBe(false);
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
    f[change]();
    const refresh = f.service.retry(LOCAL_BACKEND_CONNECTION_ID);
    await refresh;
    expect(workspace.address).toBeUndefined();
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
