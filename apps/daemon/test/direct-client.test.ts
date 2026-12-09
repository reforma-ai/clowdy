import { afterAll, expect, test } from 'bun:test';

import { DirectConnection } from '../../desktop/src/main/remote/directConnection';
import { getLoopback } from '../../desktop/src/main/remote/probe';
import { cleanTempDirs, restartHarness, startHarness } from './helpers';

import type { ConnectionDeps } from '../../desktop/src/main/remote/connection';

afterAll(cleanTempDirs);

// This acceptance crosses the real desktop proxy and daemon, unlike the health-only client fixture.
test('desktop Direct clients use issued keys through rotation, restart and shutdown', async () => {
    const reserved = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const port = reserved.port as number;
    await reserved.stop(true);
    let h = await startHarness();
    const connections: DirectConnection[] = [];
    const client = (key: string) => {
        const connection = new DirectConnection(
            {
                id: 'env_acceptance',
                name: 'Disposable daemon',
                host: '127.0.0.1',
                pinnedAddress: '127.0.0.1',
                port,
                transport: 'direct',
            },
            key,
            { get: getLoopback, now: () => Date.now() } as ConnectionDeps,
            { status: () => undefined, address: () => undefined }
        );
        connections.push(connection);
        return connection;
    };
    try {
        const enable = await h.fetch('/v1/local/direct/enable', {
            method: 'POST',
            body: JSON.stringify({ host: '127.0.0.1', port }),
        });
        expect(enable.status).toBe(200);
        const issued = (await enable.json()) as { key: string };
        expect(issued.key).toMatch(/^[a-f0-9]{64}$/);
        const first = client(issued.key);
        expect(await first.start()).toMatchObject({ state: 'connected' });
        const address = first.address!;
        expect(
            (
                await fetch(`${address.url}/v1/health`, {
                    headers: { authorization: `Bearer ${address.token}` },
                })
            ).status
        ).toBe(200);
        await first.stop();

        const rotate = await h.fetch('/v1/local/direct/rotate', { method: 'POST' });
        expect(rotate.status).toBe(200);
        const replacement = (await rotate.json()) as { key: string };
        expect(replacement.key).not.toBe(issued.key);
        const auth = (key: string) => ({ headers: { authorization: `Bearer ${key}` } });
        expect((await fetch(`http://127.0.0.1:${port}/v1/health`, auth(issued.key))).status).toBe(401);
        const stale = client(issued.key);
        expect(await stale.start()).toMatchObject({ state: 'failed', failure: 'auth' });
        const current = client(replacement.key);
        expect(await current.start()).toMatchObject({ state: 'connected' });
        await Promise.all([stale.stop(), current.stop()]);

        await h.stop();
        h = await restartHarness(h);
        expect(await (await h.fetch('/v1/local/direct')).json()).toEqual({ status: 'on', host: '127.0.0.1', port });
        const restored = client(replacement.key);
        expect(await restored.start()).toMatchObject({ state: 'connected' });
        await restored.stop();

        expect((await h.fetch('/v1/local/direct/revoke', { method: 'POST' })).status).toBe(204);
        expect(await getLoopback(port, '/v1/health', { timeoutMs: 1000 })).toEqual({ kind: 'refused' });
        await h.stop();
        h = await restartHarness(h);
        expect(await (await h.fetch('/v1/local/direct')).json()).toEqual({ status: 'off' });
        expect(await getLoopback(port, '/v1/health', { timeoutMs: 1000 })).toEqual({ kind: 'refused' });
    } finally {
        await Promise.all(connections.map(connection => connection.stop()));
        await h.stop();
    }
}, 20000);
