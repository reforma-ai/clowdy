import { createServer } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';

import { classifyRequest, scheduleMetadataReads } from './requestScheduler';

const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => {
    for (const server of servers.splice(0)) {
        server.closeAllConnections();
        server.close();
    }
});

async function fixture() {
    let reads = 0;
    const server = createServer((req, res) => {
        if (req.url === '/v1/projects/p/git/viewed') {
            res.writeHead(503, { 'content-type': 'application/json', 'x-retry': 'later' });
            res.end(JSON.stringify({ error: { code: 'unavailable' } }));
            return;
        }
        if (req.url?.includes('/git/')) {
            reads++;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.write('[');
            return;
        }
        res.end('{}');
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as { port: number };
    return { base: `http://127.0.0.1:${address.port}`, reads: () => reads };
}

it('keeps chat, commands and health responsive while metadata bodies stall and queued reads expire', async () => {
    const { base, reads } = await fixture();
    const scheduled = scheduleMetadataReads(fetch, 150);
    const background = Array.from({ length: 8 }, (_, i) =>
        scheduled(`${base}/v1/projects/${i}/git/status`).catch(error => error.name)
    );
    await expect(scheduled(`${base}/v1/chats/c/items`).then(r => r.json())).resolves.toEqual({});
    await expect(scheduled(`${base}/v1/commands`, { method: 'POST' }).then(r => r.json())).resolves.toEqual({});
    await expect(scheduled(`${base}/v1/health`).then(r => r.json())).resolves.toEqual({});
    expect(reads()).toBeLessThanOrEqual(2);
    expect(await Promise.all(background)).toEqual(Array(8).fill('TimeoutError'));
    await expect(scheduled(`${base}/v1/skills`).then(r => r.json())).resolves.toEqual({});
});

it('removes an aborted queued read without sending it', async () => {
    const { base, reads } = await fixture();
    const scheduled = scheduleMetadataReads(fetch, 150);
    const first = scheduled(`${base}/v1/projects/p/git/status`).catch(error => error.name);
    const second = scheduled(`${base}/v1/projects/p/git/changes`).catch(error => error.name);
    const controller = new AbortController();
    const queued = scheduled(`${base}/v1/projects/p/git/head`, { signal: controller.signal });
    controller.abort();
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    await Promise.all([first, second]);
    expect(reads()).toBe(2);
});

it('releases an active body read on caller cancellation so queued metadata can proceed', async () => {
    const { base, reads } = await fixture();
    const scheduled = scheduleMetadataReads(fetch, 1000);
    const controller = new AbortController();
    const first = scheduled(`${base}/v1/projects/p/git/status`, { signal: controller.signal });
    const rejected = expect(first).rejects.toMatchObject({ name: 'AbortError' });
    const second = scheduled(`${base}/v1/projects/p/git/changes`).catch(error => error.name);
    const next = scheduled(`${base}/v1/skills`);
    await vi.waitFor(() => expect(reads()).toBe(2));
    controller.abort();
    await rejected;
    await expect(next.then(r => r.json())).resolves.toEqual({});
    await second;
});

it('preserves a metadata refusal status, headers and body and releases its admission permit', async () => {
    const { base } = await fixture();
    const scheduled = scheduleMetadataReads(fetch);
    const response = await scheduled(`${base}/v1/projects/p/git/viewed`);
    expect({ status: response.status, retry: response.headers.get('x-retry'), body: await response.json() }).toEqual({
        status: 503,
        retry: 'later',
        body: { error: { code: 'unavailable' } },
    });
    await expect(scheduled(`${base}/v1/skills`).then(r => r.json())).resolves.toEqual({});
});

it('bounds metadata waiting without blocking a different target', async () => {
    const a = await fixture();
    const b = await fixture();
    const scheduled = scheduleMetadataReads(fetch, 200, undefined, 1);
    const pending = [0, 1, 2].map(i => scheduled(`${a.base}/v1/projects/${i}/git/status`).catch(e => e.name));
    await expect(scheduled(`${a.base}/v1/projects/3/git/status`)).rejects.toMatchObject({ name: 'QuotaExceededError' });
    await expect(scheduled(`${b.base}/v1/skills`).then(r => r.json())).resolves.toEqual({});
    expect(await Promise.all(pending)).toEqual(['TimeoutError', 'TimeoutError', 'TimeoutError']);
});

it('streams bulk bytes without buffering, holds its permit until cancellation and admits metadata independently', async () => {
    let cancelled = false;
    const scheduled = scheduleMetadataReads((async (input: RequestInfo | URL) =>
        String(input).endsWith('/v1/skills')
            ? new Response('{}')
            : new Response(
                  new ReadableStream({
                      start(controller) {
                          controller.enqueue(new TextEncoder().encode('first'));
                      },
                      cancel() {
                          cancelled = true;
                      },
                  }),
                  { headers: { 'content-type': 'application/octet-stream' } }
              )) as typeof fetch);
    const response = await scheduled('http://a/v1/projects/p/attachments/a');
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');
    const abort = new AbortController();
    const queued = scheduled('http://a/v1/projects/p/attachments/b', { signal: abort.signal });
    abort.abort();
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    await expect(scheduled('http://a/v1/skills').then(r => r.json())).resolves.toEqual({});
    await reader.cancel();
    expect(cancelled).toBe(true);
    const next = await scheduled('http://a/v1/projects/p/attachments/c');
    await next.body!.cancel();
});

it('expires unconsumed bulk bodies and releases admission without buffering them', async () => {
    const scheduled = scheduleMetadataReads(
        (async () => new Response(new ReadableStream())) as typeof fetch,
        100,
        undefined,
        1,
        30
    );
    const first = await scheduled('http://a/v1/projects/p/fs/file');
    const next = scheduled('http://a/v1/projects/p/fs/file');
    await expect(first.text()).rejects.toMatchObject({ name: 'TimeoutError' });
    const response = await next;
    await response.body!.cancel();
});

/** A per-origin connection pool like Chromium's six HTTP/1.1 sockets. Feed, bulk and Git routes hold
 * their connection until cancelled; other routes answer at once and free it when the body is read. */
function socketPool(limit = 6) {
    let open = 0;
    let peak = 0;
    let stalled = 0;
    const queue: (() => void)[] = [];
    const sent: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (open >= limit) {
            stalled++;
            await new Promise<void>(resolve => queue.push(resolve));
        }
        open++;
        peak = Math.max(peak, open);
        const path = new URL(String(input)).pathname;
        sent.push(path);
        let closed = false;
        const close = () => {
            if (closed) return;
            closed = true;
            open--;
            queue.shift()?.();
        };
        const held = path === '/v1/events' || path.endsWith('/fs/file') || path.includes('/git/');
        const body = new ReadableStream<Uint8Array>(
            {
                start(controller) {
                    init?.signal?.addEventListener('abort', () => {
                        close();
                        controller.error(init.signal!.reason);
                    });
                },
                pull(controller) {
                    if (held) return;
                    controller.enqueue(new TextEncoder().encode('{}'));
                    controller.close();
                    close();
                },
                cancel: close,
            },
            { highWaterMark: 0 }
        );
        return new Response(body);
    }) as typeof fetch;
    return { fetchImpl, open: () => open, peak: () => peak, stalled: () => stalled, sent };
}

