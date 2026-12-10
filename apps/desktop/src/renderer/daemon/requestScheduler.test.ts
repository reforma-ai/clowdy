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
