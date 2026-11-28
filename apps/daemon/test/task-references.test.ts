import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { getTask, upsertTask } from '../src/db/tasks';
import { projectSnapshot } from '../src/domain/snapshots';
import { settleReferencePath } from '../src/domain/taskReferences';
import { taskMessage } from '../src/runs/prompts';
import { cleanTempDirs, startHarness, tempDir } from './helpers';

import type { Project, Task } from '@clowdy/protocol';
import type { Harness } from './helpers';

afterAll(cleanTempDirs);

let h: Harness;

beforeEach(async () => {
    h = await startHarness();
});

afterEach(async () => {
    await h.stop();
});

/** A space of one folder, and the task commands over it. */
function setup() {
    const opened = h.openRepo();
    const entity = projectSnapshot(h.store, opened.id).project;
    const [folder] = entity.folders;
    const create = (extra: Record<string, unknown> = {}): Task =>
        h.ok('task.create', { projectId: opened.id, title: 'Task', ...extra }).task;
    const update = (taskId: string, extra: Record<string, unknown>) => h.send('task.update', { taskId, ...extra });
    const get = (taskId: string): Task => getTask(h.store.db, taskId)!;

    return { project: entity, folder: folder!, create, update, get };
}

const failure = (result: ReturnType<Harness['send']>) => {
    if (result.ok) {
        throw new Error('expected a failure');
    }

    return result.error;
};

describe('settling the path of a reference', () => {
    test('uses forward slashes, drops ./ and settles .., and keeps the slash that marks a folder', () => {
        expect(settleReferencePath('.briefback\\x\\plan.md')).toBe('.briefback/x/plan.md');
        expect(settleReferencePath('./a//b/./c.md')).toBe('a/b/c.md');
        expect(settleReferencePath('a/b/../c.md')).toBe('a/c.md');
        expect(settleReferencePath('/a/b/')).toBe('a/b/');
        expect(settleReferencePath('  docs/  ')).toBe('docs/');
    });

    test('refuses a path that leaves its folder and one that names the folder itself', () => {
        expect(() => settleReferencePath('../a.md')).toThrow(/leaves its folder/);
        expect(() => settleReferencePath('a/../../b.md')).toThrow(/leaves its folder/);
        expect(() => settleReferencePath('.')).toThrow(/not the folder itself/);
        expect(() => settleReferencePath('/')).toThrow(/not the folder itself/);
        expect(() => settleReferencePath('a/..')).toThrow(/not the folder itself/);
    });
});

