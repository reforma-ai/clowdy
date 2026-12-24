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

test('backend attachment upload stores bytes and canonical metadata and detach removes the link', async () => {
    const task = await backend.create('Files');
    const uploaded = await backend.client.uploadAttachment(task.key, {
        name: 'trace.txt',
        mediaType: 'text/plain',
        bytes: new TextEncoder().encode('trace'),
    });
    expect(uploaded).toMatchObject({ name: 'trace.txt', mediaType: 'text/plain', size: 5 });
    expect((await backend.detail(task.id)).attachments).toEqual([uploaded]);
    await backend.execute('task_detach', { taskId: task.key, attachment: uploaded.id });
    expect((await backend.detail(task.id)).attachments).toEqual([]);
});
