import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { copyFileSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { cleanTempDirs, git, startHarness, tempDir } from './helpers';

import type { TaskDetail } from '@clowdy/protocol';
import type { Harness } from './helpers';

afterAll(cleanTempDirs);
let h: Harness;
beforeEach(async () => {
    h = await startHarness();
});
afterEach(async () => {
    await h.stop();
});

test('task detail resolves only registered project worktrees and follows their current branches', async () => {
    const project = h.openRepo();
    const foreign = h.openRepo('foreign');
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    const task = h.ok('task.create', { projectId: project.id, title: 'Work' }).task;
    const checkout = join(tempDir(), 'checkout');
    const alias = join(tempDir(), 'alias');
    git(project.path, 'worktree', 'add', '-b', 'task-branch', checkout);
    symlinkSync(checkout, alias);
    const added = (path: string) =>
        h.ok('task.location.add', { taskId: task.id, chatId: chat.id, path, prUrl: 'https://example.com/pr/1' })
            .location;
    const first = added(alias);
    const second = added(foreign.path);
    const missing = added(join(tempDir(), 'missing'));
    const foreignAlias = join(tempDir(), 'foreign-alias');
    symlinkSync(foreign.path, foreignAlias);
    const untrusted = added(foreignAlias);
    const read = async () => (await (await h.fetch(`/v1/tasks/${task.id}/detail`)).json()) as TaskDetail;
    expect((await read()).locationStates).toEqual([
        { id: first.id, path: alias, branch: 'task-branch' },
        { id: second.id, path: foreign.path },
        { id: missing.id, path: missing.path },
        { id: untrusted.id, path: foreignAlias },
    ]);
    git(checkout, 'checkout', '-b', 'changed');
    expect((await read()).locationStates?.[0]).toEqual({ id: first.id, path: alias, branch: 'changed' });
    git(checkout, 'checkout', '--detach');
    expect((await read()).locationStates?.[0]).toMatchObject({ id: first.id, detached: true });
    git(project.path, 'worktree', 'remove', checkout);
    const detail = await read();
    expect(detail.locationStates?.[0]).toEqual({ id: first.id, path: alias });
    expect(detail.task.locations?.[0].prUrl).toBe('https://example.com/pr/1');
    h.ok('task.update', {
        taskId: task.id,
        statusId: h.statuses(project.id).find(status => status.category === 'done')!.id,
    });
    h.ok('task.archive', { taskId: task.id });
    const archived = (await (
        await h.fetch(`/v1/projects/${project.id}/tasks/${task.key}/detail`)
    ).json()) as TaskDetail;
    expect(archived.locationStates?.[0]).toEqual({ id: first.id, path: alias });
    expect(archived.task.locations?.[0].prUrl).toBe('https://example.com/pr/1');
});

test('a registered checkout replaced by a symlink to another repository is unavailable', async () => {
    const project = h.openRepo();
    const foreign = h.openRepo('foreign');
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    const task = h.ok('task.create', { projectId: project.id, title: 'Work' }).task;
    const checkout = join(tempDir(), 'checkout');
    git(project.path, 'worktree', 'add', '-b', 'feature', checkout);
    const location = h.ok('task.location.add', { taskId: task.id, chatId: chat.id, path: checkout }).location;
    renameSync(checkout, `${checkout}-moved`);
    symlinkSync(foreign.path, checkout);
    const detail = (await (await h.fetch(`/v1/tasks/${task.id}/detail`)).json()) as TaskDetail;
    expect(detail.locationStates).toEqual([{ id: location.id, path: checkout }]);
});

test('a registered checkout replaced by another worktree of the same repository is unavailable', async () => {
    const project = h.openRepo();
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    const task = h.ok('task.create', { projectId: project.id, title: 'Work' }).task;
    const checkout = join(tempDir(), 'checkout');
    const other = join(tempDir(), 'other');
    git(project.path, 'worktree', 'add', '-b', 'feature', checkout);
    git(project.path, 'worktree', 'add', '-b', 'other', other);
    const location = h.ok('task.location.add', { taskId: task.id, chatId: chat.id, path: checkout }).location;
    renameSync(checkout, `${checkout}-moved`);
    symlinkSync(other, checkout);
    const detail = (await (await h.fetch(`/v1/tasks/${task.id}/detail`)).json()) as TaskDetail;
    expect(detail.locationStates).toEqual([{ id: location.id, path: checkout }]);
});

test('a checkout whose git marker points to another registered worktree is unavailable', async () => {
    const project = h.openRepo();
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    const task = h.ok('task.create', { projectId: project.id, title: 'Work' }).task;
    const checkout = join(tempDir(), 'checkout');
    const other = join(tempDir(), 'other');
    git(project.path, 'worktree', 'add', '-b', 'feature', checkout);
    git(project.path, 'worktree', 'add', '-b', 'other', other);
    const location = h.ok('task.location.add', { taskId: task.id, chatId: chat.id, path: checkout }).location;
    copyFileSync(join(other, '.git'), join(checkout, '.git'));
    const detail = (await (await h.fetch(`/v1/tasks/${task.id}/detail`)).json()) as TaskDetail;
    expect(detail.locationStates).toEqual([{ id: location.id, path: checkout }]);
});
