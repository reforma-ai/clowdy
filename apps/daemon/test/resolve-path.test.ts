import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';

import { resolveWrittenPath } from '../src/fs/resolve-path';
import { openFolder, put } from './fs-helpers';
import { cleanTempDirs, Harness, startHarness, tempDir } from './helpers';

import type { OpenFolder } from './fs-helpers';

afterAll(cleanTempDirs);
let h: Harness;
beforeEach(async () => {
    h = await startHarness();
});
afterEach(async () => {
    await h.stop();
});

const url = (folder: OpenFolder, path: string, extra: Record<string, string> = {}) =>
    `/v1/projects/${folder.project.id}/path/resolve?${new URLSearchParams({ folderId: folder.folderId, path, ...extra })}`;

describe('path resolution', () => {
    test('resolves relative paths and normalizes traversal', async () => {
        const folder = openFolder(h, { 'dir/file.txt': 'hello' });
        expect(await (await h.fetch(url(folder, 'dir/../dir/file.txt'))).json()).toEqual({
            path: join(folder.dir, 'dir/file.txt'),
            kind: 'file',
            relative: 'dir/file.txt',
        });
    });

    test('finds an existing path outside the tree', async () => {
        const folder = openFolder(h);
        const externalDir = tempDir('resolve-external');
        put(externalDir, { 'file.txt': 'hello' });
        const external = join(externalDir, 'file.txt');
        expect(await (await h.fetch(url(folder, external))).json()).toEqual({
            path: external,
            kind: 'file',
            relative: null,
        });
    });

    test('expands the daemon home', async () => {
        const folder = openFolder(h);
        expect(await (await h.fetch(url(folder, '~'))).json()).toEqual({
            path: resolve(homedir()),
            kind: 'directory',
            relative: null,
        });
    });

    test('opens a home-prefixed path inside the current tree', async () => {
        const folder = openFolder(h, { 'file.txt': 'hello' });
        const written = `~/${relative(homedir(), join(folder.dir, 'file.txt')).split('\\').join('/')}`;

        expect(await (await h.fetch(url(folder, written))).json()).toEqual({
            path: join(folder.dir, 'file.txt'),
            kind: 'file',
            relative: 'file.txt',
        });
    });

    test('resolves a relative path outside the tree', async () => {
        const folder = openFolder(h);
        const externalDir = tempDir('resolve-relative');
        put(externalDir, { 'file.txt': 'hello' });
        const external = join(externalDir, 'file.txt');

        expect(await (await h.fetch(url(folder, relative(folder.dir, external)))).json()).toEqual({
            path: external,
            kind: 'file',
            relative: null,
        });
    });

    test('reports missing and non-directory components as missing', async () => {
        const folder = openFolder(h, { 'file.txt': 'hello' });
        expect(await (await h.fetch(url(folder, 'file.txt/child'))).json()).toEqual({
            path: join(folder.dir, 'file.txt/child'),
            kind: null,
            relative: null,
        });
    });

    test.skipIf(process.platform === 'win32')('does not treat an escaping symlink as inside', async () => {
        const folder = openFolder(h);
        const external = tempDir('resolve-link');
        put(external, { 'file.txt': 'hello' });
        symlinkSync(external, join(folder.dir, 'link'));
        expect(await (await h.fetch(url(folder, 'link/file.txt'))).json()).toEqual({
            path: join(folder.dir, 'link/file.txt'),
            kind: 'file',
            relative: null,
        });
        expect(
            (
                await h.fetch(
                    `/v1/projects/${folder.project.id}/fs/file?${new URLSearchParams({ folderId: folder.folderId, path: 'link/file.txt' })}`
                )
            ).status
        ).toBe(400);
    });

    test.skipIf(process.platform === 'win32')('does not call a symlink loop missing', async () => {
        const folder = openFolder(h);
        symlinkSync('loop', join(folder.dir, 'loop'));
        expect((await h.fetch(url(folder, 'loop'))).status).toBe(500);
    });

    test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
        'does not call an inaccessible path missing',
        async () => {
            const folder = openFolder(h);
            const locked = join(folder.dir, 'locked');
            mkdirSync(locked);
            chmodSync(locked, 0);
            try {
                expect((await h.fetch(url(folder, 'locked/file.txt'))).status).toBe(500);
            } finally {
                chmodSync(locked, 0o700);
            }
        }
    );

    test('requires a token and validates the project, folder and workspace', async () => {
        const folder = openFolder(h);
        expect((await fetch(`${h.url}${url(folder, '')}`)).status).toBe(401);
        expect((await h.fetch(url(folder, '', { folderId: 'fld_unknown' }))).status).toBe(404);
        expect((await h.fetch(url(folder, '', { workspaceId: 'wks_unknown' }))).status).toBe(404);
        expect((await h.fetch(url(folder, '').replace(folder.project.id, 'prj_unknown'))).status).toBe(404);
    });

    test('confineToRoot refuses backslash traversal, home expansion, UNC paths, and escaping symlinks', async () => {
        const folder = openFolder(h, { 'inside.txt': 'ok' });
        expect(await resolveWrittenPath(folder.dir, 'inside.txt', { confineToRoot: true })).toMatchObject({
            kind: 'file',
            relative: 'inside.txt',
        });
        for (const unsafe of ['..\\secret', '~\\.ssh', '\\\\attacker.example\\share\\file', '../outside', '~/file']) {
            await expect(resolveWrittenPath(folder.dir, unsafe, { confineToRoot: true })).rejects.toThrow(
                'The path is invalid'
            );
        }
        if (process.platform !== 'win32') {
            const external = tempDir('resolve-confined-link');
            put(external, { 'secret.txt': 'nope' });
            symlinkSync(external, join(folder.dir, 'escape'));
            await expect(resolveWrittenPath(folder.dir, 'escape/secret.txt', { confineToRoot: true })).rejects.toThrow(
                'The path is outside the project folder'
            );
        }
    });
});
