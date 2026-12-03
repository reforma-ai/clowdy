import { PROTOCOL_VERSION } from '@clowdy/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DirectConnection } from './directConnection';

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
