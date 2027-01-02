import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { WebSocketServer } from 'ws';

import { BackendPool, callBackend } from './client';
import { BackendSecrets } from './secrets';
import { BackendInputError, BackendService, checkBackendPath, checkBackendUrl } from './service';
import { ConnectionStore } from './store';

import type { Socket } from 'node:net';
import type { BackendConnection } from '../../shared/backends';
import type { DaemonCall } from '../localProcess';
import type { SecureStorage } from './secrets';

const CLIENT = `client_${'abcdefghij'.repeat(3)}`;
const ADMIN = `admin_${'abcdefghij'.repeat(3)}`;

const storage: SecureStorage = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async value => Buffer.from([...value].reverse().join('')),
    decryptStringAsync: async value => ({ result: [...value.toString()].reverse().join('') }),
};

interface Fake {
    server: Server;
    url: string;
    seen: { method?: string; url?: string; auth?: string; protocol?: string; body: string }[];
    /** Overrides the answer to the next requests: status and body. */
    answer: { status: number; body: unknown } | undefined;
    webStatus?: number;
    stop(): Promise<void>;
}

async function fakeBackend(backendId = 'remote-backend'): Promise<Fake> {
    const fake = { seen: [], answer: undefined } as unknown as Fake;

    fake.server = createServer(async (request: IncomingMessage, response) => {
        let body = '';

        for await (const chunk of request) body += chunk;

        fake.seen.push({
            method: request.method,
            url: request.url,
            auth: request.headers.authorization,
            protocol: request.headers['x-clowdy-backend-protocol'] as string | undefined,
            body,
        });

        const send = (status: number, value: unknown) => {
            response.writeHead(status, { 'content-type': 'application/json' });
            response.end(JSON.stringify(value));
        };

        if (request.method === 'HEAD' && request.url === '/') {
            response.writeHead(fake.webStatus ?? 200, { 'content-type': 'text/html; charset=utf-8' });
            return response.end();
        }

        if (fake.answer) return send(fake.answer.status, fake.answer.body);

        if (request.headers.authorization === `Bearer ${CLIENT}`) {
            if (request.url === '/v1/identity') {
                return send(200, {
                    backendId,
                    protocol: 1,
                    principal: { backendId, kind: 'client', userId: 'u1' },
                });
            }

            if (request.url === '/v1/users')
                return send(200, [
                    { id: 'u0', name: 'Bob' },
                    { id: 'u1', name: 'Alice' },
                ]);

            if (request.url?.endsWith('/daemon/v1/health')) return send(200, { ok: true });
            if (request.url === '/v1/spaces/same') return send(200, { id: 'same', teamId: 'org', name: 'Same' });
            if (request.url === '/v1/teams') return send(200, [{ id: 'org', name: 'Same' }]);
            if (request.url === '/v1/redirect') {
                response.writeHead(302, { location: 'http://127.0.0.1:1/' });

                return response.end();
            }

            return send(200, { echo: request.url });
        }

        if (request.headers.authorization === `Bearer ${ADMIN}`) {
            return send(200, { backendId, protocol: 1, principal: { backendId, kind: 'admin' } });
        }

        send(401, { error: 'unauthorized', message: 'Bad credential' });
    });
    const sockets = new WebSocketServer({ server: fake.server });
    sockets.on('connection', (socket, upgrade) => {
        socket.send(JSON.stringify({ v: 1, type: 'ready', protocol: 1, session: 'test', limits: {} }));
        socket.on('message', raw => {
            const frame = JSON.parse(String(raw));
            if (frame.type !== 'request') return;
            if (frame.method !== 'GET' && frame.lane === 'background') {
                socket.send(
                    JSON.stringify({
                        v: 1,
                        type: 'error',
                        id: frame.id,
                        code: 'unsupported_lane',
                        outcome: 'not_started',
                        message: `${frame.method} ${frame.path} does not run on the background lane`,
                    })
                );
                return;
            }
            const request = Readable.from(
                frame.body === undefined ? [] : [JSON.stringify(frame.body)]
            ) as IncomingMessage;
            request.method = frame.method;
            request.url = frame.path;
            request.headers = upgrade.headers;
            let status = 200;
            const response = {
                writeHead(code: number) {
                    status = code;
                },
                end(text?: string) {
                    socket.send(
                        JSON.stringify({
                            v: 1,
                            type: 'response',
                            id: frame.id,
                            status,
                            body: text ? JSON.parse(text) : null,
                        })
                    );
                },
            };
            fake.server.emit('request', request, response);
        });
    });
    await new Promise<void>(resolve => fake.server.listen(0, '127.0.0.1', resolve));
    fake.url = `http://127.0.0.1:${(fake.server.address() as { port: number }).port}`;
    fake.stop = () => {
        for (const socket of sockets.clients) socket.terminate();
        sockets.close();
        return new Promise(resolve => fake.server.close(() => resolve()));
    };

    return fake;
}

let dir: string;
let fakes: Fake[];

beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'clowdy-backend-service-'));
    fakes = [];
});
afterEach(async () => {
    await Promise.all(fakes.map(fake => fake.stop()));
    await rm(dir, { recursive: true, force: true });
});

const backend = async (id?: string) => {
    const fake = await fakeBackend(id);

    fakes.push(fake);

    return fake;
};

/** The daemon's worker API: the memberships it holds, and what was asked of it. */
function fakeDaemon(memberships: { backendId: string; machineId: string }[] = [], options: { down?: boolean } = {}) {
    const calls: string[] = [];
    const call: DaemonCall = async (method, urlPath) => {
        calls.push(`${method} ${urlPath}`);

        if (options.down) throw new Error('refused');

        if (method === 'GET') return { status: 200, body: { memberships, links: [] } };

        const index = memberships.findIndex(m => urlPath.endsWith(`/${m.backendId}`));

        if (index !== -1) memberships.splice(index, 1);

        return { status: 200, body: { ok: true } };
    };

    return { call, calls, memberships };
}

async function service(
    daemon = fakeDaemon(),
    pool?: BackendPool,
    cloud?: { name?: string; url: string; ca?: string | null },
    reconnectIntervalMs?: number
) {
    const store = new ConnectionStore(dir);

    await store.load();

    const opened: string[] = [];
    const instance = new BackendService({
        openBrowser: async url => {
            opened.push(url);
        },
        store,
        secrets: new BackendSecrets(path.join(dir, 'secrets'), storage),
        daemon: async () => daemon.call,
        deviceName: async () => 'MacBook Pro',
        ...(pool && { pool }),
        ...(cloud && { cloud }),
        ...(reconnectIntervalMs !== undefined && { reconnectIntervalMs }),
        wait: async () => undefined,
    });

    return { instance, store, opened };
}

