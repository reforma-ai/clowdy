import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { LOCAL_TASK_ASSIGNEE_ID } from '@clowdy/protocol';

import { openDatabase } from '../src/db/connection';
import { MIGRATIONS } from '../src/db/migrations';
import { insertTaskEvent, listTaskEvents } from '../src/db/taskEvents';
import { getTask } from '../src/db/tasks';
import { projectSnapshot, taskDetail, taskDetailByKey } from '../src/domain/snapshots';
import { orchestratorTaskTools } from '../src/runs/task-tools';
import { cleanTempDirs, startHarness, tempDir, toolDeps } from './helpers';

import type { Task, TaskEvent } from '@clowdy/protocol';
import type { Harness } from './helpers';

let h: Harness;
beforeEach(async () => {
    h = await startHarness();
});
afterEach(async () => {
    await h.stop();
});
afterAll(cleanTempDirs);

function setup() {
    const opened = h.openRepo();
    const { project, statuses } = projectSnapshot(h.store, opened.id);
    const create = (title: string, extra = {}): Task =>
        h.ok('task.create', { projectId: project.id, title, ...extra }).task;
    return { project, statuses, create };
}

test('creation is durable, attributed and exposed identically by both detail reads and the change feed', () => {
    const { project, create } = setup();
    const cursor = h.store.headCursor();
    const task = create('Ship');
    const events = listTaskEvents(h.store.db, task.id);
    expect(events).toEqual([
        {
            id: expect.any(String),
            taskId: task.id,
            actor: { kind: 'user' },
            kind: 'created',
            createdAt: task.createdAt,
        },
    ]);
    expect(taskDetail(h.store, task.id).events).toEqual(events);
    expect(taskDetailByKey(h.store, project.id, task.key).events).toEqual(events);
    expect(
        h
            .events(cursor)
            .filter(item => item.data.type === 'task.event.added')
            .map(item => item.data)
    ).toEqual([{ type: 'task.event.added', event: events[0] }]);
});

test('every changed field gets one event with readable values and clearing records the previous value', () => {
    const { project, statuses, create } = setup();
    const parent = create('Parent');
    const dependency = create('Dependency');
    const label = h.ok('task.label.create', { projectId: project.id, name: 'Feature' }).label;
    const task = create('Ship');
    const done = statuses.find(status => status.category === 'done')!;
    const cursor = h.store.headCursor();
    h.ok('task.update', {
        taskId: task.id,
        title: 'Ship now',
        description: 'A longer description',
        statusId: done.id,
        priority: 'urgent',
        estimate: 'xl',
        assigneeUserId: LOCAL_TASK_ASSIGNEE_ID,
        parentId: parent.id,
        labelIds: [label.id],
        dependsOn: [dependency.id],
        references: [{ folderId: project.folders[0].id, path: 'src/' }],
    });
    const edits = listTaskEvents(h.store.db, task.id).slice(1);
    expect(edits.map(event => event.field)).toEqual([
        'title',
        'description',
        'status',
        'priority',
        'estimate',
        'assignee',
        'parent',
        'labels',
        'dependencies',
        'references',
    ]);
    expect(edits.every(event => event.kind === 'edited' && event.actor.kind === 'user')).toBe(true);
    expect(edits.find(event => event.field === 'status')).toMatchObject({ from: 'To do', to: 'Done' });
    expect(edits.find(event => event.field === 'assignee')).toMatchObject({ to: 'Me' });
    expect(edits.find(event => event.field === 'parent')).toMatchObject({ to: parent.key });
    expect(edits.find(event => event.field === 'labels')).toMatchObject({ to: 'Feature' });
    expect(edits.find(event => event.field === 'dependencies')).toMatchObject({ to: dependency.key });
    expect(edits[0]).not.toHaveProperty('to');
    expect(edits[1]).not.toHaveProperty('to');
    expect(h.events(cursor).filter(item => item.data.type === 'task.event.added')).toHaveLength(10);
    h.ok('task.update', {
        taskId: task.id,
        priority: null,
        estimate: null,
        assigneeUserId: null,
        parentId: null,
        labelIds: [],
        dependsOn: [],
        references: [],
    });
    const cleared = listTaskEvents(h.store.db, task.id).slice(11);
    expect(cleared).toHaveLength(7);
    expect(cleared.find(event => event.field === 'priority')).toMatchObject({ from: 'urgent' });
    expect(cleared.find(event => event.field === 'assignee')).toMatchObject({ from: 'Me' });
    expect(cleared.find(event => event.field === 'parent')).toMatchObject({ from: parent.key });
    expect(cleared.every(event => event.to === undefined)).toBe(true);
});

