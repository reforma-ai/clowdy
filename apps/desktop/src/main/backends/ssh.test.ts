import { access, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';

import { parseHostKey } from '../remote/ssh';
import { KnownHosts } from '../remote/trust';
import { BackendPool } from './client';
import { BackendSecrets } from './secrets';
import { BackendService } from './service';
import { BackendTunnels } from './ssh';
import { ConnectionStore } from './store';

import type { SshExit, SshRunner } from '../remote/ssh';

const key = parseHostKey(
    'ssh-ed25519',
    Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.alloc(36, 1)]).toString('base64')
)!;
const token = 'client_abcdefghijklmnopqrstuvwxyz123456';
let dir: string;
let backendId: string;
let userId: string;
let servers: Server[];
let end: (() => void)[];
let service: BackendService;
let tunnels: BackendTunnels;
let store: ConnectionStore;
let seen: string[];
let sshRefused: boolean;
let runner: SshRunner;
let beforeAnswer: (route: string) => Promise<void>;
let failSave: boolean;
let secrets: BackendSecrets;
let failRollback: boolean;
let proxyOnly: boolean;
let revoked: boolean;
let limited: boolean;
class FaultStore extends ConnectionStore {
    override save(connection: Parameters<ConnectionStore['save']>[0]): Promise<void> {
        return failSave ? Promise.reject(new Error('Disposable store write failure')) : super.save(connection);
    }
}
function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(r => {
        resolve = r;
    });
    return { promise, resolve };
}
const exit = (stdout = ''): SshExit => ({ code: 0, signal: null, stdout, stderr: '' });

beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'backend-ssh-'));
    backendId = 'backend-one';
    userId = 'user-one';
    servers = [];
    end = [];
    seen = [];
    sshRefused = false;
    failSave = false;
    failRollback = false;
    proxyOnly = false;
    revoked = false;
    limited = false;
    beforeAnswer = async () => undefined;
    runner = {
        run: async program =>
            exit(
                program === 'ssh-keyscan'
                    ? `host ${key.keyType} ${key.key}`
                    : `hostname fixture.test\nport 22\n${proxyOnly ? 'proxyjump jump.test\n' : ''}`
            ),
        start(args) {
            const forward = args[args.indexOf('-L') + 1]!;
            const port = Number(forward.split(':')[1]);
            let finish!: (value: SshExit) => void;
            const exited = new Promise<SshExit>(resolve => {
                finish = resolve;
            });
            const server = createServer(async (request, response) => {
                await beforeAnswer(request.url!);
                if (request.headers.authorization) seen.push(request.url!);
                if (limited) {
                    response.writeHead(429, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ error: 'rate_limited', message: 'Too many requests' }));
                    return;
                }
                response.writeHead(
                    !revoked &&
                        (request.headers.authorization === `Bearer ${token}` ||
                            request.headers.authorization === `Bearer ${token}new`)
                        ? 200
                        : 401,
                    {
                        'content-type': 'application/json',
                    }
                );
                response.end(
                    JSON.stringify(
                        request.url === '/v1/identity'
                            ? { protocol: 1, backendId, principal: { kind: 'client', backendId, userId } }
                            : request.url === '/v1/users'
                              ? [{ id: userId, name: 'Fixture' }]
                              : { ok: true }
                    )
                );
            });
            servers.push(server);
            const close = () => {
                server.closeAllConnections();
                server.close();
                finish(exit());
            };
            end.push(close);
            if (sshRefused) finish({ ...exit(), code: 255, stderr: 'Host key verification failed' });
            else server.listen(port, '127.0.0.1');
            return { pid: 1, exited, kill: close };
        },
    };
    tunnels = new BackendTunnels(new KnownHosts(path.join(dir, 'known_hosts')), runner);
    store = new FaultStore(dir);
    secrets = new BackendSecrets(path.join(dir, 'secrets'), {
        isAsyncEncryptionAvailable: async () => true,
        encryptStringAsync: async value => {
            if (failRollback && value === token) throw new Error('Disposable keychain failure');
            return Buffer.from(value).reverse();
        },
        decryptStringAsync: async value => ({ result: Buffer.from(value).reverse().toString() }),
    });
    service = new BackendService({
        store,
        tunnels,
        secrets,
        pool: new BackendPool(),
        daemon: async () => async () => ({ status: 200, body: { memberships: [] } }),
    });
});
afterEach(async () => {
    service.dispose();
    for (const server of servers) {
        server.closeAllConnections();
        server.close();
    }
    await rm(dir, { recursive: true, force: true });
});
const input = () => ({ name: 'Fixture', url: 'http://127.0.0.1:9876', ssh: { host: 'fixture.test' }, token });
const add = () => service.addRemote({ ...input(), fingerprint: key.fingerprint });

