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

test('daemon task locations include the machine and execution and can be updated or removed', async () => {
    const task = await backend.create('Checkout');
    const { location } = await backend.execute('task_location_add', {
        taskId: task.key,
        path: '/work/checkout',
        prUrl: 'https://example.com/pull/1',
    });
    expect(location).toMatchObject({
        machineId: backend.machine.id,
        chatId: 'test-chat',
        runId: 'test-run',
        path: '/work/checkout',
    });
    await backend.execute('task_location_update', {
        taskId: task.id,
        locationId: location.id,
        path: '/work/renamed',
        clearPr: true,
    });
    expect((await backend.detail(task.id)).task.locations).toEqual([
        expect.objectContaining({ path: '/work/renamed' }),
    ]);
    expect((await backend.detail(task.id)).task.locations[0].prUrl).toBeUndefined();
    await backend.execute('task_location_remove', { taskId: task.key, locationId: location.id });
    expect((await backend.detail(task.id)).task.locations).toEqual([]);
});

test('location writes validate absolute paths and HTTPS pull request URLs', async () => {
    const task = await backend.create('Checkout');
    await expect(backend.execute('task_location_add', { taskId: task.key, path: 'relative' })).rejects.toThrow();
    await expect(
        backend.execute('task_location_add', { taskId: task.key, path: '/work', prUrl: 'http://example.com/pr' })
    ).rejects.toThrow();
    expect((await backend.detail(task.id)).task.locations).toEqual([]);
});