it('leaves three of six connections to foreground while the feed, a held bulk download and metadata are open', async () => {
    const pool = socketPool();
    const scheduled = scheduleMetadataReads(pool.fetchImpl, 60_000);
    const stop = new AbortController();
    const feed = await scheduled('http://a/v1/events', {
        headers: { accept: 'text/event-stream' },
        signal: stop.signal,
    });
    const bulk = await scheduled('http://a/v1/projects/p/fs/file');
    const queuedBulk = scheduled('http://a/v1/projects/p/fs/file', { signal: stop.signal }).catch(e => e.name);
    const metadata = [0, 1].map(i =>
        scheduled(`http://a/v1/projects/${i}/git/status`, { signal: stop.signal }).catch(e => e.name)
    );
    await vi.waitFor(() => expect(pool.open()).toBe(3));
    const foreground = Promise.all([
        scheduled('http://a/v1/chats/c/items'),
        scheduled('http://a/v1/health'),
        scheduled('http://a/v1/commands', { method: 'POST' }),
    ]);
    const outcome = await Promise.race([
        foreground.then(() => 'served'),
        new Promise(resolve => setTimeout(resolve, 200, 'stalled')),
    ]);
    expect(outcome).toBe('served');
    expect({ stalled: pool.stalled(), peak: pool.peak() }).toEqual({ stalled: 0, peak: 6 });
    for (const response of await foreground) await expect(response.json()).resolves.toEqual({});
    // Background held one metadata read and the bulk download; the second read waits, it is not dropped.
    expect(pool.sent.filter(path => path.includes('/git/'))).toHaveLength(1);
    // Cancelling the held download frees its connection for the queued one, still two in the background.
    await bulk.body!.cancel();
    await vi.waitFor(() => expect(pool.sent.filter(path => path.endsWith('/fs/file'))).toHaveLength(2));
    expect(pool.open()).toBe(3);
    stop.abort();
    await feed.body?.cancel().catch(() => undefined);
    const [second, ...reads] = await Promise.all([queuedBulk, ...metadata]);
    if (second instanceof Response) await second.body?.cancel().catch(() => undefined);
    expect(reads).toEqual(['AbortError', 'AbortError']);
    expect(pool.open()).toBe(0);
});