describe('checkBackendPath', () => {
    test.each(['/v1/identity', '/v1/spaces/s1/tasks?status=open', '/v1/machines/m1/requests/r-1'])(
        'allows %s',
        path => {
            expect(checkBackendPath(path)).toBe(path);
        }
    );

    test.each([
        '',
        'v1/identity',
        '/v2/identity',
        '/v1/../admin',
        '/v1/a/./b',
        '/v1//identity',
        '/v1/a%2f..%2fb',
        '/v1/a%2E%2e/b',
        '/v1/a\\b',
        '/v1/a b',
        '/v1/a#frag',
        '/v1/pair',
        '/v1/pair/',
        '/V1/pair'.replace('V', 'v'),
        '/v1/worker/connect',
        '/v1/worker/connect?x=1',
        '/v1/client-trust/physical-confirm-desktop',
        'http://evil.example/v1/identity',
    ])('refuses %j', path => {
        expect(() => checkBackendPath(path)).toThrow(BackendInputError);
    });
});

describe('checkBackendUrl', () => {
    test('takes https, and http on this computer only, and only an origin', () => {
        expect(checkBackendUrl('https://backend.example:8443/')).toBe('https://backend.example:8443');
        expect(checkBackendUrl('http://127.0.0.1:4100')).toBe('http://127.0.0.1:4100');
        expect(checkBackendUrl('http://localhost:4100')).toBe('http://localhost:4100');
        expect(checkBackendUrl('http://[::1]:4100')).toBe('http://[::1]:4100');

        for (const bad of [
            'http://backend.example',
            'http://10.0.0.2:4100',
            'ftp://x',
            'https://user:pw@x.example',
            'https://x.example/path',
            'https://x.example?q=1',
            'nonsense',
        ]) {
            expect(() => checkBackendUrl(bad)).toThrow(BackendInputError);
        }
    });
});

describe('callBackend', () => {
    test('sends the credential and the protocol header, and never follows a redirect', async () => {
        const fake = await backend();
        const target = { url: fake.url, token: CLIENT };

        expect(await callBackend(target, { method: 'GET', path: '/v1/identity' })).toMatchObject({
            ok: true,
            status: 200,
        });
        expect(fake.seen[0]).toMatchObject({ auth: `Bearer ${CLIENT}`, protocol: '1' });
        expect(await callBackend(target, { method: 'GET', path: '/v1/redirect' })).toMatchObject({
            ok: false,
            status: 302,
        });
        expect(fake.seen).toHaveLength(2);
    });

    test('a refused connection is unreachable with status 0', async () => {
        const fake = await backend();
        const url = fake.url;

        await fake.stop();
        fakes.pop();

        expect(await callBackend({ url, token: CLIENT }, { method: 'GET', path: '/v1/identity' })).toMatchObject({
            ok: false,
            status: 0,
            error: 'unreachable',
        });
    });

    test('an answer over the size cap is cut off as unreachable', async () => {
        const fake = await backend();

        fake.answer = { status: 200, body: { text: 'x'.repeat(9 * 1024 * 1024) } };

        expect(await callBackend({ url: fake.url, token: CLIENT }, { method: 'GET', path: '/v1/big' })).toMatchObject({
            ok: false,
            status: 0,
        });
    });

    test('an error body of the backend comes through as error and message', async () => {
        const fake = await backend();

        expect(await callBackend({ url: fake.url, token: 'nope' }, { method: 'GET', path: '/v1/identity' })).toEqual({
            ok: false,
            status: 401,
            error: 'unauthorized',
            message: 'Bad credential',
        });
    });

    test('what an error body says beyond its code and message comes through as details', async () => {
        const fake = await backend();

        fake.answer = { status: 409, body: { error: 'conflict', reason: 'newer_version', currentVersion: 4 } };

        expect(
            await callBackend({ url: fake.url, token: CLIENT }, { method: 'PUT', path: '/v1/big', body: {} })
        ).toEqual({
            ok: false,
            status: 409,
            error: 'conflict',
            details: { reason: 'newer_version', currentVersion: 4 },
        });
    });
});

