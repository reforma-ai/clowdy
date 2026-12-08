import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { callBackend } from './client';
import { BackendSecrets } from './secrets';
import { BackendInputError, BackendService, checkBackendPath, checkBackendUrl } from './service';
import { ConnectionStore } from './store';

import type { BackendConnection } from '../../shared/backends';
import type { SecureStorage } from '../remote/directSecrets';
import type { LocalBackendResult } from './localBackend';

const CLIENT = `client_${'abcdefghij'.repeat(3)}`;
const ADMIN = `admin_${'abcdefghij'.repeat(3)}`;
const LOCAL = `local_${'abcdefghij'.repeat(3)}`;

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
    await new Promise<void>(resolve => fake.server.listen(0, '127.0.0.1', resolve));
    fake.url = `http://127.0.0.1:${(fake.server.address() as { port: number }).port}`;
    fake.stop = () => new Promise(resolve => fake.server.close(() => resolve()));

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

async function service(local?: Fake, result?: LocalBackendResult) {
    const store = new ConnectionStore(dir);

    await store.load();

    const instance = new BackendService({
        store,
        secrets: new BackendSecrets(path.join(dir, 'secrets'), storage),
        startLocal: async () =>
            result ??
            (local
                ? {
                      kind: 'running',
                      launched: false,
                      endpoint: {
                          backendId: 'local-backend',
                          port: Number(new URL(local.url).port),
                          url: local.url,
                          pid: 1,
                      },
                      credentials: { token: CLIENT, userId: 'u1', userName: 'Alice' },
                  }
                : { kind: 'unavailable', detail: 'This version has no local backend yet' }),
    });

    return { instance, store };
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
});

describe('BackendService', () => {
    test('lists the local connection first, with the member the credential names', async () => {
        const local = await backend('local-backend');
        const { instance } = await service(local);

        expect((await instance.list())[0]).toMatchObject({ id: 'local', status: 'starting' });

        await instance.start();

        expect(await instance.list()).toEqual([
            {
                id: 'local',
                kind: 'local',
                name: 'This computer',
                url: local.url,
                backendId: 'local-backend',
                user: { id: 'u1', name: 'Alice' },
                ca: null,
                status: 'connected',
            },
        ]);
    });

    test('a build without a local backend reports it unavailable and forwards nothing', async () => {
        const { instance } = await service();

        await instance.start();

        const [local] = await instance.list();

        expect(local).toMatchObject({ status: 'unavailable', detail: 'This version has no local backend yet' });
        expect(await instance.request({ connectionId: 'local', method: 'GET', path: '/v1/identity' })).toMatchObject({
            ok: false,
            error: 'unavailable',
        });
        await expect(instance.remove('local')).rejects.toThrow('cannot be removed');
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
        await expect(instance.addRemote({ name: '', url: remote.url, token: CLIENT })).rejects.toThrow('1 to 80');
        await expect(instance.addRemote({ name: 'x'.repeat(81), url: remote.url, token: CLIENT })).rejects.toThrow(
            '1 to 80'
        );
        await expect(instance.addRemote({ name: 'x', url: remote.url, token: CLIENT, ca: 'junk' })).rejects.toThrow(
            'PEM'
        );
        expect(await instance.list()).toHaveLength(1);

        await instance.addRemote({ name: 'x', url: remote.url, token: CLIENT });
        await expect(instance.addRemote({ name: 'y', url: remote.url, token: CLIENT })).rejects.toThrow(
            'already connected'
        );
    });

    test('refuses to add the backend of this computer as a remote', async () => {
        const local = await backend('local-backend');
        const { instance } = await service(local);

        await instance.start();
        await expect(instance.addRemote({ name: 'x', url: local.url, token: CLIENT })).rejects.toThrow('own backend');
    });

    test('forwards a request with the bearer, and the status follows the answers', async () => {
        const remote = await backend();
        const { instance } = await service();
        const { id } = await instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });
        const changes: BackendConnection['status'][] = [];

        instance.onChange(connections => changes.push(connections[1]!.status));

        const ok = await instance.request({ connectionId: id, method: 'GET', path: '/v1/spaces?x=1' });

        expect(ok).toEqual({ ok: true, status: 200, body: { echo: '/v1/spaces?x=1' } });
        expect(remote.seen.at(-1)).toMatchObject({ auth: `Bearer ${CLIENT}`, protocol: '1' });

        remote.answer = { status: 401, body: { error: 'unauthorized' } };
        expect(await instance.request({ connectionId: id, method: 'GET', path: '/v1/spaces' })).toMatchObject({
            status: 401,
        });
        expect((await instance.list())[1]).toMatchObject({ status: 'unauthorized' });

        remote.answer = undefined;
        await instance.request({ connectionId: id, method: 'GET', path: '/v1/spaces' });
        expect((await instance.list())[1]).toMatchObject({ status: 'connected' });

        await remote.stop();
        fakes.pop();
        expect(await instance.request({ connectionId: id, method: 'GET', path: '/v1/spaces' })).toMatchObject({
            ok: false,
            status: 0,
            error: 'unreachable',
        });
        expect((await instance.list())[1]).toMatchObject({ status: 'unreachable' });
        expect(changes).toEqual(['unauthorized', 'connected', 'unreachable']);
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
        expect(await instance.list()).toHaveLength(1);
    });

    test('a saved connection is checked at start and an unreachable one says so', async () => {
        const remote = await backend();
        const first = await service();
        const { id } = await first.instance.addRemote({ name: 'Team', url: remote.url, token: CLIENT });
        const second = await service();

        expect((await second.instance.list())[1]).toMatchObject({ id, status: 'starting' });

        await remote.stop();
        fakes.pop();
        await second.instance.start();

        expect((await second.instance.list())[1]).toMatchObject({ id, status: 'unreachable' });
    });
});