test('normalized no-op patches emit no timeline or snapshot events', () => {
    const { create } = setup();
    const task = create('Ship');
    const cursor = h.store.headCursor();
    h.ok('task.update', {
        taskId: task.id,
        title: '  Ship  ',
        description: '',
        priority: null,
        estimate: null,
        assigneeUserId: null,
        parentId: null,
        labelIds: [],
        dependsOn: [],
        references: [],
    });
    h.ok('task.update', { taskId: task.id });
    expect(h.store.headCursor()).toBe(cursor);
    expect(listTaskEvents(h.store.db, task.id)).toHaveLength(1);
});

test('archive cancellation and restore attribute every member and repeated operations are no-ops', () => {
    const { create } = setup();
    const parent = create('Parent');
    const child = create('Child', { parentId: parent.id });
    h.ok('task.archive', { taskId: parent.id, cancel: true });
    for (const task of [parent, child]) {
        expect(listTaskEvents(h.store.db, task.id).slice(1)).toMatchObject([
            { kind: 'edited', field: 'status', from: 'To do', to: 'Canceled', actor: { kind: 'user' } },
            { kind: 'archived', actor: { kind: 'user' } },
        ]);
        expect(taskDetail(h.store, task.id).events).toHaveLength(3);
    }
    const cursor = h.store.headCursor();
    h.ok('task.archive', { taskId: parent.id, cancel: true });
    expect(h.store.headCursor()).toBe(cursor);
    h.ok('task.unarchive', { taskId: parent.id });
    for (const task of [parent, child]) {
        expect(listTaskEvents(h.store.db, task.id).at(-1)).toMatchObject({ kind: 'restored', actor: { kind: 'user' } });
    }
    const restoredCursor = h.store.headCursor();
    h.ok('task.unarchive', { taskId: parent.id });
    expect(h.store.headCursor()).toBe(restoredCursor);
});

test('agent creation, blocks, update, cascading archive and restore keep the executing run actor', async () => {
    const { project, create } = setup();
    const waiting = create('Waiting');
    const { chat } = h.ok('chat.create', { projectId: project.id });
    const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Plan' });
    const tools = orchestratorTaskTools(toolDeps(h.daemon.services), h.run(runId));
    const call = async (name: string, input: unknown) =>
        tools.find(tool => tool.name === name)!.execute(input, new AbortController().signal);
    const created = (await call('task_create', { title: 'Agent task', blocks: [waiting.key] })) as { task: Task };
    const task = created.task;
    await call('task_update', { taskId: task.key, title: 'Agent edit' });
    const child = create('Child', { parentId: task.id });
    await call('task_archive', { taskId: [task.key], cancel: true });
    await call('task_unarchive', { taskId: [task.key] });
    expect(listTaskEvents(h.store.db, task.id).map(event => event.kind)).toEqual([
        'created',
        'edited',
        'edited',
        'archived',
        'restored',
    ]);
    expect(
        listTaskEvents(h.store.db, task.id).every(event => event.actor.kind === 'run' && event.actor.runId === runId)
    ).toBe(true);
    expect(
        listTaskEvents(h.store.db, child.id)
            .slice(1)
            .every(event => event.actor.kind === 'run' && event.actor.runId === runId)
    ).toBe(true);
    expect(listTaskEvents(h.store.db, waiting.id).at(-1)).toMatchObject({
        field: 'dependencies',
        actor: { kind: 'run', runId },
    });
});

