import { createServer, type Server } from 'node:http';
import { PROTOCOL_VERSION } from '@clowdy/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DirectConnection } from './directConnection';
import { getLoopback } from './probe';

import type { ConnectionDeps } from './connection';

const environment = {
    id: 'env_12345678',
    name: 'Server',
    host: '127.0.0.1',
    pinnedAddress: '127.0.0.1',
    port: 9000,
    transport: 'direct' as const,
};
const token = 'a'.repeat(64);
const listener = () => ({ status: vi.fn(), address: vi.fn() });
const deps = (get: ConnectionDeps['get']) => ({ get, now: () => Date.now() }) as ConnectionDeps;

afterEach(() => vi.useRealTimers());

describe('direct connection', () => {
    it('authenticates health and exposes the loopback endpoint only after success', async () => {
        const get = vi.fn<ConnectionDeps['get']>(async () => ({
            kind: 'answer' as const,
            status: 200,
            body: JSON.stringify({ ok: true, protocol: PROTOCOL_VERSION, version: '1', pid: 1, startedAt: 1 }),
        }));
        const events = listener();
        const close = vi.fn(async () => undefined);
        const connection = new DirectConnection(environment, token, deps(get), events, async () => ({
            port: 12345,
            close,
            disable: () => undefined,
        }));
        const status = await connection.start();
        expect(get.mock.calls[0]?.[2]?.headers).toEqual({ Authorization: `Bearer ${token}` });
        expect(status.state).toBe('connected');
        expect(connection.address).toEqual({ url: 'http://127.0.0.1:12345', token });
        await connection.stop();
        expect(close).toHaveBeenCalledOnce();
    });
    it('does not publish an address when authentication fails', async () => {
        const connection = new DirectConnection(
            environment,
            token,
            deps(async () => ({ kind: 'answer', status: 401, body: '' })),
            listener(),
            async () => ({ port: 12345, disable: () => undefined, close: async () => undefined })
        );
        expect(await connection.start()).toMatchObject({ state: 'failed', failure: 'auth' });
        expect(connection.address).toBeUndefined();
        await connection.stop();
    });
    it('does not publish an address for an incompatible protocol', async () => {
        const disable = vi.fn();
        const connection = new DirectConnection(
            environment,
            token,
            deps(async () => ({
                kind: 'answer',
                status: 200,
                body: JSON.stringify({ ok: true, protocol: PROTOCOL_VERSION + 1, version: '1', pid: 1, startedAt: 1 }),
            })),
            listener(),
            async () => ({ port: 12345, disable, close: async () => undefined })
        );
        expect(await connection.start()).toMatchObject({ state: 'failed', failure: 'protocol-mismatch' });
        expect(connection.address).toBeUndefined();
        expect(disable).toHaveBeenCalledOnce();
        await connection.stop();
    });
    it('closes a listener that opens after cancellation', async () => {
        let complete!: (value: { port: number; close: () => Promise<void>; disable: () => void }) => void;
        const opening = new Promise<{ port: number; close: () => Promise<void>; disable: () => void }>(resolve => {
            complete = resolve;
        });
        const close = vi.fn(async () => undefined);
        const connection = new DirectConnection(
            environment,
            token,
            deps(async () => ({ kind: 'refused' })),
            listener(),
            () => opening
        );
        const started = connection.start();
        connection.dispose();
        await started;
        expect(close).not.toHaveBeenCalled();
        complete({ port: 12345, close, disable: () => undefined });
        await Promise.resolve();
        expect(close).toHaveBeenCalledOnce();
        expect(connection.address).toBeUndefined();
    });
    it('stops forwarding after the server rejects a previously valid token', async () => {
        vi.useFakeTimers();
        const disable = vi.fn();
        const get = vi
            .fn<ConnectionDeps['get']>()
            .mockResolvedValueOnce({
                kind: 'answer',
                status: 200,
                body: JSON.stringify({ ok: true, protocol: PROTOCOL_VERSION, version: '1', pid: 1, startedAt: 1 }),
            })
            .mockResolvedValueOnce({ kind: 'answer', status: 401, body: '' });
        const connection = new DirectConnection(environment, token, deps(get), listener(), async () => ({
            port: 12345,
            disable,
            close: async () => undefined,
        }));
        await connection.start();
        await vi.advanceTimersByTimeAsync(5000);
        expect(connection.status).toMatchObject({ state: 'failed', failure: 'auth' });
        expect(connection.address).toBeUndefined();
        expect(disable).toHaveBeenCalledOnce();
        await connection.stop();
    });
});

/** A disposable, health-only server. No execution endpoints or installed daemon are involved. */
async function healthServer(startedAt: number, port = 0) {
    const server = createServer((request, response) => {
        if (request.url !== '/v1/health') {
            response.writeHead(404).end();
            return;
        }
        if (request.headers.authorization !== `Bearer ${token}`) {
            response.writeHead(401).end();
            return;
        }
        response.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
                ok: true,
                protocol: PROTOCOL_VERSION,
                version: 'test',
                pid: 1,
                startedAt,
            })
        );
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture address');
    return { server, port: address.port };
}

function closeServer(server: Server) {
    return new Promise<void>(resolve => server.close(() => resolve()));
}

describe('direct connection over disposable loopback sockets', () => {
    it('authenticates independent clients and disconnects without leaving a listener', async () => {
        const { server, port } = await healthServer(1);
        const target = { ...environment, port };
        const accepted = new DirectConnection(target, token, deps(getLoopback), listener());
        const refused = new DirectConnection(target, 'b'.repeat(64), deps(getLoopback), listener());
        try {
            expect(await accepted.start()).toMatchObject({ state: 'connected' });
            expect(await refused.start()).toMatchObject({ state: 'failed', failure: 'auth' });
            expect(refused.address).toBeUndefined();
            const localPort = Number(new URL(accepted.address!.url).port);
            await accepted.stop();
            expect(accepted.address).toBeUndefined();
            expect(await getLoopback(localPort, '/v1/health', { timeoutMs: 1000 })).toEqual({ kind: 'refused' });
        } finally {
            await Promise.all([accepted.stop(), refused.stop()]);
            await closeServer(server);
        }
    });

    it('recovers on the same local address after a health server restarts', async () => {
        const first = await healthServer(1);
        let server: Server | undefined = first.server;
        const connection = new DirectConnection(
            { ...environment, port: first.port },
            token,
            deps(getLoopback),
            listener()
        );
        try {
            expect(await connection.start()).toMatchObject({ state: 'connected' });
            const address = connection.address;
            await closeServer(server);
            server = undefined;
            await vi.waitFor(() => expect(connection.status.state).toBe('reconnecting'), {
                timeout: 7500,
                interval: 100,
            });
            server = (await healthServer(2, first.port)).server;
            await vi.waitFor(() => expect(connection.status.state).toBe('connected'), { timeout: 7500, interval: 100 });
            expect(connection.address).toEqual(address);
            expect(connection.daemonRestarted).toBe(true);
        } finally {
            await connection.stop();
            if (server) await closeServer(server);
        }
    }, 20000);
});
