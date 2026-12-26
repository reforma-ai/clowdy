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

    it('pairs, leaves, and links on the daemon routes', async () => {
        const { calls, transport } = recording(() => json({ ok: true }));

        await transport.pairBackendWorker({ url: 'https://b.example', code: 'C', name: 'Mac' });
        await transport.leaveBackendWorker('b/1');
        await transport.linkProjectToBackend('p1', { backendId: 'b1', spaceId: 's1' });

        expect(calls).toEqual([
            {
                url: `${BASE}/pair`,
                method: 'POST',
                body: JSON.stringify({ url: 'https://b.example', code: 'C', name: 'Mac' }),
            },
            { url: `${BASE}/memberships/b%2F1`, method: 'DELETE', body: undefined },
            { url: `${BASE}/links/p1`, method: 'PUT', body: JSON.stringify({ backendId: 'b1', spaceId: 's1' }) },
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

        const input = { backendId: paired.backendId, spaceId: 's1', folders: [{ id: 'cloud-folder', git: null }] };
        const attached = await transport.attachSpaceFolders({
            ...input,
            spaceName: 'Cloud',
            folders: [{ id: 'cloud-folder', name: 'Plain', git: null, path: '/fixture/plain' }],
        });
        expect(
            await transport.attachSpaceFolders({
                ...input,
                spaceName: 'Cloud',
                folders: [{ id: 'cloud-folder', name: 'Plain', git: null, path: '/fixture/plain' }],
            })
        ).toEqual(attached);
        expect(await transport.discoverSpaceFolders(input)).toEqual({
            folders: [{ folderId: 'cloud-folder', linkedPath: '/fixture/plain', candidates: [] }],
        });
        expect((await transport.getBackendWorker()).links).toHaveLength(1);
        expect(
            await transport.placeSpaceFolders({
                ...input,
                spaceName: 'Cloud',
                folders: [
                    { id: 'cloud-folder', name: 'Plain', git: null },
                    { id: 'cloud-app', name: 'App', git: { url: 'https://example.com/app.git' } },
                ],
            })
        ).toEqual({
            projectId: attached.projectId,
            folders: [
                { folderId: 'cloud-folder', path: '/fixture/plain' },
                { folderId: 'cloud-app', path: '/Users/dev/Clowdy/Projects/App', origin: 'placed' },
            ],
        });

        await transport.leaveBackendWorker(paired.backendId);
        expect(await transport.getBackendWorker()).toEqual({ memberships: [], links: [] });
        await transport.pairBackendWorker({ url: 'https://b.example', code: 'C' });
        expect(await transport.discoverSpaceFolders(input)).toEqual({
            folders: [{ folderId: 'cloud-folder', candidates: [] }],
        });
    });
});

const request = { backendId: 'backend', spaceId: 'space', folders: [{ id: 'cloud-folder', git: null }] };
const attach = {
    ...request,
    spaceName: 'Cloud',
    folders: [{ id: 'cloud-folder', name: 'Plain', git: null, path: '/fixture/plain' }],
};

it.each([{}, { isLocal: false, enrolled: true }, { backendTunnel: true }])(
    'discovers and attaches on the authenticated daemon %j without a catalog write',
    async options => {
        const calls: { url: string; method: string; authorization: string | null; body: unknown }[] = [];
        const transport = new TestHttpTransport({
            url: 'http://127.0.0.1:4310',
            token: 'fixture',
            ...options,
            fetch: (async (input, init = {}) => {
                calls.push({
                    url: String(input),
                    method: init.method ?? 'GET',
                    authorization: new Headers(init.headers).get('authorization'),
                    body: JSON.parse(init.body as string),
                });
                return Response.json(
                    String(input).endsWith('/discover')
                        ? { folders: [{ folderId: 'cloud-folder', candidates: [] }] }
                        : { projectId: 'local-project' }
                );
            }) as typeof fetch,
        });
        expect(await transport.discoverSpaceFolders(request)).toEqual({
            folders: [{ folderId: 'cloud-folder', candidates: [] }],
        });
        expect(await transport.attachSpaceFolders(attach)).toEqual({ projectId: 'local-project' });
        await transport.placeSpaceFolders({ ...request, spaceName: 'Cloud', folders: [] });
        expect(calls).toEqual([
            {
                url: 'http://127.0.0.1:4310/v1/backend-worker/space-folders/discover',
                method: 'POST',
                authorization: 'Bearer fixture',
                body: request,
            },
            {
                url: 'http://127.0.0.1:4310/v1/backend-worker/space-folders/attach',
                method: 'POST',
                authorization: 'Bearer fixture',
                body: attach,
            },
            {
                url: 'http://127.0.0.1:4310/v1/backend-worker/space-folders/place',
                method: 'POST',
                authorization: 'Bearer fixture',
                body: { ...request, spaceName: 'Cloud', folders: [] },
            },
        ]);
    }
);

it('cancels a local discovery request through its signal', async () => {
    const controller = new AbortController();
    const transport = new TestHttpTransport({
        url: 'http://127.0.0.1:4310',
        token: 'fixture',
        fetch: (async (_input, init = {}) =>
            new Promise((_resolve, reject) => {
                init.signal?.addEventListener('abort', () => reject(new DOMException('Canceled', 'AbortError')));
                controller.abort();
            })) as typeof fetch,
    });
    await expect(transport.discoverSpaceFolders(request, controller.signal)).rejects.toMatchObject({
        name: 'AbortError',
    });
});

it('refuses remote folder discovery and attachment before sending physical paths', async () => {
    const calls: string[] = [];
    const transport = new HttpTransport({
        url: 'https://example.test',
        token: 'fixture',
        isLocal: false,
        fetch: (async input => {
            calls.push(String(input));
            return Response.json({});
        }) as typeof fetch,
    });
    await expect(transport.discoverSpaceFolders(request)).rejects.toMatchObject({ status: 403 });
    await expect(transport.attachSpaceFolders(attach)).rejects.toMatchObject({ status: 403 });
    await expect(transport.placeSpaceFolders({ ...request, spaceName: 'Cloud', folders: [] })).rejects.toMatchObject({
        status: 403,
    });
    expect(calls).toEqual([]);
});
