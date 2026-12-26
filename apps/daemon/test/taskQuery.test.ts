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

test('backend task list defaults to open tasks and supports status and text filters', async () => {
    await backend.create('Build API');
    await backend.create('Write docs', { status: 'done' });
    expect((await backend.execute('task_list')).tasks.map((task: { title: string }) => task.title)).toEqual([
        'Build API',
    ]);
    expect((await backend.execute('task_list', { all: true })).tasks).toHaveLength(2);
    expect(
        (await backend.execute('task_list', { status: 'done' })).tasks.map((task: { title: string }) => task.title)
    ).toEqual(['Write docs']);
    expect(
        (await backend.execute('task_list', { all: true, query: 'API' })).tasks.map(
            (task: { title: string }) => task.title
        )
    ).toEqual(['Build API']);
});

test('mine lists only tasks linked to this local chat and repeated linking is idempotent', async () => {
    const task = await backend.create('Assigned');
    await backend.create('Other');
    await backend.execute('task_link', { taskId: task.key });
    await backend.execute('task_link', { taskId: task.key });
    expect((await backend.execute('task_list', { mine: true })).tasks.map((row: { key: string }) => row.key)).toEqual([
        task.key,
    ]);
});
