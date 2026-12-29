import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROUTES } from '@clowdy/protocol';
import { afterEach, expect, test, vi } from 'vitest';

import { prepareSpaceFolderRemoval } from './trashSpaceFolders';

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
    deleteSpace = false,
    withWorktree = false,
    missing = false,
} = {}) {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'clowdy-folder-trash-')));
    const main = { id: 'main', path: join(directory, 'main') };
    const folder = { id: 'removed', path: join(directory, 'removed') };
    const worktree = join(directory, 'worktree');
    await Promise.all([mkdir(main.path), mkdir(folder.path), ...(withWorktree ? [mkdir(worktree)] : [])]);

    if (missing) await rm(folder.path, { recursive: true });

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
    const request = vi.fn(async (url: URL, options?: RequestInit) => {
        if (url.pathname === ROUTES.snapshot) {
            return Response.json({
                projects: [
                    ...(applied && deleteSpace ? [] : [applied ? saved : project]),
                    ...(shared || (applied && reattached) ? [other] : []),
                ],
            });
        }
        if (url.pathname === `/v1/projects/${project.id}/folder-removal`) {
            expect(url.searchParams.get('folderId')).toBe(folder.id);
            return Response.json({ chatCount: 1, archiveToken: 'confirmed-archive', archiveRetention: 7 });
        }
        if (url.pathname === ROUTES.projectGit(project.id)) return Response.json({ isRepository: false });
        if (url.pathname === ROUTES.folderTrash(project.id) && !options?.method) {
            const folderId = url.searchParams.get('folderId');
            const eligible = shared ? [main.id] : [main.id, folder.id];
            return Response.json({
                folderIds: folderId ? eligible.filter(id => id === folderId) : eligible,
                ...(withWorktree && { worktrees: { [folder.id]: [worktree] } }),
            });
        }
        if (url.pathname === ROUTES.commands || url.pathname === ROUTES.folderTrash(project.id)) {
            if (refused) {
                return Response.json(
                    { ok: false, requestId: 'request', error: { code: 'conflict', message: 'Changed' } },
                    { status: 409 }
                );
            }
            applied = true;
            const result = {
                ok: true,
                requestId: 'request',
                data: deleteSpace ? { projectId: project.id } : { project: saved },
            };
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
    const preview = await prepareSpaceFolderRemoval(
        { type: deleteSpace ? 'delete' : 'edit', ...edit },
        daemon,
        trash,
        join(directory, 'app-data'),
        request as typeof fetch
    );
    return { ...preview, trash, main, folder, worktree, request };
}

test('moves the removed folder to Trash after saving the new folder list', async () => {
    const { apply, folders, message, request, trash, folder } = await setup();

    expect(folders).toEqual([{ path: folder.path, worktrees: [], canTrash: true }]);
    expect(message).toBe(
        '1 chat will be archived. Restoring it opens it in the first folder. Archived chats are deleted after 7 days.'
    );
    expect(await apply(true)).toMatchObject({ result: { ok: true }, notTrashed: [] });
    const post = request.mock.calls.find(([, options]) => options?.method === 'POST');
    expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({ folderArchiveToken: 'confirmed-archive' });
    expect(trash).toHaveBeenCalledExactlyOnceWith(folder.path);
});

test('leaves the folder on disk if the space edit is refused', async () => {
    const { apply, trash } = await setup({ refused: true });

    expect(await apply(true)).toMatchObject({ result: { ok: false }, notTrashed: [] });
    expect(trash).not.toHaveBeenCalled();
});

test('excludes a folder from the Trash option if another space uses a path inside it', async () => {
    const { folders, folder, trash } = await setup({ shared: true });

    expect(folders).toEqual([{ path: folder.path, worktrees: [], canTrash: false }]);
    expect(trash).not.toHaveBeenCalled();
});

test('marks a folder that is no longer on the disk as missing', async () => {
    const { folders, folder } = await setup({ missing: true });

    expect(folders).toEqual([{ path: folder.path, worktrees: [], canTrash: false, isMissing: true }]);
});

test('leaves a folder on disk if a new space starts using it during the edit', async () => {
    const { apply, trash, folder } = await setup({ reattached: true });

    expect(await apply(true)).toMatchObject({ result: { ok: true }, notTrashed: [folder.path] });
    expect(trash).not.toHaveBeenCalled();
});

test('reports the folder that could not be moved after the space edit succeeded', async () => {
    const { apply, trash, folder } = await setup();
    trash.mockRejectedValueOnce(new Error('The volume has no Trash'));

    expect(await apply(true)).toMatchObject({ result: { ok: true }, notTrashed: [folder.path] });
});

test('leaves a different folder that replaced the one shown in confirmation', async () => {
    const { apply, trash, request, folder } = await setup();
    await rename(folder.path, folder.path + '-old');
    await mkdir(folder.path);

    await expect(apply(true)).rejects.toThrow('has moved or changed');
    expect(
        request.mock.calls.some(
            ([url, options]) => url.pathname === ROUTES.folderTrash('space') && options?.method === 'POST'
        )
    ).toBe(false);
    expect(trash).not.toHaveBeenCalled();
});

test('deletes the space and moves only the folders listed for Trash in the confirmation', async () => {
    const { apply, trash, main, folder, folders, request } = await setup({ deleteSpace: true, shared: true });

    expect(await apply(true)).toMatchObject({ result: { ok: true, data: { projectId: 'space' } }, notTrashed: [] });
    expect(folders).toMatchObject([
        { path: main.path, canTrash: true },
        { path: folder.path, canTrash: false },
    ]);
    expect(trash).toHaveBeenCalledExactlyOnceWith(main.path);
    const post = request.mock.calls.find(
        ([url, options]) => url.pathname === ROUTES.folderTrash('space') && options?.method === 'POST'
    );
    expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({
        command: { type: 'project.delete', projectId: 'space' },
        folderIds: [main.id],
    });
});

test('moves the confirmed linked worktree to Trash before moving its repository', async () => {
    const { apply, folders, trash, folder, worktree } = await setup({ withWorktree: true });
    expect(folders).toEqual([{ path: folder.path, worktrees: [worktree], canTrash: true }]);
    expect(await apply(true)).toMatchObject({ result: { ok: true }, notTrashed: [] });
    expect(trash.mock.calls).toEqual([[worktree], [folder.path]]);
});

test('keeps the repository on disk if its linked worktree could not be moved to Trash', async () => {
    const { apply, trash, folder, worktree } = await setup({ withWorktree: true });
    trash.mockRejectedValueOnce(new Error('The volume has no Trash'));
    expect(await apply(true)).toMatchObject({ result: { ok: true }, notTrashed: [worktree, folder.path] });
    expect(trash).toHaveBeenCalledExactlyOnceWith(worktree);
});

test('leaves every checkout on disk when Trash is unchecked', async () => {
    const { apply, trash } = await setup({ withWorktree: true });
    expect(await apply(false)).toMatchObject({ result: { ok: true }, notTrashed: [] });
    expect(trash).not.toHaveBeenCalled();
});