describe('BackendService', () => {
    test('starts without creating a local backend connection', async () => {
        const { instance } = await service();
        await instance.start();
        expect(await instance.list()).toEqual([]);
        await expect(instance.retry('local')).rejects.toThrow('does not exist');
    });

    test('adds a remote with the member name, keeps the credential out of the list and the file', async () => {
        const remote = await backend();
        const { instance, store } = await service();
        const added = await instance.addRemote({ name: ' Team ', url: `${remote.url}/`, token: CLIENT });

        expect(added).toMatchObject({
            kind: 'remote',
            name: 'Team',
            url: remote.url,
            backendId: 'remote-backend',
            user: { id: 'u1', name: 'Alice' },
            status: 'connected',
        });
        expect(JSON.stringify(await instance.list())).not.toContain(CLIENT);
        expect(await readFile(store.file, 'utf8')).not.toContain(CLIENT);
        expect(await readFile(path.join(dir, 'secrets', `${added.id}.secret`))).not.toEqual(Buffer.from(CLIENT));
    });

    test('silently confirms the first desktop through the local daemon and falls back to a code when unavailable', async () => {
        const remote = await backend();
        const daemon = fakeDaemon();
        const original = daemon.call;
        const pending = {
            id: 'desktop:current',
            trusted: false,
            bootstrapMachineId: 'anchor',
            requests: [],
            clients: [],
        };
        const trusted = { id: pending.id, trusted: true, requests: [], clients: [] };
        let result = { status: 404, body: {} };
        const confirmPath = '/v1/backend-worker/client-trust/remote-backend/confirm-desktop';
        const call = vi.spyOn(daemon, 'call').mockImplementation(async (method, url, body) => {
            if (url !== confirmPath) return original(method, url, body);
            if (result.status === 200) remote.answer = { status: 200, body: trusted };
            return result;
        });
        const { instance } = await service(daemon);
        const { id: connectionId } = await instance.addRemote({ name: 'Remote', url: remote.url, token: CLIENT });
        remote.answer = { status: 200, body: pending };
        const getStatus = () => instance.request({ connectionId, method: 'GET', path: '/v1/client-trust' });

        expect(await getStatus()).toMatchObject({ ok: true, body: pending });
        expect(call).toHaveBeenCalledWith('POST', confirmPath, {
            backendUrl: remote.url,
            backendCa: null,
            machineId: 'anchor',
            desktopToken: CLIENT,
        });
        result = { status: 200, body: { confirmed: true } };
        expect(await getStatus()).toMatchObject({ ok: true, body: trusted });
        call.mockClear();
        expect(await getStatus()).toMatchObject({ ok: true, body: trusted });
        expect(call).not.toHaveBeenCalled();
    });

    test('rejects http beyond this computer, a non-member credential, a wrong credential and a duplicate', async () => {
        const remote = await backend();
        const { instance } = await service();

        await expect(
            instance.addRemote({ name: 'x', url: 'http://backend.example:8443', token: CLIENT })
        ).rejects.toThrow('https');
        await expect(instance.addRemote({ name: 'x', url: remote.url, token: ADMIN })).rejects.toThrow(
            'not a member credential'
        );
        await expect(instance.addRemote({ name: 'x', url: remote.url, token: 'z'.repeat(30) })).rejects.toThrow(
            'refused the credential'
        );
        remote.answer = { status: 426, body: { error: 'protocol_mismatch' } };
        await expect(instance.addRemote({ name: 'x', url: remote.url, token: CLIENT })).rejects.toThrow(
            'another version of Clowdy'
        );
        remote.answer = undefined;
        await expect(instance.addRemote({ name: '', url: remote.url, token: CLIENT })).rejects.toThrow('1 to 80');
        await expect(instance.addRemote({ name: 'x'.repeat(81), url: remote.url, token: CLIENT })).rejects.toThrow(
            '1 to 80'
        );
        await expect(instance.addRemote({ name: 'x', url: remote.url, token: CLIENT, ca: 'junk' })).rejects.toThrow(
            'PEM'
        );
        expect(await instance.list()).toHaveLength(0);

        await instance.addRemote({ name: 'x', url: remote.url, token: CLIENT });
        await expect(instance.addRemote({ name: 'y', url: remote.url, token: CLIENT })).rejects.toThrow(
            'already connected'
        );
    });

    test('forwards a request with the bearer, and the status follows the answers', async () => {
        const remote = await backend();
        const { instance } = await service();
        const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });
        const changes: BackendConnection['status'][] = [];

        instance.onChange(connections => changes.push(connections[0]!.status));

        const ok = await instance.request({ connectionId: id, method: 'GET', path: '/v1/spaces?x=1' });

        expect(ok).toEqual({ ok: true, status: 200, body: { echo: '/v1/spaces?x=1' } });
        expect(remote.seen.at(-1)).toMatchObject({ auth: `Bearer ${CLIENT}`, protocol: '1' });

        remote.answer = { status: 401, body: { error: 'unauthorized' } };
        expect(await instance.request({ connectionId: id, method: 'GET', path: '/v1/spaces' })).toMatchObject({
            status: 401,
        });
        expect((await instance.list())[0]).toMatchObject({ status: 'unauthorized' });

        remote.answer = undefined;
        await instance.request({ connectionId: id, method: 'GET', path: '/v1/spaces' });
        expect((await instance.list())[0]).toMatchObject({ status: 'connected' });

        await remote.stop();
        fakes.pop();
        expect(await instance.request({ connectionId: id, method: 'GET', path: '/v1/spaces' })).toMatchObject({
            ok: false,
            status: 0,
            error: 'unreachable',
        });
        expect((await instance.list())[0]).toMatchObject({ status: 'unreachable' });
        expect(changes).toEqual(['unauthorized', 'connected', 'unreachable']);
    });

    test('requests of a saved connection reuse interactive sessions and sign-out closes them', async () => {
        const remote = await backend();
        const { instance } = await service();
        const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });
        const open = new Set<Socket>();
        let connections = 0;

        remote.server.on('connection', socket => {
            connections++;
            open.add(socket);
            socket.on('close', () => open.delete(socket));
        });

        for (let index = 0; index < 3; index++) {
            await instance.request({ connectionId: id, method: 'GET', path: '/v1/spaces' });
        }
        await instance.request({ connectionId: id, method: 'POST', path: '/v1/tasks', body: { title: 'x' } });
        // Saved foreground and background sessions are reused for subsequent calls.
        expect(connections).toBe(2);
        expect(open.size).toBe(2);

        await instance.signOut(id);
        expect(remote.seen.at(-1)).toMatchObject({
            method: 'POST',
            url: '/v1/session/revoke',
            auth: `Bearer ${CLIENT}`,
        });
        expect(connections).toBe(3);

        const end = Date.now() + 2000;

        while (open.size > 0 && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 5));
        expect(open.size).toBe(0);
    });

    test('a request refused because its lane is full leaves the connection status as it was', async () => {
        const remote = await backend();
        const { instance } = await service(undefined, new BackendPool({ lanes: { read: { sockets: 0, queue: 0 } } }));
        const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });
        const sent = remote.seen.length;

        expect(await instance.request({ connectionId: id, method: 'GET', path: '/v1/spaces' })).toMatchObject({
            ok: false,
            status: 0,
            error: 'busy',
        });
        expect((await instance.list())[0]).toMatchObject({ status: 'connected' });
        expect(await instance.request({ connectionId: id, method: 'POST', path: '/v1/tasks' })).toMatchObject({
            ok: true,
        });
        expect(remote.seen.slice(sent).map(seen => seen.url)).toEqual(['/v1/tasks']);
    });

    test('a background check refused as busy keeps the status it had, at start and on retry', async () => {
        const remote = await backend();
        const lanes = { background: { sockets: 0, queue: 0 } };
        const first = await service(undefined, new BackendPool({ lanes }));
        const { id } = await first.instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });
        const sent = remote.seen.length;

        expect(await first.instance.retry(id)).toMatchObject({ status: 'connected' });

        const second = await service(undefined, new BackendPool({ lanes }));

        await second.instance.start();
        expect((await second.instance.list())[0]).toMatchObject({ status: 'starting' });
        expect(remote.seen.slice(sent)).toEqual([]);
    });

    test.each([401, 403])(
        'an HTTP %i identity refusal remains unauthorized even if its error is busy',
        async status => {
            const remote = await backend();
            const { instance } = await service();
            const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });

            remote.answer = { status, body: { error: 'busy' } };
            expect(await instance.retry(id)).toMatchObject({ status: 'unauthorized' });
        }
    );

    test('a check past the request limit says so instead of doubting the address', async () => {
        const remote = await backend();
        const { instance } = await service();
        const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });
        const message = 'Too many requests. Try again in a minute.';

        remote.answer = { status: 429, body: { error: 'rate_limited', message } };
        expect(await instance.retry(id)).toMatchObject({ status: 'unreachable', detail: message });
        remote.answer = undefined;
        expect(await instance.retry(id)).toMatchObject({ status: 'connected' });
    });

    test('a connection that came back tells of it once, not again with every answer', async () => {
        const remote = await backend();
        const { instance } = await service();
        const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });

        remote.answer = { status: 401, body: { error: 'unauthorized' } };
        await instance.request({ connectionId: id, method: 'GET', path: '/v1/spaces' });
        remote.answer = undefined;
        const changes: BackendConnection[] = [];
        instance.onChange(connections => changes.push(connections[0]!));

        for (let index = 0; index < 3; index++) {
            await instance.request({ connectionId: id, method: 'GET', path: '/v1/spaces' });
        }

        expect(changes).toHaveLength(1);
        expect(changes[0]).toMatchObject({ status: 'connected' });
        expect(changes[0]!.detail).toBeUndefined();
    });

    test('a request on an unknown connection, a bad method or a refused path throws before anything is sent', async () => {
        const remote = await backend();
        const { instance } = await service();
        const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });
        const sent = remote.seen.length;

        await expect(
            instance.request({ connectionId: 'bk_0000000000000000', method: 'GET', path: '/v1/x' })
        ).rejects.toThrow('does not exist');
        await expect(instance.request({ connectionId: id, method: 'TRACE' as 'GET', path: '/v1/x' })).rejects.toThrow(
            'method'
        );
        await expect(instance.request({ connectionId: id, method: 'GET', path: '/v1/pair' })).rejects.toThrow(
            'not a member route'
        );
        await expect(instance.request({ connectionId: id, method: 'GET', path: '/v1/../x' })).rejects.toThrow(
            'not valid'
        );
        expect(remote.seen).toHaveLength(sent);
    });

    test('rename, retry and remove change the saved connection and forget its credential', async () => {
        const remote = await backend();
        const { instance, store } = await service();
        const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });

        expect(await instance.rename(id, 'Work')).toMatchObject({ name: 'Work' });
        await expect(instance.rename(id, '')).rejects.toThrow('1 to 80');

        remote.answer = { status: 401, body: { error: 'unauthorized' } };
        expect(await instance.retry(id)).toMatchObject({ status: 'unauthorized' });
        remote.answer = undefined;
        expect(await instance.retry(id)).toMatchObject({ status: 'connected' });

        await instance.remove(id);
        expect(store.list()).toEqual([]);
        await expect(readFile(path.join(dir, 'secrets', `${id}.secret`))).rejects.toThrow();
        expect(await instance.list()).toHaveLength(0);
    });

    test('a saved connection is checked at start and an unreachable one says so', async () => {
        const remote = await backend();
        const first = await service();
        const { id } = await first.instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });
        const second = await service();

        expect((await second.instance.list())[0]).toMatchObject({ id, status: 'starting' });

        await remote.stop();
        fakes.pop();
        await second.instance.start();

        expect((await second.instance.list())[0]).toMatchObject({ id, status: 'unreachable' });
    });

    describe('this computer and its sign-in', () => {
        const sent = (remote: Fake) =>
            remote.seen.filter(r => r.url === '/v1/session/device').map(r => JSON.parse(r.body) as object);
        const platform = { win32: 'windows', darwin: 'darwin' }[process.platform as string] ?? 'linux';

        test('tells the backend its name and machine once, and again when the machine becomes known', async () => {
            const remote = await backend();
            const daemon = fakeDaemon();
            const { instance } = await service(daemon);
            const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });

            await instance.retry(id);
            await vi.waitFor(() => expect(sent(remote)).toHaveLength(1));
            expect(sent(remote)[0]).toEqual({ deviceName: 'MacBook Pro', platform });

            daemon.memberships.push({ backendId: 'remote-backend', machineId: 'machine-1' });
            await instance.request({ connectionId: id, method: 'GET', path: '/v1/machines' });
            await vi.waitFor(() => expect(sent(remote)).toHaveLength(2));
            expect(sent(remote)[1]).toEqual({ deviceName: 'MacBook Pro', platform, machineId: 'machine-1' });

            const asked = daemon.calls.length;
            await instance.request({ connectionId: id, method: 'GET', path: '/v1/machines' });
            await vi.waitFor(() => expect(daemon.calls.length).toBeGreaterThan(asked));
            await instance.request({ connectionId: id, method: 'GET', path: '/v1/spaces' });
            expect(sent(remote)).toHaveLength(2);
        });

        test.each([
            [404, 1],
            [503, 2],
        ])('a backend that answers %i to it stays connected and hears it %i time(s)', async (status, times) => {
            const calls: string[] = [];
            const pool = new BackendPool();
            const call = pool.call.bind(pool);
            pool.call = async (target, request) => {
                if (request.path !== '/v1/session/device') return call(target, request);
                calls.push(request.method);
                return { ok: false, status, error: 'refused' };
            };
            const remote = await backend();
            const daemon = fakeDaemon();
            const { instance } = await service(daemon, pool);
            const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });

            await instance.retry(id);
            await vi.waitFor(() => expect(calls).toHaveLength(1));
            await new Promise(resolve => setTimeout(resolve, 10));
            const asked = daemon.calls.length;
            await instance.retry(id);
            await vi.waitFor(() => expect(daemon.calls.length).toBeGreaterThan(asked));
            await new Promise(resolve => setTimeout(resolve, 10));

            expect(calls).toHaveLength(times);
            expect((await instance.list())[0]).toMatchObject({ status: 'connected' });
        });

        test('signing out drops the membership of this computer', async () => {
            const remote = await backend();
            const daemon = fakeDaemon([
                { backendId: 'remote-backend', machineId: 'machine-1' },
                { backendId: 'other-backend', machineId: 'machine-2' },
            ]);
            const { instance } = await service(daemon);
            const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });

            await expect(instance.signOut(id)).resolves.toMatchObject({ status: 'signedOut' });
            expect(daemon.memberships).toEqual([{ backendId: 'other-backend', machineId: 'machine-2' }]);
        });

        test('a daemon that does not answer does not hold up signing out', async () => {
            const remote = await backend();
            const { instance } = await service(fakeDaemon([], { down: true }));
            const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });

            await expect(instance.signOut(id)).resolves.toMatchObject({ status: 'signedOut' });
        });

        test('a sign-out the backend refuses keeps the membership', async () => {
            const remote = await backend();
            const daemon = fakeDaemon([{ backendId: 'remote-backend', machineId: 'machine-1' }]);
            const { instance } = await service(daemon);
            const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });

            remote.answer = { status: 503, body: { error: 'unavailable' } };
            await expect(instance.signOut(id)).rejects.toThrow("Couldn't sign out on the backend");
            expect(daemon.memberships).toHaveLength(1);
        });
    });

    describe('leaving a backend', () => {
        const enrolled = () => fakeDaemon([{ backendId: 'remote-backend', machineId: 'machine-1' }]);

        test('revokes this computer with the member credential and drops the membership', async () => {
            const remote = await backend();
            const daemon = enrolled();
            const { instance, store } = await service(daemon);
            const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });
            const left = await instance.leave(id);

            expect(left.revocationPending).toBeUndefined();
            expect(remote.seen.at(-1)).toMatchObject({
                method: 'DELETE',
                url: '/v1/machines/machine-1',
                auth: `Bearer ${CLIENT}`,
            });
            expect(daemon.memberships).toEqual([]);
            expect(daemon.calls).toContain('DELETE /v1/backend-worker/memberships/remote-backend');
            expect(store.get(id)?.revocationPending).toBeUndefined();
        });

        test('a backend that no longer knows the machine (404) counts as revoked', async () => {
            const remote = await backend();
            const { instance } = await service(enrolled());
            const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });

            remote.answer = { status: 404, body: { error: 'not_found' } };

            expect((await instance.leave(id)).revocationPending).toBeUndefined();
        });

        test('an offline backend: the membership is dropped, the revocation stays pending without any credential', async () => {
            const remote = await backend();
            const daemon = enrolled();
            const { instance, store } = await service(daemon);
            const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });

            await remote.stop();
            fakes.pop();

            const left = await instance.leave(id);

            expect(left).toMatchObject({
                revocationPending: { machineId: 'machine-1' },
                detail: 'This computer is disconnected here but still enrolled on the backend',
            });
            expect(daemon.memberships).toEqual([]);
            expect(store.get(id)?.revocationPending).toEqual({ machineId: 'machine-1' });
            expect(await readFile(path.join(dir, 'connections.json'), 'utf8')).not.toContain(CLIENT);
        });

        test('a refusal other than 404 keeps the revocation pending', async () => {
            const remote = await backend();
            const { instance } = await service(enrolled());
            const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });

            remote.answer = { status: 403, body: { error: 'forbidden' } };

            expect((await instance.leave(id)).revocationPending).toEqual({ machineId: 'machine-1' });
        });

        test('retry and the next start revoke a pending machine once the backend answers', async () => {
            const remote = await backend();
            const daemon = enrolled();
            const first = await service(daemon);
            const { id } = await first.instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });

            remote.answer = { status: 500, body: { error: 'internal' } };
            await first.instance.leave(id);
            remote.answer = undefined;

            const sent = remote.seen.length;
            const retried = await first.instance.retry(id);

            expect(retried.revocationPending).toBeUndefined();
            expect(remote.seen.slice(sent).some(r => r.method === 'DELETE' && r.url === '/v1/machines/machine-1')).toBe(
                true
            );
            expect(first.store.get(id)?.revocationPending).toBeUndefined();
        });

        test('a computer paired again is not revoked by the pending retry', async () => {
            const remote = await backend();
            const daemon = enrolled();
            const first = await service(daemon);
            const { id } = await first.instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });

            remote.answer = { status: 500, body: { error: 'internal' } };
            await first.instance.leave(id);
            remote.answer = undefined;
            // Pairing again keeps the machine id.
            daemon.memberships.push({ backendId: 'remote-backend', machineId: 'machine-1' });

            const sent = remote.seen.length;
            const retried = await first.instance.retry(id);

            expect(retried.revocationPending).toBeUndefined();
            expect(remote.seen.slice(sent).some(r => r.method === 'DELETE')).toBe(false);
            expect(daemon.memberships).toHaveLength(1);
        });

        test('remove keeps the connection while the revocation is pending, then forgets it once it succeeds', async () => {
            const remote = await backend();
            const { instance, store } = await service(enrolled());
            const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });

            remote.answer = { status: 500, body: { error: 'internal' } };
            await expect(instance.remove(id)).rejects.toThrow('could not be removed');
            expect(store.get(id)?.revocationPending).toEqual({ machineId: 'machine-1' });
            expect((await instance.list())[0]).toMatchObject({ id, revocationPending: { machineId: 'machine-1' } });

            remote.answer = undefined;
            await instance.remove(id);
            expect(store.list()).toEqual([]);
        });

        test('remove of a computer that is not enrolled only forgets the connection; an unknown daemon blocks it', async () => {
            const remote = await backend();
            const { instance, store } = await service(fakeDaemon());
            const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });
            const sent = remote.seen.length;

            await instance.remove(id);
            expect(store.list()).toEqual([]);
            expect(remote.seen.slice(sent)).toEqual([]);

            const down = await service(fakeDaemon([], { down: true }));
            const second = await down.instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });

            await expect(down.instance.remove(second.id)).rejects.toThrow('Start the daemon');
            expect(down.store.get(second.id)).toBeDefined();
        });
    });
});