test('an enclosing rollback and an event insert failure leave task, history and feed unchanged', () => {
    const { create } = setup();
    const task = create('Ship');
    const cursor = h.store.headCursor();
    expect(() =>
        h.store.tx(() => {
            h.ok('task.update', { taskId: task.id, title: 'Rolled back' });
            throw new Error('abort');
        })
    ).toThrow('abort');
    h.store.db.run(
        "CREATE TRIGGER reject_task_event BEFORE INSERT ON task_events BEGIN SELECT RAISE(ABORT, 'event failed'); END"
    );
    expect(h.send('task.update', { taskId: task.id, title: 'Cannot persist' }).ok).toBe(false);
    h.store.db.run('DROP TRIGGER reject_task_event');
    expect(getTask(h.store.db, task.id)?.title).toBe('Ship');
    expect(listTaskEvents(h.store.db, task.id)).toHaveLength(1);
    expect(h.store.headCursor()).toBe(cursor);
    expect(h.events(cursor)).toEqual([]);
});

test('equal timestamps retain insertion order, earlier timestamps sort first, and history cascades on deletion', () => {
    const { create } = setup();
    const task = create('Ship');
    const event = (id: string, createdAt: number): TaskEvent => ({
        id,
        taskId: task.id,
        actor: { kind: 'user' },
        kind: 'edited',
        field: 'title',
        createdAt,
    });
    for (const item of [event('z', 10), event('a', 10), event('earlier', 5)]) insertTaskEvent(h.store.db, item);
    expect(
        taskDetail(h.store, task.id)
            .events!.slice(0, 3)
            .map(item => item.id)
    ).toEqual(['earlier', 'z', 'a']);
    h.ok('task.delete', { taskId: task.id });
    expect(listTaskEvents(h.store.db, task.id)).toEqual([]);
});

test('upgrade from the previous schema preserves existing data and adds an empty indexed journal', () => {
    const path = join(tempDir(), 'upgrade.sqlite');
    const previous = openDatabase(
        path,
        MIGRATIONS.filter(migration => migration.version < 73)
    );
    previous.run('CREATE TABLE migration_probe (value TEXT)');
    previous.run("INSERT INTO migration_probe VALUES ('kept')");
    previous.close();
    const upgraded = openDatabase(path);
    try {
        expect(upgraded.query('SELECT * FROM migration_probe').all()).toEqual([{ value: 'kept' }]);
        expect(upgraded.query('SELECT * FROM task_events').all()).toEqual([]);
        expect(upgraded.query('PRAGMA index_list(task_events)').all()).toContainEqual(
            expect.objectContaining({ name: 'task_events_task_time' })
        );
        expect(() =>
            insertTaskEvent(upgraded, {
                id: 'missing',
                taskId: 'missing',
                actor: { kind: 'user' },
                kind: 'created',
                createdAt: 1,
            })
        ).toThrow();
    } finally {
        upgraded.close();
    }
});

test('deletion records parent, dependency and label cascades on surviving tasks', () => {
    const { project, create } = setup();
    const label = h.ok('task.label.create', { projectId: project.id, name: 'Feature' }).label;
    const parent = create('Parent');
    const child = create('Child', { parentId: parent.id, dependsOn: [parent.id], labelIds: [label.id] });
    h.ok('task.delete', { taskId: parent.id });
    expect(listTaskEvents(h.store.db, child.id).slice(1)).toMatchObject([
        { kind: 'edited', field: 'parent', from: parent.key },
        { kind: 'edited', field: 'dependencies', from: parent.key },
    ]);
    h.ok('task.label.delete', { labelId: label.id });
    expect(listTaskEvents(h.store.db, child.id).at(-1)).toMatchObject({
        kind: 'edited',
        field: 'labels',
        from: 'Feature',
        actor: { kind: 'user' },
    });
});

test('committed task history survives closing and reopening an independent database connection', () => {
    const { create } = setup();
    const task = create('Ship');
    h.ok('task.update', { taskId: task.id, priority: 'high' });
    const expected = listTaskEvents(h.store.db, task.id);
    const path = join(h.config.dataDir, 'clowdy.db');
    const first = openDatabase(path);
    try {
        expect(listTaskEvents(first, task.id)).toEqual(expected);
    } finally {
        first.close();
    }
    const reopened = openDatabase(path);
    try {
        expect(listTaskEvents(reopened, task.id)).toEqual(expected);
    } finally {
        reopened.close();
    }
});
