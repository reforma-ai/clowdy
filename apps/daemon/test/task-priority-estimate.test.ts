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

test('backend task tools preserve omitted priority and estimate and explicitly clear them', async () => {
    const { task } = await backend.execute('task_create', { title: 'Ship', priority: 'urgent', estimate: 'xl' });
    await backend.execute('task_update', { taskId: task.key, title: 'Ship soon' });
    expect((await backend.detail(task.id)).task).toMatchObject({ priority: 'urgent', estimate: 'xl' });
    await backend.execute('task_update', { taskId: task.key, priority: 'low', estimate: 's' });
    expect((await backend.detail(task.id)).task).toMatchObject({ priority: 'low', estimate: 's' });
    await backend.execute('task_update', { taskId: task.key, priority: 'none', estimate: 'none' });
    expect((await backend.detail(task.id)).task.priority).toBeUndefined();
    expect((await backend.detail(task.id)).task.estimate).toBeUndefined();
});

test('backend task list filters explicit priorities and unset priorities', async () => {
    await backend.create('Urgent', { priority: 'urgent' });
    await backend.create('Unranked');
    expect(
        (await backend.execute('task_list', { priority: ['urgent'] })).tasks.map(
            (task: { title: string }) => task.title
        )
    ).toEqual(['Urgent']);
    expect(
        (await backend.execute('task_list', { priority: ['none'] })).tasks.map((task: { title: string }) => task.title)
    ).toEqual(['Unranked']);
});
