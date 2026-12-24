import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { BLOCKED_LABEL, BLOCKED_LABEL_COLOR, TASK_LABEL_COLORS } from '@clowdy/protocol';

import { listLabels } from '../src/db/taskLabels';
import { projectSnapshot } from '../src/domain/snapshots';
import { isTaskBlocked } from '../src/domain/taskLabels';
import { cleanTempDirs, startHarness } from './helpers';

import type { Task, TaskLabel } from '@clowdy/protocol';
import type { Harness } from './helpers';

afterAll(cleanTempDirs);

let h: Harness;

beforeEach(async () => {
    h = await startHarness();
});

afterEach(async () => {
    await h.stop();
});

const failure = (result: ReturnType<Harness['send']>) => {
    if (result.ok) {
        throw new Error('expected a failure');
    }

    return result.error;
};

const rows = (table: string) => (h.store.db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

function setup() {
    const project = h.openRepo();
    const labels = () => listLabels(h.store.db, project.id);
    const label = (name: string) => labels().find(candidate => candidate.name === name) as TaskLabel;
    const make = (name: string, color?: string): TaskLabel =>
        h.ok('task.label.create', { projectId: project.id, name, ...(color && { color }) }).label;
    const create = (title: string, extra: Record<string, unknown> = {}): Task =>
        h.ok('task.create', { projectId: project.id, title, ...extra }).task;
    const get = (taskId: string): Task => projectSnapshot(h.store, project.id).tasks.find(task => task.id === taskId)!;

    return { project, labels, label, make, create, get };
}

describe('the Blocked label', () => {
    test('every project has it from the start, with its own color, and the project snapshot lists it', () => {
        const { project, labels } = setup();

        expect(labels()).toEqual([
            {
                id: expect.stringMatching(/^lbl_/),
                projectId: project.id,
                name: BLOCKED_LABEL,
                color: BLOCKED_LABEL_COLOR,
            },
        ]);
        expect(projectSnapshot(h.store, project.id).labels).toEqual(labels());
        expect(listLabels(h.store.db, h.personal.id).map(label => label.name)).toEqual([BLOCKED_LABEL]);
    });

    test('making a project publishes only the project, since the snapshot carries its labels', () => {
        const cursor = h.store.headCursor();
        const project = h.openRepo('second');

        expect(h.events(cursor).map(event => event.data.type)).toEqual(['project.upserted']);
        expect(projectSnapshot(h.store, project.id).labels.map(label => label.name)).toEqual([BLOCKED_LABEL]);
    });

    test('the person can recolor it, and cannot rename or delete it', () => {
        const { label, labels } = setup();
        const blocked = label(BLOCKED_LABEL);

        expect(h.ok('task.label.update', { labelId: blocked.id, color: '#112233' }).label).toEqual({
            ...blocked,
            color: '#112233',
        });
        expect(failure(h.send('task.label.update', { labelId: blocked.id, name: 'Waiting' })).message).toContain(
            'cannot be renamed'
        );
        expect(failure(h.send('task.label.delete', { labelId: blocked.id })).message).toContain('cannot be deleted');
        expect(labels()).toEqual([{ ...blocked, color: '#112233' }]);
    });

    test('a rename that only changes the case of its own name is the same name, and leaves it as it was', () => {
        const { label } = setup();
        const blocked = label(BLOCKED_LABEL);
        const cursor = h.store.headCursor();

        expect(h.ok('task.label.update', { labelId: blocked.id, name: 'BLOCKED' }).label).toEqual(blocked);
        expect(h.events(cursor)).toEqual([]);
    });

    test('a task is blocked while it carries the label, whatever the color or the id of that label is', () => {
        const { label, create } = setup();
        const task = create('Pick a vendor');

        expect(isTaskBlocked(h.store, task)).toBe(false);

        h.ok('task.label.update', { labelId: label(BLOCKED_LABEL).id, color: '#00ff00' });

        const blocked = h.ok('task.update', { taskId: task.id, labelIds: [label(BLOCKED_LABEL).id] }).task;

        expect(isTaskBlocked(h.store, blocked)).toBe(true);
        expect(isTaskBlocked(h.store, h.ok('task.update', { taskId: task.id, labelIds: [] }).task)).toBe(false);
    });
});

describe('task.label.create', () => {
    test('makes a label with a trimmed name, answers it and announces it', () => {
        const { project, make } = setup();
        const cursor = h.store.headCursor();
        const label = make('  Needs design  ', '#ABCDEF');

        expect(label).toEqual({
            id: expect.stringMatching(/^lbl_/),
            projectId: project.id,
            name: 'Needs design',
            color: '#abcdef',
        });
        expect(
            h
                .events(cursor)
                .filter(event => event.data.type !== 'task.event.added')
                .map(event => event.data)
        ).toEqual([{ type: 'task.label.upserted', label }]);
        expect(h.events(cursor)[0].projectId).toBe(project.id);
    });

    test('without a color, labels take the colors of the palette in turn and never the red of Blocked', () => {
        const { make } = setup();
        const colors = TASK_LABEL_COLORS.map((_color, index) => make(`Label ${index}`).color);

        expect(colors).toEqual([...TASK_LABEL_COLORS]);
        expect(colors).not.toContain(BLOCKED_LABEL_COLOR);
        expect(make('One more').color).toBe(TASK_LABEL_COLORS[0]);
    });

    test('a name is unique in the project ignoring case, and another project may use it', () => {
        const { project, make, label } = setup();
        const bug = make('Bug');

        expect(failure(h.send('task.label.create', { projectId: project.id, name: 'bug' })).message).toContain('Bug');
        expect(failure(h.send('task.label.create', { projectId: project.id, name: ' BUG ' })).code).toBe('invalid');
        expect(failure(h.send('task.label.create', { projectId: project.id, name: 'blocked' })).code).toBe('invalid');
        expect(make('Ошибка').name).toBe('Ошибка');
        expect(failure(h.send('task.label.create', { projectId: project.id, name: 'ОШИБКА' })).code).toBe('invalid');
        expect(label('Bug')).toEqual(bug);
        expect(h.ok('task.label.create', { projectId: h.personal.id, name: 'Bug' }).label.projectId).toBe(
            h.personal.id
        );
    });

    test('refuses an empty name, a long one, a bad color and a project that is not there', () => {
        const { project, labels } = setup();

        expect(failure(h.send('task.label.create', { projectId: project.id, name: '   ' })).code).toBe('invalid');
        expect(failure(h.send('task.label.create', { projectId: project.id, name: 'x'.repeat(51) })).code).toBe(
            'invalid'
        );
        expect(failure(h.send('task.label.create', { projectId: project.id, name: 'Bug', color: 'red' })).code).toBe(
            'invalid'
        );
        expect(failure(h.send('task.label.create', { projectId: 'prj_missing', name: 'Bug' })).code).toBe('not_found');
        expect(labels().map(label => label.name)).toEqual([BLOCKED_LABEL]);
    });
});

describe('task.label.update', () => {
    test('renames and recolors a label, announces it once, and keeps the tasks that carry it', () => {
        const { make, create, get } = setup();
        const bug = make('Bug', '#112233');
        const task = create('Fix it', { labelIds: [bug.id] });
        const cursor = h.store.headCursor();
        const renamed = h.ok('task.label.update', { labelId: bug.id, name: ' Defect ', color: '#445566' }).label;

        expect(renamed).toEqual({ ...bug, name: 'Defect', color: '#445566' });
        expect(
            h
                .events(cursor)
                .filter(event => event.data.type !== 'task.event.added')
                .map(event => event.data)
        ).toEqual([{ type: 'task.label.upserted', label: renamed }]);
        expect(get(task.id).labelIds).toEqual([bug.id]);
    });

    test('a name another label has, in any case, is refused, and a label may take the case of its own name', () => {
        const { make } = setup();
        const bug = make('Bug');

        make('Design');

        expect(failure(h.send('task.label.update', { labelId: bug.id, name: 'DESIGN' })).code).toBe('invalid');
        expect(h.ok('task.label.update', { labelId: bug.id, name: 'BUG' }).label.name).toBe('BUG');
    });

    test('setting what is set publishes nothing, and a label that is not there is not found', () => {
        const { make } = setup();
        const bug = make('Bug', '#112233');
        const cursor = h.store.headCursor();

        expect(h.ok('task.label.update', { labelId: bug.id, name: 'Bug', color: '#112233' }).label).toEqual(bug);
        expect(h.events(cursor)).toEqual([]);
        expect(failure(h.send('task.label.update', { labelId: 'lbl_missing', color: '#112233' })).code).toBe(
            'not_found'
        );
    });
});

describe('task.label.delete', () => {
    test('takes the label off every task that carried it, each announced, then announces the deletion; other labels stay', () => {
        const { make, create, get, labels } = setup();
        const [bug, design] = [make('Bug'), make('Design')];
        const first = create('First', { labelIds: [bug.id, design.id] });
        const second = create('Second', { labelIds: [bug.id] });
        const third = create('Third', { labelIds: [design.id] });
        const before = get(first.id).updatedAt;
        const cursor = h.store.headCursor();

        expect(h.ok('task.label.delete', { labelId: bug.id })).toEqual({ labelId: bug.id });

        expect(get(first.id).labelIds).toEqual([design.id]);
        expect(get(second.id)).not.toHaveProperty('labelIds');
        expect(get(third.id).labelIds).toEqual([design.id]);
        expect(get(first.id).updatedAt).toBeGreaterThanOrEqual(before);
        expect(labels().map(label => label.name)).toEqual([BLOCKED_LABEL, 'Design']);
        expect(
            h
                .events(cursor)
                .filter(event => event.data.type !== 'task.event.added')
                .map(event => event.data)
        ).toEqual([
            { type: 'task.upserted', task: expect.objectContaining({ id: first.id, labelIds: [design.id] }) },
            { type: 'task.upserted', task: expect.not.objectContaining({ labelIds: expect.anything() }) },
            { type: 'task.label.deleted', labelId: bug.id },
        ]);
        expect(rows('task_label_links')).toBe(2);
    });

    test('an archived task loses it too, and a label that is not there is not found', () => {
        const { make, create, get } = setup();
        const bug = make('Bug');
        const task = create('Old', { labelIds: [bug.id] });

        h.ok('task.update', {
            taskId: task.id,
            statusId: h.statuses(task.projectId).find(s => s.category === 'done')!.id,
        });
        h.ok('task.archive', { taskId: task.id });
        h.ok('task.label.delete', { labelId: bug.id });

        expect(h.ok('task.unarchive', { taskId: task.id }).task).not.toHaveProperty('labelIds');
        expect(get(task.id)).not.toHaveProperty('labelIds');
        expect(failure(h.send('task.label.delete', { labelId: bug.id })).code).toBe('not_found');
    });
});

describe('labels on a task', () => {
    test('a task has none by default and carries what it was made with, in the order given, once each', () => {
        const { make, create, get } = setup();
        const [bug, design] = [make('Bug'), make('Design')];
        const plain = create('Plain');
        const made = create('Labeled', { labelIds: [design.id, bug.id, design.id] });

        expect(plain).not.toHaveProperty('labelIds');
        expect(made.labelIds).toEqual([design.id, bug.id]);
        expect(get(made.id).labelIds).toEqual([design.id, bug.id]);
    });

    test('task.update puts on the whole list it is given, and [] takes them all off', () => {
        const { make, create, get } = setup();
        const [bug, design] = [make('Bug'), make('Design')];
        const task = create('Task', { labelIds: [bug.id] });
        const cursor = h.store.headCursor();

        expect(h.ok('task.update', { taskId: task.id, labelIds: [design.id, bug.id] }).task.labelIds).toEqual([
            design.id,
            bug.id,
        ]);
        expect(
            h
                .events(cursor)
                .filter(event => event.data.type !== 'task.event.added')
                .map(event => event.data)
        ).toEqual([
            { type: 'task.upserted', task: expect.objectContaining({ id: task.id, labelIds: [design.id, bug.id] }) },
        ]);
        expect(h.ok('task.update', { taskId: task.id, labelIds: [] }).task).not.toHaveProperty('labelIds');
        expect(get(task.id)).not.toHaveProperty('labelIds');
        expect(rows('task_label_links')).toBe(0);
    });

    test('the same list publishes nothing, and an update of something else leaves the labels alone', () => {
        const { make, create } = setup();
        const bug = make('Bug');
        const task = create('Task', { labelIds: [bug.id] });
        const cursor = h.store.headCursor();

        h.ok('task.update', { taskId: task.id, labelIds: [bug.id] });
        expect(h.events(cursor)).toEqual([]);
        expect(h.ok('task.update', { taskId: task.id, title: 'Renamed' }).task.labelIds).toEqual([bug.id]);
    });

    test('a label of another project or one that is not there is refused, and nothing changes', () => {
        const { project, make, create, get } = setup();
        const bug = make('Bug');
        const task = create('Task', { labelIds: [bug.id] });
        const foreign = h.ok('task.label.create', { projectId: h.personal.id, name: 'Foreign' }).label;

        expect(failure(h.send('task.update', { taskId: task.id, labelIds: [foreign.id] })).code).toBe('invalid');
        expect(failure(h.send('task.update', { taskId: task.id, labelIds: ['lbl_missing'] })).code).toBe('invalid');
        expect(failure(h.send('task.create', { projectId: project.id, title: 'X', labelIds: [foreign.id] })).code).toBe(
            'invalid'
        );
        expect(get(task.id).labelIds).toEqual([bug.id]);
    });

    test('closing or archiving the task keeps its labels, and deleting the task removes its links', () => {
        const { make, create, get } = setup();
        const bug = make('Bug');
        const task = create('Task', { labelIds: [bug.id] });
        const done = h.statuses(task.projectId).find(status => status.category === 'done')!;

        expect(h.ok('task.update', { taskId: task.id, statusId: done.id }).task.labelIds).toEqual([bug.id]);
        expect(h.ok('task.archive', { taskId: task.id }).task.labelIds).toEqual([bug.id]);
        expect(h.ok('task.unarchive', { taskId: task.id }).task.labelIds).toEqual([bug.id]);
        expect(get(task.id).labelIds).toEqual([bug.id]);

        h.ok('task.delete', { taskId: task.id });
        expect(rows('task_label_links')).toBe(0);
    });

    test('deleting the project removes its labels', () => {
        const { project, make, create } = setup();

        create('Task', { labelIds: [make('Bug').id] });
        h.ok('project.delete', { projectId: project.id });

        expect(rows('task_labels')).toBe(1);
        expect(rows('task_label_links')).toBe(0);
    });
});