describe('registered administration navigation', () => {
    test('opens each same-named backend at its own registered origin without credentials', async () => {
        const first = await backend('first');
        const second = await backend('second');
        const { instance, opened } = await service();
        const a = await instance.addRemote({ name: 'Same', url: first.url, token: CLIENT });
        const b = await instance.addRemote({ name: 'Same', url: second.url, token: CLIENT });
        await instance.openAdministration(b.id);
        await instance.openAdministration(a.id);
        expect(opened).toEqual([second.url + '/', first.url + '/']);
        expect(opened.join()).not.toContain(CLIENT);
        await expect(instance.openAdministration('https://evil.test')).rejects.toThrow();
    });

    test('checks Space and Organization IDs and refuses changed backend identity and denied scope', async () => {
        const fake = await backend();
        const { instance, opened } = await service();
        const connection = await instance.addRemote({ name: 'Same', url: fake.url, token: CLIENT });
        await instance.openAdministration(connection.id, { organizationId: 'org', spaceId: 'same' });
        await instance.openAdministration(connection.id, { organizationId: 'org' });
        expect(opened.splice(0)).toEqual([
            fake.url + '/?organization=org&page=space&space=same',
            fake.url + '/?organization=org&page=overview',
        ]);
        // Identity is rechecked for each action; a refusal never opens a browser.
        fake.answer = { status: 401, body: { error: 'unauthorized' } };
        await expect(instance.openAdministration(connection.id)).rejects.toThrow();
        fake.answer = {
            status: 200,
            body: { backendId: 'other', protocol: 1, principal: { kind: 'client', userId: 'u1' } },
        };
        await expect(instance.openAdministration(connection.id)).rejects.toThrow('another backend');
        fake.answer = {
            status: 200,
            body: { backendId: 'remote-backend', protocol: 1, principal: { kind: 'client', userId: 'other' } },
        };
        await expect(instance.openAdministration(connection.id)).rejects.toThrow('another account');
        fake.answer = undefined;
        await expect(
            instance.openAdministration(connection.id, { organizationId: 'wrong', spaceId: 'same' })
        ).rejects.toThrow();
        expect(opened).toEqual([]);
    });
});

