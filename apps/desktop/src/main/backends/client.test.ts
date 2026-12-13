import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getLocale, setLocale } from '@clowdy/i18n';
import { afterEach, describe, expect, test } from 'vitest';

import { BACKEND_BUSY, BackendPool, callBackend } from './client';

import type { Socket } from 'node:net';

const TOKEN = `client_${'abcdefghij'.repeat(3)}`;

interface Fake {
    url: string;
    /** TCP connections the server accepted, and how many of them are open now. */
    connections: number;
    open: Set<Socket>;
    seen: { method?: string; url?: string; auth?: string }[];
    /** Answers held by `/v1/hold`; `release()` answers them all. */
    held: ServerResponse[];
    release(): void;
    /** Paths whose next request has its socket cut without an answer. */
    drop: Set<string>;
    server: Server;
}

const servers: Server[] = [];
const pools: BackendPool[] = [];

afterEach(async () => {
    for (const pool of pools.splice(0)) pool.dispose();
    await Promise.all(
        servers.splice(0).map(
            server =>
                new Promise<void>(resolve => {
                    server.closeAllConnections();
                    server.close(() => resolve());
                })
        )
    );
});

function handler(fake: Fake) {
    return (request: IncomingMessage, response: ServerResponse) => {
        request.resume();
        request.on('end', () => {
            fake.seen.push({ method: request.method, url: request.url, auth: request.headers.authorization });

            if (request.url && fake.drop.delete(request.url)) {
                request.socket.destroy();

                return;
            }

            if (request.url === '/v1/hold') {
                fake.held.push(response);

                return;
            }

            if (request.url === '/v1/redirect') {
                response.writeHead(302, { location: 'http://127.0.0.1:1/' });
                response.end();

                return;
            }

            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ path: request.url }));
        });
    };
}

async function listen(server: Server, fake: Fake, scheme: 'http' | 'https'): Promise<Fake> {
    server.on('connection', socket => {
        fake.connections++;
        fake.open.add(socket);
        socket.on('close', () => fake.open.delete(socket));
    });
    server.on('secureConnection', () => undefined);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    fake.url = `${scheme}://127.0.0.1:${(server.address() as { port: number }).port}`;
    servers.push(server);

    return fake;
}

function blank(): Fake {
    const fake = { connections: 0, open: new Set(), seen: [], held: [], drop: new Set() } as unknown as Fake;

    fake.release = () => {
        for (const response of fake.held.splice(0)) {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end('{"held":true}');
        }
    };

    return fake;
}

async function backend(): Promise<Fake> {
    const fake = blank();

    fake.server = createServer(handler(fake));

    return listen(fake.server, fake, 'http');
}

test.each([
    [
        'es',
        '/auth/recover?source=desktop',
        { email: 'account@example.test' },
        { email: 'account@example.test', locale: 'es' },
    ],
    ['ru', '/auth/desktop/start', { label: 'Clowdy' }, { label: 'Clowdy' }],
] as const)(
    'sends %s as the active language for %s and preserves its request shape',
    async (locale, path, input, body) => {
        const fake = blank();
        fake.server = createServer(async (request, response) => {
            const pieces: Buffer[] = [];
            for await (const piece of request) pieces.push(piece);
            response.end(
                JSON.stringify({
                    body: JSON.parse(Buffer.concat(pieces).toString()),
                    acceptLanguage: request.headers['accept-language'],
                })
            );
        });
        await listen(fake.server, fake, 'http');
        const initialLocale = getLocale();
        setLocale(locale);
        try {
            const result = await callBackend({ url: fake.url }, { method: 'POST', path, body: input });
            expect(result).toMatchObject({ ok: true, body: { body, acceptLanguage: locale } });
        } finally {
            setLocale(initialLocale);
        }
    }
);

test('sends raw attachment bytes with the connection bearer and exact length', async () => {
    const bytes = new Uint8Array(128 * 1024);
    bytes.set([0, 255, 42]);
    const path = '/v1/spaces/s1/chats/c1/uploads?name=shot.png';
    const fake = blank();
    let received: { body: Buffer; type?: string; length?: string; authorization?: string; path?: string } | undefined;
    fake.server = createServer(async (request, response) => {
        const parts: Buffer[] = [];
        for await (const part of request) parts.push(part);
        received = {
            body: Buffer.concat(parts),
            type: request.headers['content-type'],
            length: request.headers['content-length'],
            authorization: request.headers.authorization,
            path: request.url,
        };
        response.end('{"id":"upload"}');
    });
    await listen(fake.server, fake, 'http');
    const response = await callBackend(
        { url: fake.url, token: TOKEN },
        { method: 'POST', path, binary: { bytes: bytes.buffer, mediaType: 'image/png' } }
    );
    expect(response).toMatchObject({ ok: true, body: { id: 'upload' } });
    expect(received).toEqual({
        body: Buffer.from(bytes),
        type: 'image/png',
        length: String(bytes.length),
        authorization: `Bearer ${TOKEN}`,
        path,
    });
});

