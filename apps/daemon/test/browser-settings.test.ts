import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { join } from 'node:path';

import { createRoutes } from '../src/http/routes';
import { cleanTempDirs, startHarness } from './helpers';

afterAll(cleanTempDirs);

test('browser settings fence delayed writes, serialize overlapping changes and persist the selected mode', async () => {
    const h = await startHarness();
    try {
        const path = '/v1/browser-settings';
        expect((await fetch(`${h.url}${path}`)).status).toBe(401);
        expect(
            (
                await fetch(`${h.url}${path}`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: '{}',
                })
            ).status
        ).toBe(401);
        const get = async () => (await (await h.fetch(path)).json()) as { siteAccess: string; revision: string };
        const update = (siteAccess: string, revision: string) =>
            h.fetch(path, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ siteAccess, revision }),
            });
        const first = await get();
        expect(first.siteAccess).toBe('ask');
        expect((await update('invalid', first.revision)).status).toBe(400);
        const gate = Promise.withResolvers<void>();
        const delayed = gate.promise.then(() => update('allow', first.revision));
        const remount = await get();
        expect(remount.siteAccess).toBe('ask');
        gate.resolve();
        expect((await delayed).status).toBe(409);
        const changes = await Promise.all([update('allow', remount.revision), update('ask', remount.revision)]);
        expect(changes.map(response => response.status).sort()).toEqual([200, 409]);
        const winner = (await changes.find(response => response.status === 200)!.json()) as {
            siteAccess: string;
            revision: string;
        };
        expect((await update(winner.siteAccess, remount.revision)).status).toBe(409);
        const db = new Database(join(h.config.dataDir, 'clowdy.db'), { readonly: true });
        try {
            expect(db.query("SELECT value FROM app_settings WHERE key = 'browserSiteAccess'").get()).toEqual({
                value: winner.siteAccess,
            });
        } finally {
            db.close();
        }
        expect((await get()).siteAccess).toBe(winner.siteAccess);
    } finally {
        await h.stop();
    }
});

test('a write already waiting for its request body cannot commit after a settings read', async () => {
    const h = await startHarness();
    try {
        const first = (await (await h.fetch('/v1/browser-settings')).json()) as { revision: string };
        const body = JSON.stringify({ siteAccess: 'allow', revision: first.revision });
        const waiting = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
                controller.enqueue(new TextEncoder().encode(body.slice(0, 1)));
                waiting.resolve();
                await release.promise;
                controller.enqueue(new TextEncoder().encode(body.slice(1)));
                controller.close();
            },
        });
        const url = new URL('http://localhost/v1/browser-settings');
        const route = createRoutes({
            services: h.daemon.services,
            startedAt: 0,
            version: 'test',
            shutdown() {},
            keepOpen() {},
        }).find(value => value.method === 'POST' && value.pattern.test(url.pathname))!;
        const request = new Request(url, { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
        const pending = Promise.resolve(route.handle(request, url, []));
        await waiting.promise;
        const fresh = await h.fetch('/v1/browser-settings');
        expect(fresh.headers.get('cache-control')).toBe('no-store');
        expect((await fresh.json()).siteAccess).toBe('ask');
        release.resolve();
        await expect(pending).rejects.toThrow('Browser settings changed');
        expect((await (await h.fetch('/v1/browser-settings')).json()).siteAccess).toBe('ask');
    } finally {
        await h.stop();
    }
});

test('a read recovers a committed setting when the write response is lost', async () => {
    const h = await startHarness();
    try {
        const path = '/v1/browser-settings';
        const before = (await (await h.fetch(path)).json()) as { revision: string };
        const write = await h.fetch(path, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ siteAccess: 'allow', revision: before.revision }),
        });
        expect(write.status).toBe(200); // The caller never reads this response body.
        const recovered = (await (await h.fetch(path)).json()) as { siteAccess: string; revision: string };
        expect(recovered.siteAccess).toBe('allow');
        expect(recovered.revision).not.toBe(before.revision);
        const retry = await h.fetch(path, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ siteAccess: 'ask', revision: before.revision }),
        });
        expect(retry.status).toBe(409);
    } finally {
        await h.stop();
    }
});