test.each([404, 403, 302, 503])(
    'administration does not open a browser when the registered web root returns %s',
    async status => {
        const fake = await backend();
        const { instance, opened } = await service();
        const connection = await instance.addRemote({ name: 'Same', url: fake.url, token: CLIENT });
        fake.webStatus = status;
        await expect(instance.openAdministration(connection.id)).rejects.toThrow('does not provide web administration');
        expect(opened).toEqual([]);
        expect(fake.seen.at(-1)).toMatchObject({ method: 'HEAD', url: '/', auth: undefined });
    }
);

test('offline registered backend does not open a browser', async () => {
    const fake = await backend();
    const { instance, opened } = await service();
    const connection = await instance.addRemote({ name: 'Same', url: fake.url, token: CLIENT });
    await fake.stop();
    fakes.splice(fakes.indexOf(fake), 1);
    await expect(instance.openAdministration(connection.id)).rejects.toThrow();
    expect(opened).toEqual([]);
});

test('ensureWorkspace awaits reconnect on an existing offline proxy before returning its status', async () => {
    const fake = await backend();
    const { instance } = await service();
    const connection = await instance.addRemote({ name: 'Team', url: fake.url, token: CLIENT });

    fake.answer = { status: 503, body: { error: 'offline' } };
    const first = await instance.ensureWorkspace({ connectionId: connection.id, machineId: 'mach_1' });
    expect(first.status).toBe('offline');

    fake.answer = undefined;
    const retried = await instance.ensureWorkspace({ connectionId: connection.id, machineId: 'mach_1' });
    expect(retried.status).toBe('connected');
    expect(retried.url).toBe(first.url);
    expect(retried.token).toBe(first.token);
});

