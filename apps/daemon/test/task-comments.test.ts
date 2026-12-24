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

test('comments written by daemon tools use backend execution identity and appear in task detail', async () => {
    const task = await backend.create('Discuss');
    const { comment } = await backend.execute('task_comment', { taskId: task.key, body: 'A **decision**' });
    expect(comment.body).toBe('A **decision**');
    expect(comment.author).toMatchObject({ kind: 'agent', machineId: backend.machine.id });
    expect((await backend.execute('task_comments', { taskId: task.id })).comments).toEqual([comment]);
    expect((await backend.execute('task_get', { taskId: task.key })).task.comments).toEqual([comment]);
});

test('a comment on an unknown task fails without creating a task', async () => {
    await expect(backend.execute('task_comment', { taskId: 'missing', body: 'No task' })).rejects.toThrow();
    expect((await backend.board()).tasks).toEqual([]);
});
