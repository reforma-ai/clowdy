import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_TASK_REFERENCE_PATH } from '@clowdy/protocol';

import { insertWorkspace } from '../src/db/workspaces';
import { referenceFromText, settleReferencePath } from '../src/domain/taskReferences';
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
