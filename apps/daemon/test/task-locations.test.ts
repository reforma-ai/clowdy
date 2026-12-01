import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';

import { getTask } from '../src/db/tasks';
import { projectSnapshot } from '../src/domain/snapshots';
import { addLocation } from '../src/domain/taskLocations';
import { cleanTempDirs, startHarness } from './helpers';

import type { Harness } from './helpers';

afterAll(cleanTempDirs);
let h: Harness;
beforeEach(async () => {
    h = await startHarness();
});
afterEach(async () => {
    await h.stop();
});

test('declared places reach events and snapshots without a creator location or lost entries', () => {
    const project = h.openRepo();
    const creator = h.ok('chat.create', { projectId: project.id }).chat;
    const worker = h.ok('chat.create', { projectId: project.id }).chat;
    const task = h.ok('task.create', { projectId: project.id, title: 'Work', chatId: creator.id }).task;
    expect(getTask(h.store.db, task.id)?.locations).toBeUndefined();
    const cursor = h.store.headCursor();
    const first = h.ok('task.location.add', {
        taskId: task.id,
        chatId: worker.id,
        path: '/missing',
        prUrl: 'https://example.com/pr/1',
    }).location;
    const second = h.ok('task.location.add', { taskId: task.id, chatId: creator.id, path: '/second' }).location;
    h.ok('task.location.update', { taskId: task.id, locationId: first.id, path: '/moved' });
    h.ok('task.update', { taskId: task.id, title: 'Renamed' });
    const expected = [{ ...first, path: '/moved' }, second];
    expect(projectSnapshot(h.store, project.id).tasks.find(item => item.id === task.id)?.locations).toEqual(expected);
    expect(h.events(cursor).at(-1)?.data).toMatchObject({ type: 'task.upserted', task: { locations: expected } });
    h.ok('chat.delete', { chatId: worker.id });
    expect(getTask(h.store.db, task.id)?.locations).toEqual(expected);
    h.ok('task.location.update', { taskId: task.id, locationId: first.id, path: '/still-missing' });
    h.ok('task.location.remove', { taskId: task.id, locationId: first.id });
    expect(getTask(h.store.db, task.id)?.locations).toEqual([second]);
});

test('refuses foreign chats, unsafe URLs and foreign location IDs without changing the task', () => {
    const project = h.openRepo();
    const foreign = h.openRepo('foreign');
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    const other = h.ok('chat.create', { projectId: foreign.id }).chat;
    const task = h.ok('task.create', { projectId: project.id, title: 'Work' }).task;
    const elsewhere = h.ok('task.create', { projectId: foreign.id, title: 'Other' }).task;
    const location = h.ok('task.location.add', { taskId: task.id, chatId: chat.id, path: '/work' }).location;
    expect(h.send('task.location.add', { taskId: task.id, chatId: other.id, path: '/work' }).ok).toBe(false);
    expect(
        h.send('task.location.update', { taskId: task.id, locationId: location.id, prUrl: 'javascript:alert(1)' }).ok
    ).toBe(false);
    expect(h.send('task.location.remove', { taskId: elsewhere.id, locationId: location.id }).ok).toBe(false);
    expect(getTask(h.store.db, task.id)?.locations).toEqual([location]);
});

test('a rolled back location write leaves neither state nor event', () => {
    const project = h.openRepo();
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    const task = h.ok('task.create', { projectId: project.id, title: 'Work' }).task;
    const cursor = h.store.headCursor();
    expect(() =>
        h.store.tx(() => {
            addLocation(h.store, task.id, { chatId: chat.id, path: '/work' });
            throw new Error('rollback');
        })
    ).toThrow('rollback');
    expect(projectSnapshot(h.store, project.id).tasks.find(item => item.id === task.id)?.locations).toBeUndefined();
    expect(h.events(cursor)).toEqual([]);
});

test('archiving preserves places and deleting a task removes its places', () => {
    const project = h.openRepo();
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    const task = h.ok('task.create', { projectId: project.id, title: 'Work' }).task;
    const location = h.ok('task.location.add', { taskId: task.id, chatId: chat.id, path: '/work' }).location;
    expect(h.ok('task.archive', { taskId: task.id, cancel: true }).task.locations).toEqual([location]);
    expect(h.ok('task.unarchive', { taskId: task.id }).task.locations).toEqual([location]);
    h.ok('task.delete', { taskId: task.id });
    expect(h.store.db.query('SELECT COUNT(*) AS count FROM task_locations WHERE task_id = ?').get(task.id)).toEqual({
        count: 0,
    });
});
