import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROUTES } from '@clowdy/protocol';
import { afterEach, expect, test, vi } from 'vitest';

import { prepareSpaceDeletion } from './spaceDeletion';

import type { BackendResponse } from '../shared/backends';

const daemon = { url: 'http://127.0.0.1:5000', token: 'local' };
const cloud = { connectionId: 'team', spaceId: 'space/1' };
let directory: string;

afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
});

/** Everything that changes something, in the order it happened. */
async function setup({
    inCloud = true,
    answer = { ok: true, status: 200, body: {} } as BackendResponse,
    refuse = false,
} = {}) {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'clowdy-space-deletion-')));
    const folder = { id: 'main', path: join(directory, 'main') };
    await mkdir(folder.path);
    const project = { id: 'space', name: 'Garden', position: 0, createdAt: 0, settings: {}, folders: [folder] };
    const state = { activeRuns: 0, refuse, answer, worktrees: [] as string[], folders: [folder] };
    const steps: string[] = [];
    const refused = new Set<string>();
    let deleted = false;

    const request = vi.fn(async (url: URL, options?: RequestInit) => {
        if (url.pathname === ROUTES.snapshot)
            return Response.json({ projects: deleted ? [] : [{ ...project, folders: state.folders }] });
        if (url.pathname === ROUTES.projectsInfo) {
            return Response.json([{ projectId: project.id, activeRuns: state.activeRuns }]);
        }
        if (url.pathname === ROUTES.backendWorkerLinksVerify) {
            steps.push('verify');
            return Response.json({});
        }
        if (url.pathname === ROUTES.folderTrash(project.id) && options?.method !== 'POST') {
            return Response.json({ folderIds: [folder.id], worktrees: { [folder.id]: state.worktrees } });
        }
        if (url.pathname !== ROUTES.commands && url.pathname !== ROUTES.folderTrash(project.id)) {
            throw new Error(`Unexpected route: ${url.pathname}`);
        }
        // As the daemon does: a refused request keeps its answer.
        const { requestId, command } = JSON.parse(String(options?.body));
        const id = requestId ?? command.requestId;
        if (state.refuse || refused.has(id)) {
            refused.add(id);
            return Response.json(
                { ok: false, requestId: 'request', error: { code: 'conflict', message: 'Changed' } },
                { status: 409 }
            );
        }
        steps.push('here');
        deleted = true;
        return new Response(`${JSON.stringify({ ok: true, requestId: 'request', data: {} })}\n`);
    });
    const backends = {
        request: vi.fn(async ({ method, path }: { method: string; path: string }) => {
            steps.push(`${method} ${path}`);
            return state.answer;
        }),
    };
    const trash = vi.fn(async () => void steps.push('trash'));
    const prepared = await prepareSpaceDeletion(
        { projectId: project.id, expectedFolders: [folder], ...(inCloud && { cloud }) },
        daemon,
        trash,
        join(directory, 'app-data'),
        backends as never,
        request as typeof fetch
    );
    return { ...prepared, steps, state, folder };
}

const CLOUD_STEPS = ['DELETE /v1/spaces/space%2F1', 'verify'];

test('deletes only from the account when the device is not chosen', async () => {
    const { apply, model, steps, folder } = await setup();

    expect(model).toMatchObject({
        name: 'Garden',
        inCloud: true,
        isBusy: false,
        folders: [{ path: folder.path, worktrees: [], canTrash: true }],
    });
    expect(await apply({ local: false, trash: false })).toEqual({
        reply: { ok: true },
        result: { cloudDeleted: true, localDeleted: false, notTrashed: [] },
    });
    expect(steps).toEqual(CLOUD_STEPS);
});

test('deletes from the account first, then from the device', async () => {
    const { apply, steps } = await setup();

    expect(await apply({ local: true, trash: false })).toMatchObject({
        reply: { ok: true },
        result: { cloudDeleted: true, localDeleted: true },
    });
    expect(steps).toEqual([...CLOUD_STEPS, 'here']);
});

test('leaves the account out for a Space that is only here', async () => {
    const { apply, steps } = await setup({ inCloud: false });

    expect(await apply({ local: true, trash: false })).toMatchObject({
        result: { cloudDeleted: false, localDeleted: true },
    });
    expect(steps).toEqual(['here']);
    await expect(apply({ local: false, trash: false })).rejects.toThrow('Invalid space deletion');
});

test('touches nothing here when the account refuses', async () => {
    const { apply, steps } = await setup({ answer: { ok: false, status: 403, error: 'forbidden' } });

    await expect(apply({ local: true, trash: true })).rejects.toThrow("Couldn't delete the Space");
    expect(steps).toEqual(['DELETE /v1/spaces/space%2F1']);
});

test('keeps the account while agents work here or a folder has changed', async () => {
    const { apply, steps, state, folder } = await setup();

    state.activeRuns = 1;
    await expect(apply({ local: true, trash: false })).rejects.toThrow('Agents are working');

    state.activeRuns = 0;
    await rename(folder.path, `${folder.path}-old`);
    await mkdir(folder.path);
    await expect(apply({ local: true, trash: true })).rejects.toThrow('has moved or changed');
    expect(steps).toEqual([]);
});

test('keeps the account when the folders or the worktrees are not the ones shown any more', async () => {
    const { apply, steps, state, folder } = await setup();

    state.worktrees = [join(folder.path, 'new-worktree')];
    await expect(apply({ local: true, trash: true })).rejects.toThrow('The space folders changed');

    state.worktrees = [];
    state.folders = [folder, { id: 'added', path: `${folder.path}-added` }];
    await expect(apply({ local: true, trash: false })).rejects.toThrow('The space folders changed');
    expect(steps).toEqual([]);
});

test('takes a Space that is gone after a lost answer as deleted', async () => {
    const { apply, state } = await setup({ answer: { ok: false, status: 0, error: 'unreachable' } });
    const gone: BackendResponse = { ok: false, status: 404, error: 'not_found' };

    await expect(apply({ local: true, trash: false })).rejects.toThrow("Couldn't delete the Space");
    state.answer = gone;
    expect(await apply({ local: true, trash: false })).toMatchObject({
        result: { cloudDeleted: true, localDeleted: true },
    });

    const first = await setup({ answer: gone });
    await expect(first.apply({ local: true, trash: false })).rejects.toThrow('already gone');
    expect(first.steps).not.toContain('here');
});

test('says the account is done when the device refuses, and tries only the device again', async () => {
    const { apply, steps, state } = await setup({ refuse: true });

    expect(await apply({ local: true, trash: false })).toMatchObject({
        reply: { ok: false, error: { message: 'Changed' }, cloudDeleted: true },
        result: { cloudDeleted: true, localDeleted: false },
    });

    state.refuse = false;
    expect(await apply({ local: true, trash: false })).toMatchObject({
        reply: { ok: true },
        result: { cloudDeleted: true, localDeleted: true },
    });
    expect(steps).toEqual([...CLOUD_STEPS, 'here']);
});