test('unknown host requires explicit fingerprint before any backend credential is sent', async () => {
    await expect(service.addRemote(input())).rejects.toThrow();
    expect({ seen, saved: store.list() }).toEqual({ seen: [], saved: [] });
    await expect(service.addRemote({ ...input(), fingerprint: 'SHA256:wrong' })).rejects.toThrow();
    expect(await service.list()).toHaveLength(0);
});

test('verified SSH add, reconnect and removal keep stable identity and close tunnels', async () => {
    const connection = await add();
    end[0]!();
    await Promise.resolve();
    expect(await service.retry(connection.id)).toMatchObject({
        id: connection.id,
        backendId: 'backend-one',
        status: 'connected',
        url: input().url,
    });
    expect(store.get(connection.id)?.url).toBe(input().url);
    await service.remove(connection.id);
    expect(await service.list()).toHaveLength(0);
    await expect(tunnels.open('new', input().ssh, input().url)).resolves.toMatch(/^http:\/\/127.0.0.1:/);
    service.dispose();
    await expect(tunnels.open('new', input().ssh, input().url)).rejects.toThrow();
});

test('a request past the limit is answered as one and leaves the SSH connection connected', async () => {
    const connection = await add();
    limited = true;
    expect(await service.request({ connectionId: connection.id, method: 'GET', path: '/v1/spaces' })).toMatchObject({
        ok: false,
        status: 429,
        error: 'rate_limited',
    });
    expect((await service.list())[0]).toMatchObject({ status: 'connected' });
    expect(await service.retry(connection.id)).toMatchObject({ status: 'unreachable', detail: 'Too many requests' });
});

test.each(['backend', 'account'])(
    '%s mismatch latches rejection across later requests and persisted state',
    async kind => {
        const connection = await add();
        if (kind === 'backend') backendId = 'other-backend';
        else userId = 'other-user';
        const failed = await service.request({
            connectionId: connection.id,
            method: 'POST',
            path: '/v1/spaces',
            body: {},
        });
        backendId = 'backend-one';
        userId = 'user-one';
        const later = await service.request({ connectionId: connection.id, method: 'GET', path: '/v1/spaces' });
        expect({
            failed,
            later,
            persisted: store.get(connection.id)?.identityRejected,
            mutations: seen.filter(p => p === '/v1/spaces'),
        }).toEqual({
            failed: { ok: false, status: 401, error: 'unauthorized' },
            later: { ok: false, status: 401, error: 'unauthorized' },
            persisted: true,
            mutations: [],
        });
    }
);

test('SSH host verification failure sends no credential and saves no connection', async () => {
    sshRefused = true;
    await expect(add()).rejects.toThrow();
    expect({ seen, saved: store.list() }).toEqual({ seen: [], saved: [] });
});

test('SSH browser and enrollment operations fail without opening local loopback', async () => {
    const connection = await add();
    await expect(service.signIn({ connectionId: connection.id })).rejects.toThrow();
    await expect(service.openAdministration(connection.id)).rejects.toThrow();
    await expect(
        service.request({ connectionId: connection.id, method: 'POST', path: '/v1/pairings' })
    ).rejects.toThrow();
});

test('SSH edits preserve connection and secret binding while checking the existing account', async () => {
    const connection = await add();
    const edited = await service.addRemote({
        ...input(),
        id: connection.id,
        name: 'Edited',
        ssh: { host: 'new-alias' },
    });
    expect({ id: edited.id, name: edited.name, saved: store.list().length }).toEqual({
        id: connection.id,
        name: 'Edited',
        saved: 1,
    });
    userId = 'other-user';
    await expect(service.addRemote({ ...input(), id: connection.id })).rejects.toThrow();
    expect(store.get(connection.id)?.userId).toBe('user-one');
});

