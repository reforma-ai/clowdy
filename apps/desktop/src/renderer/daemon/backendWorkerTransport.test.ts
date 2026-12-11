import { describe, expect, it } from 'vitest';

import { FixtureTransport } from './fixtureTransport';
import { HttpTransport } from './httpTransport';
import { TestHttpTransport } from './testing';

interface Call {
    url: string;
    method: string | undefined;
    body: string | undefined;
}

function recording(answer: () => Response) {
    const calls: Call[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), method: init?.method, body: init?.body as string | undefined });

        return answer();
    }) as typeof fetch;

    return { calls, transport: new TestHttpTransport({ url: 'http://127.0.0.1:4310', token: 't', fetch: fetchImpl }) };
}

const BASE = 'http://127.0.0.1:4310/v1/backend-worker';
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

describe('HttpTransport backend worker', () => {
    it('reads the state', async () => {
        const { calls, transport } = recording(() => json({ memberships: [], links: [] }));

        expect(await transport.getBackendWorker()).toEqual({ memberships: [], links: [] });
        expect(calls[0]).toMatchObject({ url: BASE, method: undefined });
    });

    it('pairs, leaves, links and unlinks on the daemon routes', async () => {
        const { calls, transport } = recording(() => json({ ok: true }));

        await transport.pairBackendWorker({ url: 'https://b.example', code: 'C', name: 'Mac' });
        await transport.leaveBackendWorker('b/1');
        await transport.linkProjectToBackend('p1', { backendId: 'b1', spaceId: 's1' });
        await transport.unlinkProjectFromBackend('p1');

        expect(calls).toEqual([
            {
                url: `${BASE}/pair`,
                method: 'POST',
                body: JSON.stringify({ url: 'https://b.example', code: 'C', name: 'Mac' }),
            },
            { url: `${BASE}/memberships/b%2F1`, method: 'DELETE', body: undefined },
            { url: `${BASE}/links/p1`, method: 'PUT', body: JSON.stringify({ backendId: 'b1', spaceId: 's1' }) },
            { url: `${BASE}/links/p1`, method: 'DELETE', body: undefined },
        ]);
    });

    it('carries the daemon reason of a refusal', async () => {
        const { transport } = recording(() => json({ error: { code: 'conflict', message: 'Already paired' } }, 409));

        await expect(transport.pairBackendWorker({ url: 'u', code: 'c' })).rejects.toThrow('Already paired');
    });
});

describe('FixtureTransport backend worker', () => {
    it('keeps memberships and links in memory, and leaving drops the links', async () => {
        const transport = new FixtureTransport();
        const paired = await transport.pairBackendWorker({ url: 'https://b.example', code: 'C' });

        await transport.linkProjectToBackend('p1', { backendId: paired.backendId, spaceId: 's1' });
        expect((await transport.getBackendWorker()).links).toHaveLength(1);

        await transport.leaveBackendWorker(paired.backendId);
        // The daemon's state carries the routed chats too (`apps/daemon/src/http/backendWorker.ts`); none remain after leaving.
        expect(await transport.getBackendWorker()).toEqual({ memberships: [], links: [], chats: [] });
    });
});
