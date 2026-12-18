import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROUTES } from '@clowdy/protocol';
import { afterEach, expect, test, vi } from 'vitest';

import { type FolderRemovalChoice, trashSpaceFolders } from './trashSpaceFolders';

import type { Project } from '@clowdy/protocol';
import type { SpaceFolderEdit } from '../shared/spaceFolders';

const daemon = { url: 'http://127.0.0.1:5000', token: 'local' };
let directory: string;

afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
});

async function setup({
    shared = false,
    reattached = false,
    refused = false,
    replaceWhilePromptIsOpen = false,
    choice = 'trash' as FolderRemovalChoice,
} = {}) {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'clowdy-folder-trash-')));
    const main = { id: 'main', path: join(directory, 'main') };
    const folder = { id: 'removed', path: join(directory, 'removed') };
    await Promise.all([mkdir(main.path), mkdir(folder.path)]);

    const project: Project = {
        id: 'space',
        name: 'Space',
        createdAt: 0,
        position: 0,
        settings: {},
        taskPrefix: 'SP',
        folders: [main, folder],
    };
    const saved = { ...project, folders: [main] };
    const other = { ...project, id: 'other', folders: [{ id: 'other-root', path: join(folder.path, 'subfolder') }] };
    const edit: SpaceFolderEdit = {
        projectId: project.id,
        expectedFolders: project.folders,
        folders: [{ id: main.id }],
    };
    let applied = false;
    const request = vi.fn(async (url: URL) => {
        if (url.pathname === ROUTES.snapshot) {
            return Response.json({
                projects: [applied ? saved : project, ...(shared || (applied && reattached) ? [other] : [])],
            });
        }
        if (url.pathname === ROUTES.projectGit(project.id)) return Response.json({ isRepository: false });
        if (url.pathname === ROUTES.commands || url.pathname === ROUTES.folderTrash(project.id)) {
            if (refused) {
                return Response.json(
                    { ok: false, requestId: 'request', error: { code: 'conflict', message: 'Changed' } },
                    { status: 409 }
                );
            }
            applied = true;
            const result = { ok: true, requestId: 'request', data: { project: saved } };
            if (url.pathname === ROUTES.commands) return Response.json(result);
            return new Response(
                new ReadableStream({
                    start: controller => controller.enqueue(new TextEncoder().encode(`${JSON.stringify(result)}\n`)),
                })
            );
        }
        throw new Error(`Unexpected route: ${url.pathname}`);
    });

    const trash = vi.fn(async () => {
        expect(applied).toBe(true);
    });
    const apply = () =>
        trashSpaceFolders(
            edit,
            daemon,
            trash,
            join(directory, 'app-data'),
            async () => {
                if (replaceWhilePromptIsOpen) {
                    await rename(folder.path, folder.path + '-old');
                    await mkdir(folder.path);
                }
                return choice;
            },
            request as typeof fetch
        );
    return { apply, trash, folder, request };
}

test('moves the removed folder to Trash after saving the new folder list', async () => {
    const { apply, trash, folder } = await setup();

    expect(await apply()).toMatchObject({ result: { ok: true }, notTrashed: [] });
    expect(trash).toHaveBeenCalledExactlyOnceWith(folder.path);
});

test('leaves the folder on disk if the space edit is refused', async () => {
    const { apply, trash } = await setup({ refused: true });

    expect(await apply()).toMatchObject({ result: { ok: false }, notTrashed: [] });
    expect(trash).not.toHaveBeenCalled();
});

test('refuses to remove a folder from disk if another space uses a path inside it', async () => {
    const { apply, trash, request } = await setup({ shared: true });

    await expect(apply()).rejects.toThrow('it overlaps a folder still in use');
    expect(request.mock.calls.some(([url]) => url.pathname === ROUTES.folderTrash('space'))).toBe(false);
    expect(trash).not.toHaveBeenCalled();
});

test('leaves a folder on disk if a new space starts using it during the edit', async () => {
    const { apply, trash, folder } = await setup({ reattached: true });

    expect(await apply()).toMatchObject({ result: { ok: true }, notTrashed: [folder.path] });
    expect(trash).not.toHaveBeenCalled();
});

test('reports the folder that could not be moved after the space edit succeeded', async () => {
    const { apply, trash, folder } = await setup();
    trash.mockRejectedValueOnce(new Error('The volume has no Trash'));

    expect(await apply()).toMatchObject({ result: { ok: true }, notTrashed: [folder.path] });
});

test('with an unchecked Trash option, the space edit saves without moving the folder', async () => {
    const { apply, trash } = await setup({ choice: 'detach' });

    expect(await apply()).toMatchObject({ result: { ok: true }, notTrashed: [] });
    expect(trash).not.toHaveBeenCalled();
});

test('cancel leaves the space and its files as they were', async () => {
    const { apply, trash, request } = await setup({ choice: 'cancel' });

    expect(await apply()).toEqual({ canceled: true });
    expect(request).toHaveBeenCalledTimes(1);
    expect(trash).not.toHaveBeenCalled();
});

test('leaves a different folder that replaced the one shown in confirmation', async () => {
    const { apply, trash, request } = await setup({ replaceWhilePromptIsOpen: true });

    await expect(apply()).rejects.toThrow('has moved or changed');
    expect(request.mock.calls.some(([url]) => url.pathname === ROUTES.folderTrash('space'))).toBe(false);
    expect(trash).not.toHaveBeenCalled();
});