test('remove waits for an older edit and the edited record cannot resurrect afterward', async () => {
    const connection = await add();
    const entered = deferred();
    const release = deferred();
    beforeAnswer = async route => {
        if (route === '/v1/users') {
            entered.resolve();
            await release.promise;
        }
    };
    const edit = service.addRemote({ ...input(), id: connection.id, name: 'Edited' });
    await entered.promise;
    const removing = service.remove(connection.id);
    const staleRequest = service.request({ connectionId: connection.id, method: 'POST', path: '/v1/spaces' });
    const rejected = expect(staleRequest).rejects.toThrow();
    release.resolve();
    await edit;
    await removing;
    await rejected;
    expect({
        saved: store.list(),
        secret: await secrets.get(connection.id),
        dispatched: seen.includes('/v1/spaces'),
    }).toEqual({ saved: [], secret: undefined, dispatched: false });
});

test('failed metadata write restores the prior account and durable credential', async () => {
    const connection = await add();
    await rename(store.file, `${store.file}.backup`);
    await mkdir(store.file);
    await expect(
        service.addRemote({ ...input(), id: connection.id, token: `${token}new`, name: 'Replacement' })
    ).rejects.toThrow();
    await rm(store.file, { recursive: true });
    await rename(`${store.file}.backup`, store.file);
    await store.load();
    expect({
        saved: store.get(connection.id)?.name,
        user: store.get(connection.id)?.userId,
        secret: await secrets.get(connection.id),
    }).toEqual({ saved: 'Fixture', user: 'user-one', secret: token });
    expect(await service.request({ connectionId: connection.id, method: 'GET', path: '/v1/spaces' })).toMatchObject({
        ok: true,
    });
});

test('cancelled older tunnel startup cannot close a newer generation', async () => {
    await add();
    const entered = deferred();
    const release = deferred();
    let first = true;
    beforeAnswer = async () => {
        if (first) {
            first = false;
            entered.resolve();
            await release.promise;
        }
    };
    const older = tunnels.open('race', input().ssh, input().url);
    const rejected = expect(older).rejects.toThrow();
    await entered.promise;
    tunnels.close('race');
    const newer = await tunnels.open('race', input().ssh, input().url);
    release.resolve();
    await rejected;
    expect({
        url: await tunnels.open('race', input().ssh, input().url),
        aborted: tunnels.signal('race').aborted,
    }).toEqual({ url: newer, aborted: false });
});

test('shutdown cancels an in-flight edit and rejects queued mutations', async () => {
    const connection = await add();
    const entered = deferred();
    const release = deferred();
    beforeAnswer = async route => {
        if (route === '/v1/users') {
            entered.resolve();
            await release.promise;
        }
    };
    const edit = service.addRemote({ ...input(), id: connection.id, name: 'Edited' });
    const rejected = expect(edit).rejects.toThrow();
    await entered.promise;
    const queued = service.rename(connection.id, 'Queued');
    const queuedRejected = expect(queued).rejects.toThrow();
    service.dispose();
    release.resolve();
    await rejected;
    await queuedRejected;
    expect(store.get(connection.id)?.name).toBe('Fixture');
});

test('rollback failure quarantines credentials across subsequent operations and reloads', async () => {
    const connection = await add();
    failSave = true;
    failRollback = true;
    await expect(service.addRemote({ ...input(), id: connection.id, token: `${token}new` })).rejects.toThrow();
    failSave = false;
    failRollback = false;
    await expect(secrets.get(connection.id)).rejects.toThrow();
    expect(await service.request({ connectionId: connection.id, method: 'POST', path: '/v1/spaces' })).toMatchObject({
        ok: false,
        error: 'unauthorized',
    });
    expect(seen.includes('/v1/spaces')).toBe(false);
});

test('untrusted proxied first contact fails before scanning or sending backend credentials', async () => {
    proxyOnly = true;
    await expect(add()).rejects.toThrow(/direct SSH reachability/);
    expect({ seen, saved: store.list() }).toEqual({ seen: [], saved: [] });
});

