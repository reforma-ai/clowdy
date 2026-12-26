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

test('backend task tools create named labels and apply relative label edits', async () => {
    const { task } = await backend.execute('task_create', { title: 'Labels', labels: ['frontend'] });
    expect((await backend.execute('task_get', { taskId: task.id })).task.labels).toEqual(['frontend']);
    await backend.execute('task_update', { taskId: task.key, addLabels: ['review'] });
    expect((await backend.execute('task_get', { taskId: task.id })).task.labels).toEqual(['frontend', 'review']);
    await backend.execute('task_update', { taskId: task.key, removeLabels: ['frontend'] });
    expect((await backend.execute('task_get', { taskId: task.id })).task.labels).toEqual(['review']);
    expect((await backend.board()).labels.map(label => label.name)).toContain('frontend');
});
