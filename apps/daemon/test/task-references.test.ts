import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_TASK_OUTPUT_TITLE, MAX_TASK_OUTPUT_URL, MAX_TASK_REFERENCE_PATH } from '@clowdy/protocol';

import { getTask, upsertTask } from '../src/db/tasks';
import { insertWorkspace } from '../src/db/workspaces';
import { projectSnapshot } from '../src/domain/snapshots';
import { checkReferences, referenceFromText, settleReferencePath, spellReference } from '../src/domain/taskReferences';
import { newId } from '../src/ids';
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

    test('a path that ends in . or .. names a folder, so the slash that marks it stays', () => {
        expect(settleReferencePath('docs/.')).toBe('docs/');
        expect(settleReferencePath('a/b/..')).toBe('a/');
        expect(settleReferencePath('a/b/../c.md')).toBe('a/c.md');
    });

    test('refuses a path longer than a command may carry, so the person can still send the list back', () => {
        expect(settleReferencePath('a'.repeat(MAX_TASK_REFERENCE_PATH))).toHaveLength(MAX_TASK_REFERENCE_PATH);
        expect(() => settleReferencePath('a'.repeat(MAX_TASK_REFERENCE_PATH + 1))).toThrow(/at most 1000 characters/);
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
        expect(
            h
                .events(cursor)
                .filter(event => event.data.type !== 'task.event.added')
                .map(event => event.data)
        ).toEqual([{ type: 'task.upserted', task: expect.objectContaining({ id: task.id, references: expected }) }]);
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

    test('a reference the task holds is found once its path is settled, so a spelling of it that is not settled still passes', () => {
        const { folder, create, update, get } = setup();
        const task = create();
        const gone = { folderId: 'fld_gone', path: 'old/plan.md' };

        upsertTask(h.store.db, { ...get(task.id), references: [gone] });

        expect(
            update(task.id, {
                references: [
                    { folderId: 'fld_gone', path: './old\\plan.md' },
                    { folderId: folder.id, path: 'a.md' },
                ],
            }).ok
        ).toBe(true);
        expect(get(task.id).references).toEqual([gone, { folderId: folder.id, path: 'a.md' }]);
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

describe('URL references', () => {
    const pr = 'https://github.com/acme/app/pull/12';

    test('are kept with files in order, and a file given with its kind is stored as one without', () => {
        const { folder, create, get } = setup();
        const task = create({
            references: [
                { kind: 'url', url: ` ${pr} `, title: ' Fix the cache ' },
                { kind: 'file', folderId: folder.id, path: './a.md' },
                { folderId: folder.id, path: 'a.md' },
            ],
        });

        expect(get(task.id).references).toStrictEqual([
            { kind: 'url', url: pr, title: 'Fix the cache' },
            { folderId: folder.id, path: 'a.md' },
        ]);
    });

    test('one address is kept once in its place, a repeat only changes the title, and the same list changes nothing', () => {
        const { create, update, get } = setup();
        const other = { kind: 'url', url: 'https://example.com/' };
        const task = create({ references: [{ kind: 'url', url: pr }, other] });
        const references = [
            { kind: 'url', url: pr },
            other,
            { kind: 'url', url: pr.replace('github.com', 'GitHub.com:443'), title: 'Fix' },
        ];

        expect(update(task.id, { references }).ok).toBe(true);
        expect(get(task.id).references as unknown).toEqual([{ kind: 'url', url: pr, title: 'Fix' }, other]);

        const cursor = h.store.headCursor();

        expect(update(task.id, { references: [{ kind: 'url', url: pr, title: 'Fix' }, other] }).ok).toBe(true);
        expect(h.events(cursor)).toEqual([]);
    });

    test('the domain refuses unsafe and overlong ones itself, the URL measured as it is stored', () => {
        const { project } = setup();
        const check = (url: string, title?: string) => () => checkReferences(project, [{ kind: 'url', url, title }]);

        for (const url of ['javascript:alert(1)', 'ftp://example.com/a', 'https://me:secret@example.com/', 'nope']) {
            expect(check(url)).toThrow(/must use http or https without credentials/);
        }

        expect(check(`https://example.com/${'é'.repeat(MAX_TASK_OUTPUT_URL / 4)}`)).toThrow(/at most 2048 characters/);
        expect(check(pr, 'x'.repeat(MAX_TASK_OUTPUT_TITLE + 1))).toThrow(/at most 200 characters/);
        expect(check(pr, '  ')()).toStrictEqual([{ kind: 'url', url: pr }]);
    });

    test('are written bare or as a Markdown link, and read back from what was written', () => {
        const { project } = setup();
        const read = (text: string) => referenceFromText(h.store, project, text);

        for (const text of [pr, `[Fix [the] cache, (again)](${pr})`, '[Wiki](https://example.com/a_(b))']) {
            expect(spellReference(project.folders, read(text))).toBe(text);
        }

        expect(read(`[](${pr})`)).toEqual({ kind: 'url', url: pr });
        expect(() => read('ftp://example.com/a')).toThrow(/must use http or https/);
        // Not a link to a URL, so a file of that name.
        expect(read('[slug](a).md')).toMatchObject({ path: '[slug](a).md' });
    });
});

describe('reading a reference from the text a model wrote', () => {
    /** A space that is not on the disk: the folders are only paths, as one opened on another machine has them. */
    const space = (...folders: { id: string; path: string }[]) => ({ id: 'prj_text', folders }) as unknown as Project;
    const read = (project: Project, text: string) => referenceFromText(h.store, project, text);

    test('a full path that only shares a string prefix with a folder is not in it, and a folder itself is not a reference', () => {
        const project = space({ id: 'fld_web', path: '/work/web' });

        expect(read(project, '/work/web/src/a.md')).toEqual({ folderId: 'fld_web', path: 'src/a.md' });
        expect(read(project, '/work/web/src/')).toEqual({ folderId: 'fld_web', path: 'src/' });
        expect(() => read(project, '/work/web-old/a.md')).toThrow(/is not in a folder of this space/);
        expect(() => read(project, '/work/web')).toThrow(/not the folder itself/);
        expect(() => read(project, '/work/web/')).toThrow(/not the folder itself/);
    });

    test('a path on a drive reads with backslashes and without regard to the case of the drive or the names', () => {
        const project = space({ id: 'fld_web', path: 'C:\\Work\\Web\\' }, { id: 'fld_data', path: 'D:\\data' });

        expect(read(project, 'c:\\work\\web\\src\\a.md')).toEqual({ folderId: 'fld_web', path: 'src/a.md' });
        expect(read(project, 'C:/Work/Web/docs\\')).toEqual({ folderId: 'fld_web', path: 'docs/' });
        expect(read(project, 'd:/DATA/x.md')).toEqual({ folderId: 'fld_data', path: 'x.md' });
        expect(() => read(project, 'C:\\Work\\Web-old\\a.md')).toThrow(/is not in a folder of this space/);
        expect(() => read(project, 'c:/work/web/')).toThrow(/not the folder itself/);
    });

    test('a path that reaches a folder through a link, or as /var for /private/var, is in that folder', () => {
        const parent = tempDir();
        const real = join(parent, 'real');

        mkdirSync(real);
        symlinkSync(real, join(parent, 'link'));

        const { project } = h.ok('project.add', { name: 'Linked', folders: [real] }) as { project: Project };
        const [folder] = project.folders;

        expect(read(project, join(parent, 'link', 'docs', 'a.md'))).toEqual({
            folderId: folder!.id,
            path: 'docs/a.md',
        });
        // A file that is not there yet, and a folder, in the way the shell wrote the place.
        expect(read(project, `${join(parent, 'link', 'new')}/`)).toEqual({ folderId: folder!.id, path: 'new/' });
        expect(read(project, join(parent, 'real', 'a.md'))).toEqual({ folderId: folder!.id, path: 'a.md' });
        expect(() => read(project, join(parent, 'link'))).toThrow(/not the folder itself/);
    });

    test('a path in a worktree names its folder, the innermost root wins, and a worktree of a folder that left the space names nothing', () => {
        const parent = tempDir();

        for (const name of ['web', 'api', 'tree/api']) {
            mkdirSync(join(parent, name), { recursive: true });
        }

        const { project } = h.ok('project.add', {
            name: 'Shop',
            folders: [join(parent, 'web'), join(parent, 'tree', 'api')],
        }) as { project: Project };
        const [web, api] = project.folders;
        const worktree = (folderId: string, path: string) =>
            insertWorkspace(h.store.db, {
                id: newId('wks'),
                projectId: project.id,
                folderId,
                path,
                base: 'main',
                managed: true,
                ready: true,
                createdAt: Date.now(),
            });

        // The checkout of web lies around the folder api: a path in api is in api, a path elsewhere in the checkout is in web.
        worktree(web!.id, join(parent, 'tree'));
        worktree('fld_gone', join(parent, 'elsewhere'));

        expect(read(project, join(parent, 'tree', 'api', 'x.md'))).toEqual({ folderId: api!.id, path: 'x.md' });
        expect(read(project, join(parent, 'tree', 'y.md'))).toEqual({ folderId: web!.id, path: 'y.md' });
        expect(() => read(project, join(parent, 'elsewhere', 'z.md'))).toThrow(/is not in a folder of this space/);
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

        const message = taskMessage(task, [
            { id: 'fld_web', path: '/work/web' },
            { id: 'fld_api', path: '/work/api' },
        ]);
        const order = [
            'Fix the footer',
            'Use the new style',
            '- .briefback/footer/plan.md',
            '`clowdy task get CAR-3`',
        ].map(part => message.indexOf(part));

        // The title, the description, the references and the binding note, in that order; the main folder's path is bare, the other folder's is whole.
        expect(order).not.toContain(-1);
        expect(order).toEqual([...order].sort((a, b) => a - b));
        expect(message).toContain('CAR-3');
        expect(message).toContain('- .briefback/footer/plan.md\n- /work/api/docs/');
    });
});
