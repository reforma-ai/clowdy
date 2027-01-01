import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

import { ownerAllowedRoots, resolveWrittenPath } from '../src/fs/resolve-path';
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

    test('allowedRoots resolves paths in place, home, and temp, and refuses paths outside them', async () => {
        const folder = openFolder(h, { 'inside.txt': 'ok' });
        const tmpFile = join(tmpdir(), `clowdy-allowed-${Date.now()}-${Math.random().toString(16).slice(2)}.bin`);
        writeFileSync(tmpFile, Buffer.from([1, 2, 3, 4]));
        const roots = ownerAllowedRoots(folder.dir);
        try {
            expect(await resolveWrittenPath(folder.dir, 'inside.txt', { allowedRoots: roots })).toMatchObject({
                kind: 'file',
                relative: 'inside.txt',
            });
            expect(await resolveWrittenPath(folder.dir, tmpFile, { allowedRoots: roots })).toMatchObject({
                kind: 'file',
                relative: null,
            });
            expect(await resolveWrittenPath(folder.dir, '~', { allowedRoots: roots })).toMatchObject({
                kind: 'directory',
                relative: null,
            });
            if (process.platform !== 'win32') {
                await expect(resolveWrittenPath(folder.dir, '/etc/hosts', { allowedRoots: roots })).rejects.toThrow(
                    'The path is outside the allowed folders'
                );
                await expect(
                    resolveWrittenPath(folder.dir, '/etc/definitely-missing-clowdy-file', { allowedRoots: roots })
                ).rejects.toThrow('The path is outside the allowed folders');
            }
        } finally {
            rmSync(tmpFile, { force: true });
        }
    });
});

describe('GET /v1/projects/:id/path/file', () => {
    const fileUrl = (folder: OpenFolder, path: string, extra: Record<string, string> = {}) =>
        `/v1/projects/${folder.project.id}/path/file?${new URLSearchParams({ folderId: folder.folderId, path, ...extra })}`;

    test('downloads project, home, and temp files for the owner and refuses directories, missing, and outside paths', async () => {
        const folder = openFolder(h, { 'docs/notes.txt': 'hello project' });
        const tmpFile = join(tmpdir(), `clowdy-path-file-${Date.now()}-${Math.random().toString(16).slice(2)}.p12`);
        const homeFile = join(
            homedir(),
            `.clowdy-path-file-test-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`
        );
        const binary = Buffer.from([0x00, 0x30, 0x82, 0x0a, 0xff]);
        writeFileSync(tmpFile, binary);
        writeFileSync(homeFile, 'from home');

        try {
            const insideRes = await h.fetch(fileUrl(folder, 'docs/notes.txt'));
            expect(insideRes.status).toBe(200);
            expect(insideRes.headers.get('content-type')).toBe('application/octet-stream');
            expect(insideRes.headers.get('x-content-type-options')).toBe('nosniff');
            expect(insideRes.headers.get('content-security-policy')).toBe('sandbox');
            expect(await insideRes.text()).toBe('hello project');

            const tmpRes = await h.fetch(fileUrl(folder, tmpFile));
            expect(tmpRes.status).toBe(200);
            expect(Buffer.from(await tmpRes.arrayBuffer())).toEqual(binary);

            const homeRel = `~/${relative(homedir(), homeFile).split('\\').join('/')}`;
            const homeRes = await h.fetch(fileUrl(folder, homeRel));
            expect(homeRes.status).toBe(200);
            expect(await homeRes.text()).toBe('from home');

            expect((await h.fetch(fileUrl(folder, 'docs'))).status).toBe(400);
            expect((await h.fetch(fileUrl(folder, 'docs/missing.txt'))).status).toBe(404);
            expect((await h.fetch(fileUrl(folder, '//attacker/share/a.txt'))).status).toBe(400);
            if (process.platform !== 'win32') {
                expect((await h.fetch(fileUrl(folder, '/etc/hosts'))).status).toBe(400);
                const link = join(tmpdir(), `clowdy-path-escape-${Date.now()}-${Math.random().toString(16).slice(2)}`);
                symlinkSync('/etc/hosts', link);
                try {
                    expect((await h.fetch(fileUrl(folder, link))).status).toBe(400);
                } finally {
                    rmSync(link, { force: true });
                }
            }
        } finally {
            rmSync(tmpFile, { force: true });
            rmSync(homeFile, { force: true });
        }
    });
});
