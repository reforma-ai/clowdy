import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_FS_FILE_BYTES } from '@clowdy/protocol';

import { FilePreviewServer } from '../src/fs/previewServer';
import { openFolder, put } from './fs-helpers';
import { cleanTempDirs, git, makeRepo, startHarness, tempDir } from './helpers';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
    for (const stop of cleanup.splice(0).reverse()) await stop();
});
afterAll(cleanTempDirs);

function previewServer() {
    const preview = new FilePreviewServer();
    cleanup.push(() => preview.stop());
    return preview;
}

/** Avoid URL normalization so malformed dot segments reach the server's parser unchanged. */
const rawRequest = (url: string, method = 'GET', host = '127.0.0.1') =>
    ({ url, method, headers: new Headers({ host }) }) as Request;

describe('confined file previews', () => {
    test('serves HTML and sibling assets on a separate loopback origin with safe headers and HEAD', async () => {
        const h = await startHarness();
        cleanup.push(() => h.stop());
        const folder = openFolder(h, {
            'pages/layout #1.html': '<link rel="stylesheet" href="../style.css">',
            'style.css': 'body { color: red }',
        });
        const route = `/v1/projects/${folder.project.id}/fs/preview`;
        const body = JSON.stringify({ folderId: folder.folderId, path: 'pages/layout #1.html' });
        expect((await fetch(h.url + route, { method: 'POST', body })).status).toBe(401);
        const response = await h.fetch(route, { method: 'POST', body });
        expect(response.status).toBe(200);
        const { url } = await response.json();
        expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/p\/[a-f0-9]{64}\/pages\/layout%20%231\.html$/);
        expect(new URL(url).origin).not.toBe(new URL(h.url).origin);
        const page = await fetch(url);
        expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
        expect(page.headers.get('cache-control')).toBe('no-store');
        expect(page.headers.get('x-content-type-options')).toBe('nosniff');
        expect(await page.text()).toContain('../style.css');
        const asset = new URL('../style.css', url);
        expect(await (await fetch(asset)).text()).toBe('body { color: red }');
        const head = await fetch(asset, { method: 'HEAD' });
        expect(head.headers.get('content-length')).toBe(String('body { color: red }'.length));
        expect(await head.text()).toBe('');
        expect((await fetch(asset, { method: 'POST' })).status).toBe(405);
        expect((await fetch(url.replace(/\/p\/[a-f0-9]+/, `/p/${'0'.repeat(64)}`))).status).toBe(404);
        await h.stop();
        await expect(fetch(url)).rejects.toThrow();
    });

    test('resolves the requested worktree and refuses files outside that place', async () => {
        const h = await startHarness();
        cleanup.push(() => h.stop());
        const root = tempDir('preview-place');
        const repo = makeRepo(root, 'repo');
        const tree = join(root, 'worktree');
        git(repo, 'worktree', 'add', '-q', '-b', 'preview', tree);
        put(repo, { 'index.html': 'checkout' });
        put(tree, { 'index.html': 'worktree' });
        const { project } = h.ok('project.add', { folders: [repo] });
        const { chat } = await h.okAsync('chat.create', {
            projectId: project.id,
            workspace: { mode: 'existing', path: tree },
        });
        const folderId = project.folders[0]!.id;
        const route = `/v1/projects/${project.id}/fs/preview`;
        const preview = (path: string, workspaceId?: string) =>
            h.fetch(route, {
                method: 'POST',
                body: JSON.stringify({ folderId, workspaceId, path }),
            });
        const checkout = await (await preview('index.html')).json();
        const worktree = await (await preview('index.html', chat.workspace!.id)).json();
        expect(await (await fetch(checkout.url)).text()).toBe('checkout');
        expect(await (await fetch(worktree.url)).text()).toBe('worktree');
        expect(checkout.url).not.toBe(worktree.url);
        expect((await preview('index.html', 'wsp_missing')).status).toBe(404);
        symlinkSync(repo, join(tree, 'checkout'));
        expect((await preview('checkout/index.html', chat.workspace!.id)).status).toBe(400);
        for (const path of ['', '../repo/index.html', '/index.html', 'missing.html']) {
            expect((await preview(path)).status).toBeGreaterThanOrEqual(400);
        }
    });

    test('rejects invalid paths, directories, missing files, oversized files and escaping symlinks', async () => {
        const preview = previewServer();
        const root = tempDir('preview');
        const outside = tempDir('preview-outside');
        put(root, { 'ok.html': 'ok', 'large.bin': '' });
        put(outside, { 'secret.html': 'secret' });
        mkdirSync(join(root, 'dir'));
        truncateSync(join(root, 'large.bin'), MAX_FS_FILE_BYTES + 1);
        symlinkSync(join(outside, 'secret.html'), join(root, 'escape.html'));
        symlinkSync(outside, join(root, 'escape-dir'));
        for (const path of [
            '',
            '.',
            '..',
            '../secret.html',
            '/ok.html',
            'a/../ok.html',
            'a\\ok.html',
            'ok\0.html',
            'dir',
            'missing',
            'large.bin',
            'escape.html',
            'escape-dir/secret.html',
        ]) {
            await expect(preview.create(root, path)).rejects.toThrow();
        }
        const { url } = await preview.create(root, 'ok.html');
        const base = url.slice(0, url.lastIndexOf('/') + 1);
        for (const path of [
            '../secret.html',
            '%2e%2e/secret.html',
            '%00',
            '%zz',
            'a%2f..%2fok.html',
            'a%5c..%5cok.html',
            'dir',
            'large.bin',
            'escape.html',
            'escape-dir/secret.html',
        ]) {
            expect((await preview.handle(rawRequest(base + path))).status, path).toBeGreaterThanOrEqual(400);
        }
        expect((await preview.handle(rawRequest(url, 'GET', 'evil.example'))).status).toBe(403);
        expect((await preview.handle({ ...rawRequest(url), headers: new Headers() } as Request)).status).toBe(403);
        unlinkSync(join(root, 'ok.html'));
        symlinkSync(join(outside, 'secret.html'), join(root, 'ok.html'));
        expect((await fetch(url)).status).toBe(400);
    });

    test('reuses canonical root tokens, refreshes the capped LRU, and stops permanently', async () => {
        const preview = previewServer();
        const roots = Array.from({ length: 65 }, () => tempDir('preview-lru'));
        for (const root of roots) put(root, { 'index.html': 'page' });
        const urls: string[] = [];
        for (const root of roots.slice(0, 64)) urls.push((await preview.create(root, 'index.html')).url);
        const alias = join(tempDir('preview-alias'), 'root');
        symlinkSync(roots[0]!, alias);
        expect((await preview.create(alias, 'index.html')).url).toBe(urls[0]!);
        await preview.create(roots[64]!, 'index.html');
        expect((await fetch(urls[1]!)).status).toBe(404);
        expect((await fetch(urls[0]!)).status).toBe(200);
        await preview.stop();
        await expect(preview.create(roots[0]!, 'index.html')).rejects.toThrow('stopped');
    });

    test('uses extension MIME types and rechecks files on every read', async () => {
        const preview = previewServer();
        const root = tempDir('preview-types');
        for (const [extension, type] of Object.entries({
            xhtml: 'application/xhtml+xml',
            mjs: 'text/javascript',
            json: 'application/json',
            svg: 'image/svg+xml',
            png: 'image/png',
            pdf: 'application/pdf',
            woff2: 'font/woff2',
            mp4: 'video/mp4',
            unknown: 'application/octet-stream',
        })) {
            writeFileSync(join(root, `file.${extension}`), 'content');
            const { url } = await preview.create(root, `file.${extension}`);
            expect((await fetch(url)).headers.get('content-type')).toStartWith(type);
            unlinkSync(join(root, `file.${extension}`));
            expect((await fetch(url)).status).toBe(404);
        }
    });
});
