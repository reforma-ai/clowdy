import { EventEmitter } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';

import { LegacyReads, LegacyWatches } from './legacyWatch';

class Sender extends EventEmitter {
    constructor(readonly id: number) {
        super();
    }
    isDestroyed() {
        return false;
    }
}

let server: Server | undefined;
const responses = new Set<ServerResponse>();
afterEach(async () => {
    for (const response of responses) response.destroy();
    responses.clear();
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    server = undefined;
});

async function fixture() {
    server = createServer((request, response) => {
        if (request.url === '/health') return response.end('ok');
        if (request.headers.authorization !== 'Bearer secret') return response.writeHead(401).end();
        if (request.url?.includes('folderId=bad'))
            return response.writeHead(200, { 'content-type': 'text/plain' }).end('bad');
        if (request.url?.includes('folderId=connecting')) return;
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(': ready\n\n');
        responses.add(response);
        response.on('close', () => responses.delete(response));
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No server address');
    const url = `http://127.0.0.1:${address.port}`;
    return { url, watches: new LegacyWatches(async () => ({ url, token: 'secret' })) };
}

it('follows many legacy streams from multiple windows without blocking ordinary HTTP requests', async () => {
    const { url, watches } = await fixture();
    const first = new Sender(1);
    const second = new Sender(2);
    const all = Array.from({ length: 8 }, (_, index) => ({ sender: index < 4 ? first : second, id: `watch-${index}` }));
    await Promise.all(
        all.map(({ sender, id }) => watches.open(sender, { id, route: '/v1/projects/prj_1/fs/watch', folderId: id }))
    );
    expect(await Promise.all(all.map(({ sender, id }) => watches.read(sender, id)))).toEqual(
        Array(8).fill(': ready\n\n')
    );
    expect(await (await fetch(`${url}/health`)).text()).toBe('ok');
    for (const response of responses) response.write('data: {"type":"resync"}\n\n');
    expect(await Promise.all(all.map(({ sender, id }) => watches.read(sender, id)))).toEqual(
        Array(8).fill('data: {"type":"resync"}\n\n')
    );
    for (const { sender, id } of all) watches.close(sender, id);
});

it('cancels a pending connection and confines each watch to its window', async () => {
    const { watches } = await fixture();
    const first = new Sender(1);
    const second = new Sender(2);
    const pending = watches.open(first, {
        id: 'pending',
        route: '/v1/projects/prj_1/fs/watch',
        folderId: 'connecting',
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    await expect(watches.read(second, 'pending')).rejects.toThrow();
    watches.close(second, 'pending');
    watches.close(first, 'pending');
    await expect(pending).rejects.toThrow();
});

it('rejects non-stream responses and arbitrary paths', async () => {
    const { watches } = await fixture();
    const sender = new Sender(1);
    await expect(
        watches.open(sender, { id: 'one', route: '/v1/projects/prj_1/fs/watch', folderId: 'bad' })
    ).rejects.toThrow();
    await expect(
        watches.open(sender, { id: 'two', route: '/v1/projects/../fs/watch', folderId: 'x' })
    ).rejects.toThrow();
});

it('returns file bytes, status and version from the configured daemon', async () => {
    server = createServer((request, response) => {
        if (request.headers.authorization !== 'Bearer secret') return response.writeHead(401).end();
        if (request.url?.includes('path=missing')) return response.writeHead(404).end('missing');
        response.writeHead(200, { 'x-clowdy-version': 'v1' }).end(Buffer.from([0, 255, 42]));
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No server address');
    const reads = new LegacyReads(async () => ({ url: `http://127.0.0.1:${address.port}`, token: 'secret' }));
    const sender = new Sender(1);
    const input = { id: 'one', route: '/v1/projects/prj_1/fs/file', folderId: 'folder', query: { path: 'file' } };
    expect(await reads.request(sender, input)).toEqual({
        status: 200,
        version: 'v1',
        body: Uint8Array.from([0, 255, 42]),
    });
    expect(await reads.request(sender, { ...input, id: 'two', query: { path: 'missing' } })).toEqual({
        status: 404,
        version: null,
        body: new TextEncoder().encode('missing'),
    });
});

it('limits simultaneous fallback reads and cancels queued work', async () => {
    const started: string[] = [];
    const pendingFetch = ((_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
            started.push('started');
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        })) as typeof fetch;
    const reads = new LegacyReads(async () => ({ url: 'http://127.0.0.1:1234', token: 'secret' }), pendingFetch);
    const sender = new Sender(1);
    const second = new Sender(2);
    const input = { route: '/v1/projects/prj_1/fs/list', folderId: 'folder', query: { path: '' } };
    const pending = Array.from({ length: 5 }, (_, index) =>
        reads.request(index < 3 ? sender : second, { ...input, id: `read-${index}` }).catch(() => undefined)
    );
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(started).toHaveLength(4);
    reads.close(second, 'read-4');
    reads.close(sender, 'read-0');
    reads.close(sender, 'read-1');
    reads.close(sender, 'read-2');
    reads.close(second, 'read-3');
    await Promise.all(pending);
    expect(started).toHaveLength(4);
});

it('reports headers and continuing file bytes without a total transfer deadline', async () => {
    vi.useFakeTimers();
    try {
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const stream = new ReadableStream<Uint8Array>({
            start: value => {
                controller = value;
            },
        });
        const reads = new LegacyReads(async () => ({ url: 'http://127.0.0.1:1234', token: 'secret' }), (() =>
            Promise.resolve(new Response(stream))) as typeof fetch);
        const progress = vi.fn();
        const pending = reads.request(
            new Sender(1),
            {
                id: 'read-one',
                route: '/v1/projects/prj_1/fs/file',
                folderId: 'folder',
                query: { path: 'file' },
            },
            progress
        );
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(20_000);
        controller.enqueue(Uint8Array.of(1));
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(20_000);
        controller.enqueue(Uint8Array.of(2));
        controller.close();
        await expect(pending).resolves.toMatchObject({ status: 200, body: Uint8Array.of(1, 2) });
        expect(progress.mock.calls).toEqual([['read-one'], ['read-one'], ['read-one']]);
    } finally {
        vi.useRealTimers();
    }
});

it('coalesces bursts of file bytes and stops progress after cancellation', async () => {
    vi.useFakeTimers();
    try {
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const stream = new ReadableStream<Uint8Array>({
            start(value) {
                controller = value;
            },
        });
        const reads = new LegacyReads(async () => ({ url: 'http://127.0.0.1:1234', token: 'secret' }), ((
            _url: RequestInfo | URL,
            init?: RequestInit
        ) => {
            init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
            return Promise.resolve(new Response(stream));
        }) as typeof fetch);
        const sender = new Sender(1);
        const progress = vi.fn();
        const pending = reads.request(
            sender,
            {
                id: 'burst',
                route: '/v1/projects/prj_1/fs/file',
                folderId: 'folder',
                query: { path: 'file' },
            },
            progress
        );
        const observed = pending.catch(() => undefined);
        await vi.advanceTimersByTimeAsync(0);
        controller.enqueue(Uint8Array.of(1));
        await vi.advanceTimersByTimeAsync(100);
        controller.enqueue(Uint8Array.of(2));
        await vi.advanceTimersByTimeAsync(899);
        expect(progress.mock.calls).toEqual([['burst']]);
        await vi.advanceTimersByTimeAsync(1);
        expect(progress.mock.calls).toEqual([['burst'], ['burst']]);
        controller.enqueue(Uint8Array.of(3));
        await vi.advanceTimersByTimeAsync(0);
        reads.close(sender, 'burst');
        await vi.advanceTimersByTimeAsync(0);
        await observed;
        await vi.advanceTimersByTimeAsync(2000);
        expect(progress.mock.calls).toEqual([['burst'], ['burst']]);
    } finally {
        vi.useRealTimers();
    }
});
