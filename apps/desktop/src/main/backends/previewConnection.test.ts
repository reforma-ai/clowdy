import { request } from 'node:http';
import { afterEach, expect, it } from 'vitest';

import { blocksPreviewRequest, onPreviewOriginRetired } from '../browser/previewOrigin';
import { PreviewConnection } from './previewConnection';

const previews: PreviewConnection[] = [];
afterEach(() => {
    for (const preview of previews) preview.stop();
    previews.length = 0;
});
async function read(origin: string, path: string, options: { method?: string; host?: string } = {}) {
    const url = new URL(origin);
    return new Promise<{ status: number; body: string; headers: import('node:http').IncomingHttpHeaders }>(
        (resolve, reject) => {
            const req = request(
                {
                    hostname: '127.0.0.1',
                    port: url.port,
                    path,
                    method: options.method ?? 'GET',
                    headers: { host: options.host ?? url.host },
                },
                res => {
                    let body = '';
                    res.on('data', chunk => {
                        body += chunk;
                    });
                    res.on('end', () => resolve({ status: res.statusCode!, body, headers: res.headers }));
                }
            );
            req.on('error', reject);
            req.end();
        }
    );
}

it('serves only the configured origin and origin-form GET paths without upstream credentials or cookies', async () => {
    const paths: string[] = [];
    const preview = new PreviewConnection(async path => {
        paths.push(path);
        return new Response('page', {
            headers: { 'content-type': 'text/html', 'set-cookie': 'remote=secret', location: 'http://localhost:1234' },
        });
    });
    previews.push(preview);
    const origin = await preview.start();
    const result = await read(origin, '/asset?q=1');
    expect([result.status, result.body, paths]).toEqual([200, 'page', ['/asset?q=1']]);
    expect(result.headers['set-cookie']).toBeUndefined();
    expect(result.headers.location).toBeUndefined();
    expect(result.headers['content-security-policy']).toContain("connect-src 'self'");
    expect((await read(origin, '/', { host: 'localhost' })).status).toBe(403);
    expect((await read(origin, '/', { method: 'POST' })).status).toBe(403);
    expect((await read(origin, '//other-host/path')).status).toBe(403);
    expect(paths).toEqual(['/asset?q=1']);
    expect(blocksPreviewRequest(origin, `${origin}/asset`)).toBe(false);
    expect(blocksPreviewRequest(origin, 'http://localhost:1234')).toBe(true);
    expect(blocksPreviewRequest(origin, origin.replace('http:', 'ws:'))).toBe(true);
    preview.stop();
    expect(blocksPreviewRequest(origin, origin)).toBe(true);
    await expect(read(origin, '/')).rejects.toThrow();
});

it('rejects redirects instead of loading another endpoint', async () => {
    const preview = new PreviewConnection(
        async () => new Response(null, { status: 302, headers: { location: 'http://localhost:1234' } })
    );
    previews.push(preview);
    const origin = await preview.start();
    const result = await read(origin, '/');
    expect([result.status, result.headers.location]).toEqual([502, undefined]);
});

it('retires only its own preview tabs and removes lifecycle listeners on disposal', async () => {
    const first = new PreviewConnection(async () => new Response('first'));
    const second = new PreviewConnection(async () => new Response('second'));
    previews.push(first, second);
    const a = await first.start();
    const b = await second.start();
    const openTabs = new Set([a, b, 'https://example.com']);
    const unsubscribe = onPreviewOriginRetired(origin => openTabs.delete(origin));
    try {
        first.stop();
        expect([...openTabs]).toEqual([b, 'https://example.com']);
        first.stop();
        expect([...openTabs]).toEqual([b, 'https://example.com']);
        unsubscribe();
        second.stop();
        expect([...openTabs]).toEqual([b, 'https://example.com']);
    } finally {
        unsubscribe();
    }
});
