import { afterEach, beforeEach, expect, test } from 'bun:test';

import { taskBackend } from './task-backend';

import type { TaskBackend } from './task-backend';

let backend: TaskBackend;
beforeEach(async () => {
    backend = await taskBackend();
});
afterEach(async () => {
    await backend.close();
});

test('daemon tools archive and restore a closed subtree through the backend', async () => {
    const root = await backend.create('Done epic', { status: 'done' });
    const child = await backend.create('Done stage', { parent: root.key, status: 'done' });
    expect((await backend.execute('task_archive', { taskId: [root.key] })).archived).toEqual([root.key, child.key]);
    expect((await backend.board()).tasks).toEqual([]);
    expect((await backend.execute('task_list', { archived: true })).tasks).toHaveLength(2);
    expect((await backend.execute('task_unarchive', { taskId: [root.key] })).restored).toEqual([root.key, child.key]);
    expect((await backend.board()).tasks).toHaveLength(2);
});

test('open tasks require explicit cancellation before archive', async () => {
    const task = await backend.create('Still open');
    await expect(backend.execute('task_archive', { taskId: [task.key] })).rejects.toThrow();
    expect((await backend.detail(task.id)).task.archivedAt).toBeNull();
    const result = await backend.execute('task_archive', { taskId: [task.key], cancel: true });
    expect(result.canceled).toEqual([task.key]);
});