test('built-in Clowdy Cloud preset stays non-removable, signs in and out, and survives restart', async () => {
    const cloud = await backend('cloud-backend');
    let state = '';
    const originalHandler = cloud.server.listeners('request')[0] as (
        req: IncomingMessage,
        res: { writeHead: (s: number, h?: Record<string, string>) => void; end: (b?: string) => void }
    ) => void;
    cloud.server.removeAllListeners('request');
    cloud.server.on('request', async (request, response) => {
        if (request.url === '/auth/desktop/start' && request.method === 'POST') {
            let body = '';
            for await (const chunk of request) body += chunk;
            state = (JSON.parse(body) as { state: string }).state;
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(
                JSON.stringify({
                    id: '11111111-1111-1111-1111-111111111111',
                    pollSecret: 'poll_secret_12345678901234567890',
                    state,
                    backendId: 'cloud-backend',
                    verificationCode: 'ABCD-2345',
                    expiresAt: Date.now() + 300_000,
                })
            );
            return;
        }
        if (request.url === '/auth/desktop/poll' && request.method === 'POST') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(
                JSON.stringify({
                    status: 'complete',
                    backendId: 'cloud-backend',
                    state,
                    credential: {
                        token: CLIENT,
                        principal: { backendId: 'cloud-backend', kind: 'client', userId: 'u1' },
                    },
                    expiresAt: Date.now() + 300_000,
                })
            );
            return;
        }
        if (request.url === '/v1/session/revoke' && request.method === 'POST') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ ok: true }));
            return;
        }
        originalHandler(request, response);
    });

    const { instance, opened } = await service(fakeDaemon(), undefined, { url: cloud.url });
    await instance.start();
    // Signed-out Clowdy Cloud stays listed without contacting the remote backend on startup.
    expect(cloud.seen).toHaveLength(0);
    expect(await instance.list()).toMatchObject([
        { id: 'cloud', kind: 'remote', builtin: true, name: 'Clowdy Cloud', url: cloud.url, status: 'signedOut' },
    ]);

    await expect(instance.remove('cloud')).rejects.toThrow('cannot be removed');
    await expect(instance.rename('cloud', 'Other')).rejects.toThrow('cannot be renamed');
    expect((await instance.retry('cloud')).status).toBe('signedOut');

    const signedIn = await instance.signIn({ connectionId: 'cloud' });
    expect(opened[0]).toContain(`${cloud.url}/?desktop=11111111-1111-1111-1111-111111111111`);
    expect(signedIn).toMatchObject({
        id: 'cloud',
        builtin: true,
        name: 'Clowdy Cloud',
        status: 'connected',
        backendId: 'cloud-backend',
        user: { id: 'u1', name: 'Alice' },
    });

    // Reloading from disk keeps Clowdy Cloud signed in and connected.
    const { instance: reloaded } = await service(fakeDaemon(), undefined, { url: cloud.url });
    await reloaded.start();
    expect(await reloaded.list()).toMatchObject([
        { id: 'cloud', builtin: true, status: 'connected', user: { id: 'u1', name: 'Alice' } },
    ]);

    const signedOut = await reloaded.signOut('cloud');
    expect(signedOut).toMatchObject({
        id: 'cloud',
        builtin: true,
        name: 'Clowdy Cloud',
        status: 'signedOut',
        user: null,
        backendId: null,
    });
});

test('refreshes user profile fields from /v1/identity and repairs a cached userId name', async () => {
    const cloud = await backend('cloud-backend');
    const originalHandler = cloud.server.listeners('request').at(-1) as (
        request: IncomingMessage,
        response: import('node:http').ServerResponse
    ) => void;
    cloud.server.removeAllListeners('request');
    cloud.server.on('request', (request, response) => {
        if (request.url === '/v1/identity') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(
                JSON.stringify({
                    backendId: 'cloud-backend',
                    protocol: 1,
                    principal: { backendId: 'cloud-backend', kind: 'client', userId: 'u1' },
                    user: {
                        id: 'u1',
                        name: 'Maksim Kachurin',
                        email: 'maksim@example.test',
                        avatar: { kind: 'gaze' },
                    },
                })
            );
            return;
        }
        originalHandler(request, response);
    });

    const store = new ConnectionStore(dir);
    await store.load();
    await store.save({
        id: 'cloud',
        name: 'Clowdy Cloud',
        url: cloud.url,
        ca: null,
        backendId: 'cloud-backend',
        userId: 'u1',
        // Legacy connection where /v1/users 403 left userId cached as userName.
        userName: 'u1',
    });
    const secrets = new BackendSecrets(path.join(dir, 'secrets'), storage);
    await secrets.save('cloud', CLIENT);

    const { instance } = await service(fakeDaemon(), undefined, { url: cloud.url });
    await instance.start();
    const checked = await instance.retry('cloud');
    expect(checked.user).toEqual({
        id: 'u1',
        name: 'Maksim Kachurin',
        email: 'maksim@example.test',
        avatar: { kind: 'gaze' },
    });

    const reloaded = new ConnectionStore(dir);
    await reloaded.load();
    expect(reloaded.list()[0]).toMatchObject({
        userName: 'Maksim Kachurin',
        userEmail: 'maksim@example.test',
        userAvatar: { kind: 'gaze' },
    });
});

test('automatically retries an unreachable cloud backend on the reconnect interval until it answers', async () => {
    let down = true;
    const cloud = await fakeBackend('cloud-backend');
    cloud.server.prependListener('connection', (socket: Socket) => {
        if (down) socket.destroy();
    });
    fakes.push(cloud);

    const store = new ConnectionStore(dir);
    await store.load();
    await store.save({
        id: 'cloud',
        name: 'Clowdy Cloud',
        url: cloud.url,
        ca: null,
        backendId: 'cloud-backend',
        userId: 'u1',
        userName: 'Alice',
    });
    const secrets = new BackendSecrets(path.join(dir, 'secrets'), storage);
    await secrets.save('cloud', CLIENT);

    const { instance } = await service(fakeDaemon(), undefined, { url: cloud.url }, 25);
    try {
        await instance.start();
        expect((await instance.list()).find(c => c.id === 'cloud')).toMatchObject({ status: 'unreachable' });

        // Still fails once, then recovers on a later automatic tick without calling retry() manually.
        await new Promise(resolve => setTimeout(resolve, 40));
        expect((await instance.list()).find(c => c.id === 'cloud')).toMatchObject({ status: 'unreachable' });

        down = false;
        await vi.waitFor(
            async () => {
                expect((await instance.list()).find(c => c.id === 'cloud')).toMatchObject({ status: 'connected' });
            },
            { timeout: 1000 }
        );
    } finally {
        instance.dispose();
    }
});

