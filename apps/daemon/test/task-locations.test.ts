import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { MAX_TASK_OUTPUT_URL, MAX_TASK_REFERENCES } from '@clowdy/protocol';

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

test('a pull request of a place is listed once on the task, and moving the place does not bring it back', () => {
    const project = h.openRepo();
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    const folderId = projectSnapshot(h.store, project.id).project.folders[0]!.id;
    const task = h.ok('task.create', {
        projectId: project.id,
        title: 'Work',
        references: [{ folderId, path: 'a.md' }],
    }).task;
    const references = () => getTask(h.store.db, task.id)?.references;
    const url = (number: number) => `https://github.com/acme/app/pull/${number}`;
    const cursor = h.store.headCursor();
    const added = h.ok('task.location.add', { taskId: task.id, chatId: chat.id, path: '/work', prUrl: url(1) });
    const first = [
        { folderId, path: 'a.md' },
        { kind: 'url' as const, url: url(1) },
    ];

    expect(added.task.references).toEqual(first);
    // One announcement, which has both the place and the reference.
    const upserts = h.events(cursor).filter(event => event.data.type === 'task.upserted');
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.data).toMatchObject({ task: { locations: [added.location], references: first } });

    // A title given to it stays when another place names the same pull request.
    const titled = [
        { folderId, path: 'a.md' },
        { kind: 'url' as const, url: url(1), title: 'Fix' },
    ];
    h.ok('task.update', { taskId: task.id, references: titled });
    h.ok('task.location.add', { taskId: task.id, chatId: chat.id, path: '/other', prUrl: url(1) });
    expect(references()).toEqual(titled);

    const change = { taskId: task.id, locationId: added.location.id };
    h.ok('task.location.update', { ...change, prUrl: url(2) });
    expect(references()).toEqual([...titled, { kind: 'url', url: url(2) }]);
    h.ok('task.location.update', { ...change, prUrl: null });
    expect(references()).toHaveLength(3);

    h.ok('task.location.update', { ...change, prUrl: url(2) });
    h.ok('task.update', { taskId: task.id, references: [] });
    h.ok('task.location.update', { ...change, path: '/moved' });
    expect(references()).toBeUndefined();
});

test('a task whose reference list is full still takes a place with a pull request', () => {
    const project = h.openRepo();
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    const references = Array.from({ length: MAX_TASK_REFERENCES }, (_, index) => ({
        kind: 'url' as const,
        url: `https://example.com/${index}`,
    }));
    const task = h.ok('task.create', { projectId: project.id, title: 'Work', references }).task;
    const prUrl = 'https://github.com/acme/app/pull/1';
    const added = h.ok('task.location.add', { taskId: task.id, chatId: chat.id, path: '/work', prUrl });

    expect(added.task.locations).toEqual([added.location]);
    expect(added.task.references).toEqual(references);
});

test('a pull request URL too long for a reference is kept on its place and not listed on the task', () => {
    const project = h.openRepo();
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    const task = h.ok('task.create', { projectId: project.id, title: 'Work' }).task;
    const long = `https://example.com/${'x'.repeat(MAX_TASK_OUTPUT_URL)}`;
    // Short as written, too long once its letters are percent-encoded.
    const encoded = `https://example.com/${'é'.repeat(MAX_TASK_OUTPUT_URL / 4)}`;
    const { location } = h.ok('task.location.add', { taskId: task.id, chatId: chat.id, path: '/work', prUrl: long });

    expect(getTask(h.store.db, task.id)?.locations).toEqual([{ ...location, prUrl: long }]);
    h.ok('task.location.update', { taskId: task.id, locationId: location.id, prUrl: encoded });
    expect(getTask(h.store.db, task.id)?.locations).toEqual([{ ...location, prUrl: encoded }]);
    expect(getTask(h.store.db, task.id)?.references).toBeUndefined();
});