function pool(options?: ConstructorParameters<typeof BackendPool>[0]): BackendPool {
    const value = new BackendPool(options);

    pools.push(value);

    return value;
}

/** Waits until `check` holds, for at most two seconds. */
async function until(check: () => boolean): Promise<void> {
    const end = Date.now() + 2000;

    while (!check()) {
        if (Date.now() > end) throw new Error('Timed out waiting');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

describe('BackendPool', () => {
    test('a body that cannot be serialized does not consume lane capacity', async () => {
        const fake = await backend();
        const pooled = pool({ lanes: { control: { sockets: 1, queue: 1 } } });
        const target = { url: fake.url, scope: 'c1' };

        await expect(pooled.call(target, { method: 'POST', path: '/v1/tasks', body: 1n })).rejects.toThrow();
        expect(await pooled.call(target, { method: 'POST', path: '/v1/tasks', body: {} })).toMatchObject({ ok: true });
    });

    test('reuses one connection for sequential calls of a scope, where callBackend opens one per call', async () => {
        const fake = await backend();
        const pooled = pool();
        const target = { url: fake.url, token: TOKEN, scope: 'c1' };

        for (const method of ['GET', 'POST', 'GET'] as const) {
            expect(
                await pooled.call(target, { method, path: '/v1/tasks', body: method === 'POST' ? {} : undefined })
            ).toMatchObject({ ok: true, status: 200 });
        }

        // GET and POST are different lanes: one socket each, each reused.
        expect(fake.connections).toBe(2);
        expect(fake.seen.every(seen => seen.auth === `Bearer ${TOKEN}`)).toBe(true);

        for (let index = 0; index < 3; index++) {
            await callBackend({ url: fake.url, token: TOKEN }, { method: 'GET', path: '/v1/tasks' });
        }

        expect(fake.connections).toBe(5);
    });

    test('held reads fill only their lane: mutations and checks still answer, the overflow is refused at once', async () => {
        const fake = await backend();
        const pooled = pool({ lanes: { read: { sockets: 2, queue: 2 } } });
        const target = { url: fake.url, token: TOKEN, scope: 'c1' };
        const reads = Array.from({ length: 4 }, () => pooled.call(target, { method: 'GET', path: '/v1/hold' }));

        await until(() => fake.held.length === 2);
        expect(pooled.stats('c1')?.read).toEqual({ active: 2, waiting: 2 });

        const started = Date.now();

        expect(await pooled.call(target, { method: 'POST', path: '/v1/tasks', body: { title: 'x' } })).toMatchObject({
            ok: true,
        });
        expect(await pooled.call(target, { method: 'GET', path: '/v1/identity', lane: 'background' })).toMatchObject({
            ok: true,
        });
        expect(await pooled.call(target, { method: 'GET', path: '/v1/hold' })).toEqual({
            ok: false,
            status: 0,
            error: BACKEND_BUSY,
            message: 'Too many requests are waiting for the backend',
        });
        expect(Date.now() - started).toBeLessThan(1000);
        // The queued reads have not reached the backend.
        expect(fake.seen.filter(seen => seen.url === '/v1/hold')).toHaveLength(2);

        fake.release();
        await until(() => fake.held.length === 2);
        fake.release();

        for (const read of await Promise.all(reads)) expect(read).toMatchObject({ ok: true, body: { held: true } });
        expect(fake.connections).toBe(4);
        expect(pooled.stats('c1')?.read).toEqual({ active: 0, waiting: 0 });
    });

    test('background gives way to foreground: one call at a time while a read is in flight, both once it ends', async () => {
        const fake = await backend();
        const pooled = pool();
        const target = { url: fake.url, token: TOKEN, scope: 'c1' };
        const read = pooled.call(target, { method: 'GET', path: '/v1/hold' });

        await until(() => fake.held.length === 1);

        const checks = [1, 2].map(() => pooled.call(target, { method: 'GET', path: '/v1/hold', lane: 'background' }));

        await until(() => fake.held.length === 2);
        expect(pooled.stats('c1')?.background).toEqual({ active: 1, waiting: 1 });
        expect(fake.seen.filter(seen => seen.url === '/v1/hold')).toHaveLength(2);

        // The read answers (with the first check): the waiting check goes out, alone on the background lane again.
        fake.release();
        expect(await read).toMatchObject({ ok: true });
        await until(() => fake.held.length === 1);
        expect(pooled.stats('c1')?.background).toEqual({ active: 1, waiting: 0 });

        // With nothing of the foreground in flight, background runs its full two calls at once.
        const more = [1, 2].map(() => pooled.call(target, { method: 'GET', path: '/v1/hold', lane: 'background' }));

        await until(() => fake.held.length === 2);
        expect(pooled.stats('c1')?.background).toEqual({ active: 2, waiting: 1 });
        fake.release();
        await until(() => fake.held.length === 1);
        fake.release();

        for (const check of await Promise.all([...checks, ...more])) expect(check).toMatchObject({ ok: true });
        expect(pooled.stats('c1')?.background).toEqual({ active: 0, waiting: 0 });
    });

    test('the deadline counts the wait for a socket, and a call that waited out its deadline is never sent', async () => {
        const fake = await backend();
        const pooled = pool({ lanes: { read: { sockets: 1, queue: 4 } } });
        const target = { url: fake.url, token: TOKEN, scope: 'c1' };
        const holding = pooled.call(target, { method: 'GET', path: '/v1/hold' });

        await until(() => fake.held.length === 1);

        const started = Date.now();
        const late = await pooled.call(target, { method: 'GET', path: '/v1/tasks', timeoutMs: 100 });

        expect(late).toMatchObject({ ok: false, status: 0, error: 'unreachable' });
        expect(Date.now() - started).toBeLessThan(1000);

        fake.release();
        await holding;
        await until(() => pooled.stats('c1')?.read.active === 0);
        expect(fake.seen.map(seen => seen.url)).toEqual(['/v1/hold']);
    });

    test('a call cancelled while it waits is dropped without leaking its place', async () => {
        const fake = await backend();
        const pooled = pool({ lanes: { control: { sockets: 1, queue: 4 } } });
        const target = { url: fake.url, token: TOKEN, scope: 'c1' };
        const abort = new AbortController();
        const holding = pooled.call(target, { method: 'POST', path: '/v1/hold', lane: 'control' });

        await until(() => fake.held.length === 1);

        const cancelled = pooled.call({ ...target, signal: abort.signal }, { method: 'POST', path: '/v1/tasks' });

        await until(() => pooled.stats('c1')?.control.waiting === 1);
        abort.abort();
        expect(await cancelled).toEqual({
            ok: false,
            status: 0,
            error: 'unreachable',
            message: 'The operation was aborted',
        });
        expect(pooled.stats('c1')?.control).toEqual({ active: 1, waiting: 0 });

        fake.release();
        await holding;
        expect(await pooled.call(target, { method: 'POST', path: '/v1/after' })).toMatchObject({ ok: true });
        expect(fake.seen.map(seen => seen.url)).toEqual(['/v1/hold', '/v1/after']);
    });

    test('a read that meets a dropped kept-alive socket is sent once more; a mutation is never sent again', async () => {
        const fake = await backend();
        const pooled = pool();
        const target = { url: fake.url, token: TOKEN, scope: 'c1' };

        await pooled.call(target, { method: 'GET', path: '/v1/warm' });
        fake.drop.add('/v1/read');
        expect(await pooled.call(target, { method: 'GET', path: '/v1/read' })).toMatchObject({ ok: true });
        expect(fake.seen.filter(seen => seen.url === '/v1/read')).toHaveLength(2);

        await pooled.call(target, { method: 'POST', path: '/v1/warm' });
        fake.drop.add('/v1/write');
        expect(await pooled.call(target, { method: 'POST', path: '/v1/write', body: {} })).toMatchObject({
            ok: false,
            status: 0,
            error: 'unreachable',
        });
        expect(fake.seen.filter(seen => seen.url === '/v1/write')).toHaveLength(1);
    });

    test('never follows a redirect on a kept-alive socket', async () => {
        const fake = await backend();
        const pooled = pool();

        expect(
            await pooled.call({ url: fake.url, token: TOKEN, scope: 'c1' }, { method: 'GET', path: '/v1/redirect' })
        ).toMatchObject({ ok: false, status: 302, error: 'redirect' });
        expect(fake.seen).toHaveLength(1);
    });

    test('scopes never share a socket, and a changed credential or address closes the old ones', async () => {
        const fake = await backend();
        const pooled = pool();
        const call = { method: 'GET', path: '/v1/tasks' } as const;

        await pooled.call({ url: fake.url, token: TOKEN, scope: 'a' }, call);
        await pooled.call({ url: fake.url, token: TOKEN, scope: 'b' }, call);
        expect(fake.connections).toBe(2);

        await pooled.call({ url: fake.url, token: `${TOKEN}x`, scope: 'a' }, call);
        expect(fake.connections).toBe(3);
        expect(fake.seen.at(-1)?.auth).toBe(`Bearer ${TOKEN}x`);
        // The socket of the replaced credential is closed: one of scope b and one of the new credential stay.
        await until(() => fake.open.size === 2);
    });

    test('closing a scope lets the call in flight finish, refuses the waiting ones and closes the sockets', async () => {
        const fake = await backend();
        const pooled = pool({ lanes: { control: { sockets: 1, queue: 4 } } });
        const target = { url: fake.url, token: TOKEN, scope: 'c1' };
        const revocation = pooled.call(target, { method: 'POST', path: '/v1/hold' });

        await until(() => fake.held.length === 1);

        const waiting = pooled.call(target, { method: 'POST', path: '/v1/tasks' });

        await until(() => pooled.stats('c1')?.control.waiting === 1);
        pooled.close('c1');
        expect(await waiting).toMatchObject({ ok: false, status: 0, message: 'The backend connection changed' });

        fake.release();
        expect(await revocation).toMatchObject({ ok: true });
        await until(() => fake.open.size === 0);
        expect(pooled.stats('c1')).toBeUndefined();
        expect(fake.seen.map(seen => seen.url)).toEqual(['/v1/hold']);
    });

    test('the idle timeout closes free sockets only, never a call still waiting for its answer', async () => {
        const fake = await backend();
        const pooled = pool({ idleMs: 30 });
        const target = { url: fake.url, token: TOKEN, scope: 'c1' };
        const slow = pooled.call(target, { method: 'GET', path: '/v1/hold' });

        await until(() => fake.held.length === 1);
        await new Promise(resolve => setTimeout(resolve, 150));
        fake.release();
        expect(await slow).toMatchObject({ ok: true, body: { held: true } });
        await until(() => fake.open.size === 0);
    });

    test('a disposed pool refuses calls with a scope', async () => {
        const fake = await backend();
        const pooled = pool();

        pooled.dispose();
        expect(
            await pooled.call({ url: fake.url, token: TOKEN, scope: 'c1' }, { method: 'GET', path: '/v1/tasks' })
        ).toMatchObject({ ok: false, status: 0, message: 'Backend connections are shutting down' });
        expect(fake.seen).toHaveLength(0);
    });

    let openssl = true;

    try {
        execFileSync('openssl', ['version'], { stdio: 'ignore' });
    } catch {
        openssl = false;
    }

    test.skipIf(!openssl)('keeps the pinned certificate authority on reused TLS sockets', async () => {
        const directory = await mkdtemp(path.join(tmpdir(), 'clowdy-backend-pool-'));

        try {
            const keyPath = path.join(directory, 'key.pem');
            const certPath = path.join(directory, 'cert.pem');

            execFileSync(
                'openssl',
                [
                    'req',
                    '-x509',
                    '-newkey',
                    'ec',
                    '-pkeyopt',
                    'ec_paramgen_curve:prime256v1',
                    '-nodes',
                    '-keyout',
                    keyPath,
                    '-out',
                    certPath,
                    '-days',
                    '1',
                    '-subj',
                    '/CN=127.0.0.1',
                    '-addext',
                    'subjectAltName=IP:127.0.0.1',
                ],
                { stdio: 'ignore' }
            );

            const cert = await readFile(certPath, 'utf8');
            const fake = blank();

            fake.server = createTlsServer({ cert, key: await readFile(keyPath, 'utf8') }, handler(fake));
            await listen(fake.server, fake, 'https');

            const pooled = pool();
            const call = { method: 'GET', path: '/v1/tasks' } as const;

            expect(await pooled.call({ url: fake.url, token: TOKEN, scope: 'c1' }, call)).toMatchObject({
                ok: false,
                status: 0,
            });
            expect(await pooled.call({ url: fake.url, token: TOKEN, ca: cert, scope: 'c1' }, call)).toMatchObject({
                ok: true,
            });
            expect(await pooled.call({ url: fake.url, token: TOKEN, ca: cert, scope: 'c1' }, call)).toMatchObject({
                ok: true,
            });
            // One refused handshake without the authority, then one socket kept for both trusted calls.
            expect(fake.connections).toBe(2);
            expect(fake.seen).toHaveLength(2);
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });
});
