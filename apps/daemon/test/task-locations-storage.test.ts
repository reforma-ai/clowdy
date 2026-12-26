import { afterEach, beforeEach, expect, test } from 'bun:test';

import { WorkerStore } from '../src/backend/worker/store';
import { taskBackend } from './task-backend';

import type { TaskBackend } from './task-backend';

let backend: TaskBackend;
beforeEach(async () => {
    backend = await taskBackend();
});
afterEach(async () => {
    await backend.close();
});

test('local task links survive WorkerStore reopen without writing daemon task rows', async () => {
    const task = await backend.create('Keep linked');
    backend.worker.link('project', backend.store.backendId, backend.space.id);
    backend.worker.recordLocalTask(backend.store.backendId, backend.space.id, 'chat', task.id);
    expect(backend.worker.projectTaskLinks('project')).toContainEqual({ chatId: 'chat', taskId: task.id });
    const reopened = new WorkerStore(backend.workerDir);
    try {
        expect(reopened.projectTaskLinks('project')).toContainEqual({ chatId: 'chat', taskId: task.id });
        expect(reopened.linkOf('project')?.spaceId).toBe(backend.space.id);
    } finally {
        reopened.close();
    }
});