it('gives a waiting bulk download the next shared slot ahead of later metadata, and metadata keeps the other', async () => {
    const pool = socketPool();
    const scheduled = scheduleMetadataReads(pool.fetchImpl, 60_000);
    const git = (i: number) => `/v1/projects/${i}/git/status`;
    const signals = Array.from({ length: 4 }, () => new AbortController());
    const read = (i: number) =>
        scheduled(`http://a${git(i)}`, { signal: signals[i]!.signal }).catch(error => error.name);
    const running = [read(0), read(1)];
    await vi.waitFor(() => expect(pool.sent).toEqual([git(0), git(1)]));
    const bulk = scheduled('http://a/v1/projects/p/fs/file');
    const later = read(2);
    signals[0]!.abort();
    const download = await bulk;
    expect(pool.sent).toEqual([git(0), git(1), '/v1/projects/p/fs/file']);
    signals[1]!.abort();
    await vi.waitFor(() => expect(pool.sent.at(-1)).toBe(git(2)));
    const last = read(3);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(pool.sent.includes(git(3))).toBe(false);
    await download.body!.cancel();
    await vi.waitFor(() => expect(pool.sent.at(-1)).toBe(git(3)));
    for (const signal of signals) signal.abort();
    expect(await Promise.all([...running, later, last])).toEqual(Array(4).fill('AbortError'));
    expect(pool.open()).toBe(0);
});

it.each([
    ['/v1/health', 'GET', null, 'control'],
    ['/v1/commands', 'POST', null, 'control'],
    ['/v1/events', 'GET', 'text/event-stream', 'event'],
    ['/v1/git/clone', 'POST', null, 'event'],
    ['/v1/projects/p/git/sync', 'POST', null, 'event'],
    ['/v1/projects/p/fs/file', 'GET', null, 'bulk'],
    ['/v1/projects/p/fs/file', 'PUT', null, 'bulk'],
    ['/v1/tasks/t/attachments/a', 'GET', null, 'bulk'],
    ['/v1/projects/p/annotation-images', 'POST', null, 'bulk'],
    ['/v1/runs/r/items/i/images/img', 'GET', null, 'bulk'],
    ['/v1/projects/p/fs/list', 'GET', null, 'metadata'],
    ['/v1/agents/a/models', 'GET', null, 'metadata'],
    ['/v1/projects/p/git/status', 'GET', null, 'metadata'],
    ['/v1/projects/p/files', 'GET', null, 'metadata'],
    ['/v1/projects/p/git/commit', 'POST', null, 'foreground'],
    ['/v1/chats/git/items', 'GET', null, 'foreground'],
    ['/v1/projects/docs', 'GET', null, 'foreground'],
    ['/v1/projects/p/attachments/a', 'DELETE', null, 'foreground'],
] as const)(
    'classifies protocol route %s %s without buffering streams or matching ids',
    (path, method, accept, expected) => {
        expect(classifyRequest(path, method, accept)).toBe(expected);
    }
);
