import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { loadBackendWeb } from '../src/backend/web';

const LAYERS = '@layer reset,base;';
const INDEX = `<!doctype html><html><head><style>${LAYERS}</style><script type="module" src="/assets/index-a1.js"></script></head><body></body></html>`;

const cleanup: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

function temporary(prefix: string): string {
    const directory = mkdtempSync(join(tmpdir(), prefix));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    return directory;
}

function pages(): string {
    const folder = temporary('clowdy-web-');
    mkdirSync(join(folder, 'assets'));
    writeFileSync(join(folder, 'index.html'), INDEX);
    writeFileSync(join(folder, 'assets/index-a1.js'), 'console.log(1);');
    writeFileSync(join(folder, 'assets/style-b2.css'), 'body{}');
    writeFileSync(join(folder, 'app.webmanifest'), '{}');
    writeFileSync(join(folder, 'assets/notes.txt'), 'not a page type');
    writeFileSync(join(folder, '.env'), 'SECRET=1');
    const outside = temporary('clowdy-web-outside-');
    writeFileSync(join(outside, 'secret.js'), 'secret');
    symlinkSync(join(outside, 'secret.js'), join(folder, 'assets/linked.js'));
    return folder;
}

async function backend(web: ReturnType<typeof loadBackendWeb>) {
    const store = await BackendStore.openSqlite(temporary('clowdy-backend-'));
    cleanup.push(() => store.close());
    const bootstrap = (await store.db.write(tx => store.bootstrap(tx)))!;
    const server = startBackend(store, { web });
    cleanup.push(() => server.stop(true));
    const get = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${server.port}${path}`, init);
    return { bootstrap, get };
}

test('the backend serves its web pages to a browser without credentials and with a strict policy', async () => {
    const { get } = await backend(loadBackendWeb(pages()));
    const page = await get('/');
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(page.headers.get('cache-control')).toBe('no-cache');
    expect(page.headers.get('x-content-type-options')).toBe('nosniff');
    const policy = page.headers.get('content-security-policy') ?? '';
    expect(policy).toContain("img-src 'self' data: blob: https://gravatar.com;");
    expect(policy).not.toContain('img-src *');
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("script-src 'self'");
    expect(policy).toContain("style-src 'self' 'unsafe-inline'");
    expect(policy).toContain("connect-src 'self' blob: ws: wss:");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(await page.text()).toBe(INDEX);
    expect((await get('/index.html')).status).toBe(200);
    for (const path of [
        '/login',
        '/signup',
        '/forgot-password',
        '/reset-password',
        '/desktop-authorize',
        '/organizations',
        '/account',
        '/o/c343d5/spaces',
        '/o/c343d5/spaces/space_1',
        '/o/c343d5/people',
        '/o/c343d5/policy',
    ]) {
        const direct = await get(path);
        expect(direct.status).toBe(200);
        expect(await direct.text()).toBe(INDEX);
        const head = await get(path, { method: 'HEAD' });
        expect(head.status).toBe(200);
        expect(await head.text()).toBe('');
        expect((await get(path, { method: 'POST' })).status).toBe(426);
    }

    // A module script carries an Origin even from its own page.
    const script = await get('/assets/index-a1.js', { headers: { origin: 'http://127.0.0.1' } });
    expect(script.status).toBe(200);
    expect(script.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(script.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await script.text()).toBe('console.log(1);');

    // What a phone installs the app by. Under `default-src 'none'` the browser drops it without a word.
    const manifest = await get('/app.webmanifest');
    expect(manifest.status).toBe(200);
    expect(manifest.headers.get('content-type')).toBe('application/manifest+json');
    expect(manifest.headers.get('cache-control')).toBe('no-cache');
    expect(policy).toContain("manifest-src 'self'");

    const head = await get('/assets/style-b2.css', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe('6');
});

test('only the files of a build are pages; everything else meets the API guards unchanged', async () => {
    const { bootstrap, get } = await backend(loadBackendWeb(pages()));
    for (const path of [
        '/assets/notes.txt',
        '/.env',
        '/assets/linked.js',
        '/assets/../index.html.bak',
        '/assets/missing.js',
        '/favicon.ico',
        '/opendil/missing',
        '/v1/unknown',
    ])
        expect((await get(path)).status).toBe(426);
    for (const path of ['/spaces', '/machines', '/o/c343d5/spaces/space_1']) {
        expect((await get(path)).status).toBe(200);
    }
    expect((await get('/', { method: 'POST' })).status).toBe(426);
    expect((await get('/auth/unknown')).status).toBe(403);
    // The API still refuses a browser: an Origin is forbidden on every API route, with or without a credential.
    const api = await get('/v1/memberships', {
        headers: {
            origin: 'http://127.0.0.1',
            authorization: `Bearer ${bootstrap.client.token}`,
            'x-clowdy-backend-protocol': '1',
        },
    });
    expect(api.status).toBe(403);
    // A request addressed to a host the backend is not reached by gets no page either.
    expect((await get('/', { headers: { host: 'attacker.example' } })).status).toBe(403);
});

test('a backend without a web folder serves no page', async () => {
    expect(loadBackendWeb(temporary('clowdy-web-empty-'))).toBeUndefined();
    const { get } = await backend(undefined);
    expect((await get('/')).status).toBe(426);
    expect((await get('/', { headers: { origin: 'http://127.0.0.1' } })).status).toBe(403);
});

test('the page a mockup runs in has a policy of its own, with scripts and no origin or network', async () => {
    const { get } = await backend(loadBackendWeb(pages()));
    const page = await get('/preview-frame');
    const policy = page.headers.get('content-security-policy') ?? '';
    expect(page.status).toBe(200);
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'self'");
    expect(policy).toEndWith('sandbox allow-scripts allow-forms');
});

test('OpenDIL can load its script from an opaque sandbox without relaxing other pages', async () => {
    const folder = pages();
    mkdirSync(join(folder, 'opendil'));
    writeFileSync(join(folder, 'opendil/frame.html'), 'frame');
    writeFileSync(join(folder, 'opendil/frame.js'), 'runtime');
    writeFileSync(join(folder, 'opendil/other.html'), 'other');
    const { get } = await backend(loadBackendWeb(folder));

    const frame = await get('/opendil/frame.html');
    const script = await get('/opendil/frame.js');
    const other = await get('/opendil/other.html');

    expect(frame.headers.get('content-security-policy')).toBe("sandbox allow-scripts; frame-ancestors 'self'");
    expect(await frame.text()).toBe('frame');
    expect(script.headers.get('content-security-policy')).toBeNull();
    expect(script.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(await script.text()).toBe('runtime');
    expect(other.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(other.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
});