test('enrolls connected SSH machines into active remote and routes via direct tunnel', async () => {
    const sshDaemonCalls: { method: string; path: string; body?: unknown }[] = [];
    let sshPaired = false;

    const remote = await backend('b_cloud');
    const originalHandler = remote.server.listeners('request').at(-1) as (
        request: IncomingMessage,
        response: import('node:http').ServerResponse
    ) => void;
    remote.server.removeAllListeners('request');
    remote.server.on('request', (request, response) => {
        if (request.url === '/v1/pairings' && request.method === 'POST') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ code: 'CLOUD_PAIR_1' }));
            return;
        }
        if (request.url === '/v1/machines' && request.method === 'GET') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(
                JSON.stringify(
                    sshPaired ? [{ id: 'm_ssh_cloud', ownerUserId: 'u1', workspace: { access: 'owner' } }] : []
                )
            );
            return;
        }
        if (request.url === '/v1/machines/m_ssh_cloud' && request.method === 'GET') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ id: 'm_ssh_cloud', ownerUserId: 'u1', controllerRequired: true }));
            return;
        }
        originalHandler(request, response);
    });

    const directServer = createServer((req, res) => {
        if (req.url === '/v1/health') res.end('{"ok":true}');
        else res.writeHead(200, { 'content-type': 'application/json' }).end('{"via":"ssh-tunnel"}');
    });
    await new Promise<void>(resolve => directServer.listen(0, '127.0.0.1', resolve));
    const directPort = (directServer.address() as { port: number }).port;

    const store = new ConnectionStore(dir);
    await store.load();
    await store.save({
        id: 'cloud',
        name: 'Clowdy Cloud',
        url: remote.url,
        ca: null,
        backendId: 'b_cloud',
        userId: 'u1',
        userName: 'Alice',
    });
    const secrets = new BackendSecrets(path.join(dir, 'secrets'), storage);
    await secrets.save('cloud', CLIENT);

    const persistedIds: Record<string, string>[] = [];
    const instance = new BackendService({
        store,
        secrets,
        daemon: async () => fakeDaemon().call,
        cloud: { url: remote.url },
        wait: async () => undefined,
        onSshRemoteMachineIds: (_envId, ids) => {
            persistedIds.push(ids);
        },
    });
    try {
        await instance.start();
        await instance.retry('cloud');

        const bindings = await instance.enrollSshDaemon({
            environmentId: 'env_gpu',
            name: 'GPU Box',
            address: { url: `http://127.0.0.1:${directPort}`, token: 'direct-tok' },
            daemon: async (method, urlPath, body) => {
                sshDaemonCalls.push({ method, path: urlPath, body });
                if (method === 'GET' && urlPath === '/v1/backend-worker') {
                    return { status: 200, body: { memberships: [], links: [] } };
                }
                if (method === 'POST' && urlPath === '/v1/backend-worker/pair') {
                    sshPaired = true;
                    return { status: 200, body: { machine: { id: 'm_ssh_cloud' } } };
                }
                return { status: 404, body: null };
            },
        });

        expect(bindings).toEqual({ b_cloud: 'm_ssh_cloud' });
        expect(persistedIds).toEqual([{ b_cloud: 'm_ssh_cloud' }]);
        expect(sshDaemonCalls).toContainEqual({
            method: 'POST',
            path: '/v1/backend-worker/pair',
            body: { url: remote.url, code: 'CLOUD_PAIR_1', name: 'GPU Box', remoteAccess: true },
        });
        expect(sshDaemonCalls).toContainEqual({
            method: 'POST',
            path: '/v1/backend-worker/client-trust/b_cloud/confirm-desktop',
            body: {
                backendUrl: remote.url,
                backendCa: null,
                machineId: 'm_ssh_cloud',
                desktopToken: CLIENT,
            },
        });
        const workspace = await instance.ensureWorkspace({ connectionId: 'cloud', machineId: 'm_ssh_cloud' });
        const snapshot = await fetch(`${workspace.url}/v1/snapshot`, {
            headers: { authorization: `Bearer ${workspace.token}`, origin: 'app://clowdy' },
        });
        expect(await snapshot.json()).toEqual({ via: 'ssh-tunnel' });
        expect(remote.seen.some(r => r.url?.includes('/daemon/v1/snapshot'))).toBe(false);
    } finally {
        instance.dispose();
        directServer.closeAllConnections();
        await new Promise<void>(resolve => directServer.close(() => resolve()));
    }
});

test('enables controllerRequired via PATCH when an older SSH daemon pairs without remoteAccess and falls back to SSH daemon for confirm-desktop', async () => {
    const patchCalls: { url?: string; body?: unknown }[] = [];
    const sshConfirmCalls: unknown[] = [];
    const remote = await backend('b_cloud');
    const pending = {
        id: 'desktop:current',
        trusted: false,
        bootstrapMachineId: 'm_ssh_cloud',
        requests: [],
        clients: [],
    };
    const trusted = { id: pending.id, trusted: true, requests: [], clients: [] };
    let desktopConfirmed = false;
    let controllerRequired = false;
    let sshPaired = false;

    const originalHandler = remote.server.listeners('request').at(-1) as (
        request: IncomingMessage,
        response: import('node:http').ServerResponse
    ) => void;
    remote.server.removeAllListeners('request');
    remote.server.on('request', (request, response) => {
        if (request.url === '/v1/pairings' && request.method === 'POST') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ code: 'CLOUD_PAIR_LEGACY' }));
            return;
        }
        if (request.url === '/v1/machines' && request.method === 'GET') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify([]));
            return;
        }
        if (request.url === '/v1/machines/m_ssh_cloud' && request.method === 'GET') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ id: 'm_ssh_cloud', ownerUserId: 'u1', controllerRequired }));
            return;
        }
        if (request.url === '/v1/machines/m_ssh_cloud' && request.method === 'PATCH') {
            const chunks: Buffer[] = [];
            request.on('data', c => chunks.push(Buffer.from(c)));
            request.on('end', () => {
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { controllerRequired?: boolean };
                if (typeof body.controllerRequired === 'boolean') controllerRequired = body.controllerRequired;
                patchCalls.push({ url: request.url, body });
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ id: 'm_ssh_cloud', controllerRequired }));
            });
            return;
        }
        if (request.url === '/v1/spaces' && request.method === 'GET') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify([]));
            return;
        }
        if (request.url === '/v1/client-trust' && request.method === 'GET') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify(desktopConfirmed ? trusted : pending));
            return;
        }
        originalHandler(request, response);
    });

    const store = new ConnectionStore(dir);
    await store.load();
    await store.save({
        id: 'cloud',
        name: 'Clowdy Cloud',
        url: remote.url,
        ca: null,
        backendId: 'b_cloud',
        userId: 'u1',
        userName: 'Alice',
    });
    const secrets = new BackendSecrets(path.join(dir, 'secrets'), storage);
    await secrets.save('cloud', CLIENT);

    const instance = new BackendService({
        store,
        secrets,
        daemon: async () => fakeDaemon().call,
        cloud: { url: remote.url },
        wait: async () => undefined,
    });
    try {
        await instance.start();
        await instance.retry('cloud');

        let allowConfirm = false;
        await instance.enrollSshDaemon({
            environmentId: 'env_legacy',
            name: 'Legacy Box',
            address: { url: 'http://127.0.0.1:49999', token: 'direct-tok' },
            daemon: async (method, urlPath, body) => {
                if (method === 'GET' && urlPath === '/v1/backend-worker') {
                    return {
                        status: 200,
                        body: {
                            memberships: sshPaired
                                ? [{ backendId: 'b_cloud', url: remote.url, machineId: 'm_ssh_cloud' }]
                                : [],
                            links: [],
                        },
                    };
                }
                if (method === 'POST' && urlPath === '/v1/backend-worker/pair') {
                    sshPaired = true;
                    return { status: 200, body: { machine: { id: 'm_ssh_cloud' } } };
                }
                if (method === 'POST' && urlPath === '/v1/backend-worker/client-trust/b_cloud/confirm-desktop') {
                    sshConfirmCalls.push(body);
                    if (allowConfirm) {
                        desktopConfirmed = true;
                        return { status: 200, body: { confirmed: true } };
                    }
                    return { status: 200, body: { confirmed: false } };
                }
                return { status: 404, body: null };
            },
        });

        expect(patchCalls).toEqual([{ url: '/v1/machines/m_ssh_cloud', body: { controllerRequired: true } }]);
        expect(sshConfirmCalls).toHaveLength(1);

        allowConfirm = true;
        const trust = await instance.request({ connectionId: 'cloud', method: 'GET', path: '/v1/client-trust' });
        expect(trust).toMatchObject({ ok: true, body: trusted });
        expect(sshConfirmCalls).toHaveLength(2);
    } finally {
        instance.dispose();
    }
});

