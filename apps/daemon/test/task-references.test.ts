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

test('task tools translate file references and replace them through the backend', async () => {
    const { task } = await backend.execute('task_create', {
        title: 'Docs',
        references: ['README.md', 'api:src/main.ts'],
    });
    expect((await backend.detail(task.id)).task.references).toEqual([
        { folderId: 'default', path: 'README.md' },
        { folderId: 'api', path: 'src/main.ts' },
    ]);
    await backend.execute('task_update', { taskId: task.key, references: ['docs:guide.md'] });
    expect((await backend.execute('task_get', { taskId: task.id })).task.references).toEqual(['docs:guide.md']);
    await backend.execute('task_update', { taskId: task.id, references: [] });
    expect((await backend.detail(task.id)).task.references).toEqual([]);
});
