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

test('backend task details retain machine-qualified checkout paths without inspecting daemon-local files', async () => {
    const task = await backend.create('Remote checkout');
    const { location } = await backend.execute('task_location_add', {
        taskId: task.id,
        path: '/remote/not-on-this-host',
        prUrl: 'https://example.com/pull/2',
    });
    const detail = await backend.detail(task.key);
    expect(detail.task.locations).toEqual([location]);
    expect(location).toMatchObject({ machineId: backend.machine.id, path: '/remote/not-on-this-host' });
    expect(detail).not.toHaveProperty('locationStates');
});