test('keeps an active remote connection connected when a single request fails with status 0 while /v1/identity still answers', async () => {
    const store = new ConnectionStore(dir);
    await store.load();
    const secrets = new BackendSecrets(path.join(dir, 'secrets'), storage);
    const instance = new BackendService({
        store,
        secrets,
        daemon: async () => fakeDaemon().call,
        wait: async () => undefined,
        call: async (_target, request) => {
            if (request.path === '/v1/identity') {
                return {
                    ok: true,
                    status: 200,
                    body: {
                        backendId: 'b_live',
                        protocol: 1,
                        principal: { kind: 'client', userId: 'u1' },
                        user: { id: 'u1', name: 'Alice' },
                    },
                };
            }
            if (request.path === '/v1/spaces/s1/folders') {
                return { ok: false, status: 0, error: 'unknown_outcome', message: 'The connection closed' };
            }
            if (request.path === '/v1/spaces/s1/large') {
                return { ok: false, status: 0, error: 'completed_outcome', message: 'Too large' };
            }
            return { ok: true, status: 200, body: {} };
        },
    });
    try {
        const { id } = await instance.addRemote({ name: 'Live', url: 'https://live.example', token: CLIENT });
        expect((await instance.list()).find(c => c.id === id)?.status).toBe('connected');

        const failed = await instance.request({ connectionId: id, method: 'POST', path: '/v1/spaces/s1/folders' });
        expect(failed).toMatchObject({ ok: false, status: 0, error: 'unknown_outcome' });
        expect((await instance.list()).find(c => c.id === id)?.status).toBe('connected');

        const completed = await instance.request({ connectionId: id, method: 'GET', path: '/v1/spaces/s1/large' });
        expect(completed).toMatchObject({ ok: false, status: 0, error: 'completed_outcome' });
        expect((await instance.list()).find(c => c.id === id)?.status).toBe('connected');
    } finally {
        instance.dispose();
    }
});

test('keeps a connection whose check after a failed request is only over the request limit', async () => {
    const store = new ConnectionStore(dir);
    await store.load();
    let limited = false;
    const instance = new BackendService({
        store,
        secrets: new BackendSecrets(path.join(dir, 'secrets'), storage),
        daemon: async () => fakeDaemon().call,
        wait: async () => undefined,
        call: async (_target, request) => {
            if (request.path !== '/v1/identity')
                return { ok: false, status: 0, error: 'unknown_outcome', message: 'The connection closed' };
            if (limited) return { ok: false, status: 429, error: 'rate_limited' };
            return {
                ok: true,
                status: 200,
                body: {
                    backendId: 'b_live',
                    protocol: 1,
                    principal: { kind: 'client', userId: 'u1' },
                    user: { id: 'u1', name: 'Alice' },
                },
            };
        },
    });
    try {
        const { id } = await instance.addRemote({ name: 'Live', url: 'https://live.example', token: CLIENT });
        limited = true;
        await instance.request({ connectionId: id, method: 'GET', path: '/v1/spaces' });
        expect((await instance.list()).find(c => c.id === id)?.status).toBe('connected');
    } finally {
        instance.dispose();
    }
});

test('does not trust an in-flight liveness check started before a request fails after the backend goes down', async () => {
    const store = new ConnectionStore(dir);
    await store.load();
    const secrets = new BackendSecrets(path.join(dir, 'secrets'), storage);
    let releaseStaleProbe!: () => void;
    let offline = false;
    let identityCalls = 0;

    const instance = new BackendService({
        store,
        secrets,
        daemon: async () => fakeDaemon().call,
        wait: async () => undefined,
        call: async (_target, request) => {
            if (request.path === '/v1/identity') {
                identityCalls++;
                if (identityCalls === 2) {
                    await new Promise<void>(resolve => {
                        releaseStaleProbe = resolve;
                    });
                }
                if (offline && identityCalls >= 3) {
                    return { ok: false, status: 0, error: 'unreachable', message: 'connect ECONNREFUSED' };
                }
                return {
                    ok: true,
                    status: 200,
                    body: {
                        backendId: 'b_live',
                        protocol: 1,
                        principal: { kind: 'client', userId: 'u1' },
                        user: { id: 'u1', name: 'Alice' },
                    },
                };
            }
            return offline
                ? { ok: false, status: 0, error: 'unreachable', message: 'connect ECONNREFUSED' }
                : { ok: true, status: 200, body: {} };
        },
    });
    try {
        const { id } = await instance.addRemote({ name: 'Live', url: 'https://live.example', token: CLIENT });
        expect((await instance.list()).find(c => c.id === id)?.status).toBe('connected');

        offline = true;
        // Request A fails while connected and starts probe #2 (`releaseStaleProbe`, which resolves with stale `ok`).
        const requestA = instance.request({ connectionId: id, method: 'GET', path: '/v1/spaces/a' });
        await vi.waitFor(() => expect(releaseStaleProbe).toBeTypeOf('function'));

        // Request B fails while probe #2 is still in flight; it must not trust probe #2 and must confirm via probe #3.
        const requestB = instance.request({ connectionId: id, method: 'GET', path: '/v1/spaces/b' });
        releaseStaleProbe();

        await Promise.all([requestA, requestB]);
        expect(identityCalls).toBe(3);
        expect((await instance.list()).find(c => c.id === id)?.status).toBe('unreachable');
    } finally {
        instance.dispose();
    }
});

test('wake() retries an unreachable backend immediately without waiting for the reconnect interval', async () => {
    const store = new ConnectionStore(dir);
    await store.load();
    const secrets = new BackendSecrets(path.join(dir, 'secrets'), storage);
    let offline = false;

    const instance = new BackendService({
        store,
        secrets,
        daemon: async () => fakeDaemon().call,
        wait: async () => undefined,
        reconnectIntervalMs: 60_000,
        call: async () =>
            offline
                ? { ok: false, status: 0, error: 'unreachable', message: 'connect ECONNREFUSED' }
                : {
                      ok: true,
                      status: 200,
                      body: {
                          backendId: 'b_wake',
                          protocol: 1,
                          principal: { kind: 'client', userId: 'u1' },
                          user: { id: 'u1', name: 'Alice' },
                      },
                  },
    });
    try {
        const { id } = await instance.addRemote({ name: 'Wake', url: 'https://wake.example', token: CLIENT });
        offline = true;
        await instance.request({ connectionId: id, method: 'GET', path: '/v1/spaces/a' });
        expect((await instance.list()).find(c => c.id === id)?.status).toBe('unreachable');

        offline = false;
        instance.wake();
        await vi.waitFor(async () => {
            expect((await instance.list()).find(c => c.id === id)?.status).toBe('connected');
        });
    } finally {
        instance.dispose();
    }
});