test('rename and sign-out queued behind an edit preserve order and do not dispatch a later request', async () => {
    const connection = await add();
    const entered = deferred();
    const release = deferred();
    beforeAnswer = async route => {
        if (route === '/v1/users') {
            entered.resolve();
            await release.promise;
        }
    };
    const edit = service.addRemote({ ...input(), id: connection.id, name: 'Edited' });
    await entered.promise;
    const rename = service.rename(connection.id, 'Renamed');
    const signOut = service.signOut(connection.id);
    const request = service.request({ connectionId: connection.id, method: 'POST', path: '/v1/spaces' });
    release.resolve();
    await edit;
    await rename;
    const signedOut = await signOut;
    expect({
        name: signedOut.name,
        status: signedOut.status,
        request: await request,
        secret: await secrets.get(connection.id),
        dispatched: seen.includes('/v1/spaces'),
    }).toMatchObject({
        name: 'Renamed',
        status: 'signedOut',
        request: { ok: false, status: 401, error: 'unauthorized' },
        secret: undefined,
        dispatched: false,
    });
});

test('a slow request does not hold up other requests, but an edit waits for it', async () => {
    const connection = await add();
    const entered = deferred();
    const release = deferred();
    beforeAnswer = async route => {
        if (route === '/v1/slow') {
            entered.resolve();
            await release.promise;
        }
    };
    const slow = service.request({ connectionId: connection.id, method: 'GET', path: '/v1/slow' });
    await entered.promise;
    await expect(
        service.request({ connectionId: connection.id, method: 'GET', path: '/v1/fast' })
    ).resolves.toMatchObject({ ok: true });
    let edited = false;
    const edit = service.rename(connection.id, 'Edited').then(() => {
        edited = true;
    });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(edited).toBe(false);
    release.resolve();
    await slow;
    await edit;
    expect(store.get(connection.id)?.name).toBe('Edited');
});

test('a credential the backend refuses over SSH reads as unauthorized, not unreachable', async () => {
    const connection = await add();
    revoked = true;
    expect(await service.request({ connectionId: connection.id, method: 'GET', path: '/v1/spaces' })).toMatchObject({
        ok: false,
        status: 401,
        error: 'unauthorized',
    });
    expect((await service.list()).find(c => c.id === connection.id)?.status).toBe('unauthorized');
});

test('an SSH identity check refused as busy forwards nothing and does not mark the connection unreachable', async () => {
    const connection = await add();
    const busy = new BackendService({
        store,
        tunnels: new BackendTunnels(new KnownHosts(path.join(dir, 'known_hosts')), runner),
        secrets,
        daemon: async () => async () => ({ status: 200, body: { memberships: [] } }),
        pool: new BackendPool({ lanes: { control: { sockets: 0, queue: 0 } } }),
    });
    const sent = seen.length;

    try {
        expect(await busy.request({ connectionId: connection.id, method: 'GET', path: '/v1/spaces' })).toMatchObject({
            ok: false,
            status: 0,
            error: 'busy',
        });
        expect(seen.slice(sent)).toEqual([]);
        expect((await busy.list()).find(c => c.id === connection.id)?.status).not.toBe('unreachable');
    } finally {
        busy.dispose();
    }
});

test('enrollment is refused for a trailing-slash or uppercase pairings path', async () => {
    const connection = await add();
    for (const path of ['/v1/pairings/', '/v1/pairings?x=1', '/v1/Pairings']) {
        await expect(service.request({ connectionId: connection.id, method: 'POST', path })).rejects.toThrow();
    }
});

test('an edit that matches the stored backend and account ends the identity quarantine', async () => {
    const connection = await add();
    backendId = 'other-backend';
    await service.request({ connectionId: connection.id, method: 'GET', path: '/v1/spaces' });
    backendId = 'backend-one';
    expect(store.get(connection.id)?.identityRejected).toBe(true);
    await service.addRemote({ ...input(), id: connection.id, fingerprint: key.fingerprint });
    expect(store.get(connection.id)?.identityRejected).toBeUndefined();
    expect(await service.request({ connectionId: connection.id, method: 'GET', path: '/v1/spaces' })).toMatchObject({
        ok: true,
    });
});

test('removing a connection whose credential update was interrupted leaves no marker behind', async () => {
    const connection = await add();
    failSave = true;
    failRollback = true;
    await expect(service.addRemote({ ...input(), id: connection.id, token: `${token}new` })).rejects.toThrow();
    failSave = false;
    failRollback = false;
    const marker = path.join(dir, 'secrets', `${connection.id}.secret.pending`);
    await access(marker);
    await service.remove(connection.id);
    await expect(access(marker)).rejects.toThrow();
});

