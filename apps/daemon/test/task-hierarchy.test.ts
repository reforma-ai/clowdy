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

test('daemon tools use backend IDs for hierarchy, dependencies and detail rollups', async () => {
    const root = await backend.create('Epic');
    const child = await backend.create('Stage', { parent: root.key });
    const dependent = await backend.create('Next', { dependsOn: [child.key] });
    expect((await backend.detail(root.key)).children).toEqual([child.id]);
    expect((await backend.detail(child.key)).dependents).toEqual([dependent.id]);
    expect((await backend.execute('task_get', { taskId: child.key })).task).toMatchObject({ parent: root.key });
    await backend.execute('task_update', { taskId: child.key, clearParent: true });
    expect((await backend.detail(child.id)).task.parentId).toBeNull();
});

test('backend graph validation rejects dependency cycles and self parenting', async () => {
    const a = await backend.create('A');
    const b = await backend.create('B', { dependsOn: [a.key] });
    await expect(backend.execute('task_update', { taskId: a.key, dependsOn: [b.key] })).rejects.toThrow();
    await expect(backend.execute('task_update', { taskId: a.key, parent: a.key })).rejects.toThrow();
    expect((await backend.detail(a.id)).task.dependsOn).toEqual([]);
});