describe('task.create and task.update with references', () => {
    test('a task made with references keeps them in order, settled, in the answer, the event, the snapshot and the database', () => {
        const { project, folder, create, get } = setup();
        const cursor = h.store.headCursor();
        const task = create({
            references: [
                { folderId: folder.id, path: '.briefback\\a\\plan.md' },
                { folderId: folder.id, path: 'src/' },
            ],
        });
        const expected = [
            { folderId: folder.id, path: '.briefback/a/plan.md' },
            { folderId: folder.id, path: 'src/' },
        ];

        expect(task.references).toEqual(expected);
        expect(get(task.id).references).toEqual(expected);
        expect(
            projectSnapshot(h.store, project.id).tasks.find(candidate => candidate.id === task.id)?.references
        ).toEqual(expected);
        expect(h.events(cursor).map(event => event.data)).toEqual([
            { type: 'task.upserted', task: expect.objectContaining({ id: task.id, references: expected }) },
        ]);
    });

    test('a task with none carries no references at all, not an empty list', () => {
        const { create, get } = setup();
        const task = create({ references: [] });

        expect(task).not.toHaveProperty('references');
        expect(get(task.id)).not.toHaveProperty('references');
    });

    test('update replaces the whole list, an empty list takes them all off, and leaving the field out keeps them', () => {
        const { folder, create, update, get } = setup();
        const task = create({ references: [{ folderId: folder.id, path: 'a.md' }] });

        expect(
            update(task.id, {
                references: [
                    { folderId: folder.id, path: 'b.md' },
                    { folderId: folder.id, path: 'c/' },
                ],
            }).ok
        ).toBe(true);
        expect(get(task.id).references).toEqual([
            { folderId: folder.id, path: 'b.md' },
            { folderId: folder.id, path: 'c/' },
        ]);

        expect(update(task.id, { title: 'Renamed' }).ok).toBe(true);
        expect(get(task.id).references).toHaveLength(2);

        expect(update(task.id, { references: [] }).ok).toBe(true);
        expect(get(task.id)).not.toHaveProperty('references');
    });

    test('a repeated reference is kept once, and the same list again changes nothing and announces nothing', () => {
        const { folder, create, update, get } = setup();
        const task = create({
            references: [
                { folderId: folder.id, path: 'a.md' },
                { folderId: folder.id, path: './a.md' },
            ],
        });

        expect(task.references).toEqual([{ folderId: folder.id, path: 'a.md' }]);

        const before = get(task.id);
        const cursor = h.store.headCursor();

        expect(update(task.id, { references: [{ folderId: folder.id, path: 'a.md' }] }).ok).toBe(true);
        expect(get(task.id).updatedAt).toBe(before.updatedAt);
        expect(h.events(cursor)).toEqual([]);
    });

    test('a folder of another space, a path that leaves its folder, an empty path and too many are refused, and the task stays as it was', () => {
        const { folder, create, update, get } = setup();
        const task = create({ references: [{ folderId: folder.id, path: 'a.md' }] });
        const refused = (references: unknown) => failure(update(task.id, { references }));

        expect(refused([{ folderId: 'fld_elsewhere', path: 'a.md' }])).toMatchObject({
            code: 'invalid',
            message: expect.stringContaining('is not a folder of this space'),
        });
        expect(refused([{ folderId: folder.id, path: '../outside.md' }])).toMatchObject({
            code: 'invalid',
            message: expect.stringContaining('leaves its folder'),
        });
        expect(refused([{ folderId: folder.id, path: '.' }])).toMatchObject({ code: 'invalid' });
        expect(refused([{ folderId: folder.id, path: '' }])).toMatchObject({ code: 'invalid' });
        expect(get(task.id).references).toEqual([{ folderId: folder.id, path: 'a.md' }]);
    });

    test('a task made with a bad reference is not made', () => {
        const { project, folder } = setup();
        const before = projectSnapshot(h.store, project.id).tasks.length;
        const result = h.send('task.create', {
            projectId: project.id,
            title: 'Bad',
            references: [{ folderId: folder.id, path: '../x' }],
        });

        expect(failure(result)).toMatchObject({ code: 'invalid' });
        expect(projectSnapshot(h.store, project.id).tasks).toHaveLength(before);
    });

    test('a reference to a folder that has left the space stays, and the other references can still be taken off', () => {
        const { folder, create, update, get } = setup();
        const task = create({ references: [{ folderId: folder.id, path: 'a.md' }] });
        const gone = { folderId: 'fld_gone', path: 'old/plan.md' };

        // The folder was removed from the space after the reference was made: stored directly, as an older state of the space would have left it.
        upsertTask(h.store.db, { ...get(task.id), references: [gone, { folderId: folder.id, path: 'a.md' }] });

        expect(update(task.id, { references: [gone] }).ok).toBe(true);
        expect(get(task.id).references).toEqual([gone]);
        // Only what the task held may name it: a new reference to the gone folder is refused.
        expect(
            failure(update(task.id, { references: [gone, { folderId: 'fld_gone', path: 'new.md' }] }))
        ).toMatchObject({
            code: 'invalid',
        });
        expect(update(task.id, { references: [] }).ok).toBe(true);
        expect(get(task.id)).not.toHaveProperty('references');
    });

    test('a space of two folders keeps each reference with its folder', () => {
        const parent = tempDir();

        for (const name of ['web', 'api']) {
            mkdirSync(join(parent, name));
        }

        const { project } = h.ok('project.add', {
            name: 'Shop',
            folders: [join(parent, 'web'), join(parent, 'api')],
        }) as {
            project: Project;
        };
        const [web, api] = project.folders;
        const task = h.ok('task.create', {
            projectId: project.id,
            title: 'Both',
            references: [
                { folderId: api!.id, path: 'schema.md' },
                { folderId: web!.id, path: 'schema.md' },
            ],
        }).task as Task;

        expect(task.references).toEqual([
            { folderId: api!.id, path: 'schema.md' },
            { folderId: web!.id, path: 'schema.md' },
        ]);
    });
});

describe('the message of a task that is started', () => {
    test('lists the references after the description, the main folder bare and another folder by its full path', () => {
        const task = {
            key: 'CAR-3',
            title: 'Fix the footer',
            description: 'Use the new style',
            references: [
                { folderId: 'fld_web', path: '.briefback/footer/plan.md' },
                { folderId: 'fld_api', path: 'docs/' },
            ],
        } as Task;

        expect(
            taskMessage(task, [
                { id: 'fld_web', path: '/work/web' },
                { id: 'fld_api', path: '/work/api' },
            ])
        ).toBe(
            [
                'Complete task CAR-3: Fix the footer',
                'Description:\nUse the new style',
                'References (read them before you start):\n- .briefback/footer/plan.md\n- /work/api/docs/',
                'This chat is bound to CAR-3; read it with `clowdy task get CAR-3`, do the work, and finish with a short report.',
            ].join('\n\n')
        );
    });
});