test('an SSH edit with the credential left empty reuses the saved one only for the same host and address', async () => {
    const connection = await add();
    const before = seen.length;
    const edited = await service.addRemote({ ...input(), id: connection.id, name: 'Renamed', token: '' });
    expect(edited.name).toBe('Renamed');
    expect(seen.length).toBeGreaterThan(before);

    const sent = seen.length;
    await expect(
        service.addRemote({ ...input(), id: connection.id, ssh: { host: 'other-alias' }, token: '' })
    ).rejects.toThrow('changed host or address');
    await expect(
        service.addRemote({ ...input(), id: connection.id, url: 'http://127.0.0.1:9877', token: '' })
    ).rejects.toThrow('changed host or address');
    await expect(
        service.addRemote({ ...input(), id: connection.id, ssh: { host: 'fixture.test', user: 'other' }, token: '' })
    ).rejects.toThrow('changed host or address');
    expect(seen.length).toBe(sent);
    expect(store.get(connection.id)?.ssh).toEqual({ host: 'fixture.test' });
});

test('an SSH edit with the credential left empty does not reuse it after an identity mismatch', async () => {
    const connection = await add();
    backendId = 'other-backend';
    await service.request({ connectionId: connection.id, method: 'GET', path: '/v1/spaces' });
    backendId = 'backend-one';
    const sent = seen.length;
    await expect(service.addRemote({ ...input(), id: connection.id, token: '' })).rejects.toThrow(
        'changed host or address'
    );
    expect(seen.length).toBe(sent);
});

test('an SSH edit with the credential left empty and none saved asks for it', async () => {
    const connection = await add();
    await service.signOut(connection.id);
    await expect(service.addRemote({ ...input(), id: connection.id, token: '' })).rejects.toThrow(
        'Enter the member credential'
    );
});

test('close awaits process exit and ControlMaster teardown before an immediate open starts', async () => {
    await add();
    const events: string[] = [];
    let startCount = 0;
    const firstExitGate = deferred();
    const controlExitEntered = deferred();
    const controlExitGate = deferred();

    const orderedRunner: SshRunner = {
        async run(program, args, options) {
            if (args.includes('-O') && args.includes('exit')) {
                events.push('control-exit-start');
                controlExitEntered.resolve();
                await controlExitGate.promise;
                events.push('control-exit-done');
                return exit();
            }
            return runner.run(program, args, options);
        },
        start(args) {
            const generation = ++startCount;
            events.push(`start-${generation}`);
            const inner = runner.start(args);
            if (generation > 1) return inner;
            let finishExit!: (value: SshExit) => void;
            const delayedExit = new Promise<SshExit>(resolve => {
                finishExit = resolve;
            });
            return {
                pid: inner.pid,
                exited: delayedExit,
                kill() {
                    inner.kill();
                    void firstExitGate.promise.then(() => {
                        events.push('exit-1');
                        finishExit(exit());
                    });
                },
            };
        },
    };

    const orderedTunnels = new BackendTunnels(new KnownHosts(path.join(dir, 'known_hosts')), orderedRunner);
    try {
        await orderedTunnels.open('shared', input().ssh, input().url);
        expect(startCount).toBe(1);

        const closing = orderedTunnels.close('shared');
        const reopening = orderedTunnels.open('shared', input().ssh, input().url);

        await new Promise(resolve => setTimeout(resolve, 30));
        expect(startCount).toBe(1);

        firstExitGate.resolve();
        if (process.platform !== 'win32') {
            await controlExitEntered.promise;
            await new Promise(resolve => setTimeout(resolve, 30));
            expect(startCount).toBe(1);
            controlExitGate.resolve();
        }

        await closing;
        await expect(reopening).resolves.toMatch(/^http:\/\/127\.0\.0\.1:/);
        expect(events).toEqual([
            'start-1',
            'exit-1',
            ...(process.platform !== 'win32' ? ['control-exit-start', 'control-exit-done'] : []),
            'start-2',
        ]);
    } finally {
        orderedTunnels.dispose();
    }
});
