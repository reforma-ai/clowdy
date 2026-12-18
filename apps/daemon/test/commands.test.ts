import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LOCAL_TASK_ASSIGNEE_ID } from '@clowdy/protocol';

import { getTask } from '../src/db/tasks';
import { cleanTempDirs, git, Harness, makeRepo, startHarness, tempDir } from './helpers';

import type { ProjectSnapshot, TaskDetail } from '@clowdy/protocol';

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

describe('a repeated request id', () => {
    test('a repeated requestId returns the first result without acting twice', () => {
        const { id } = h.openRepo();
        const first = h.send('chat.create', { requestId: 'req-idempotent-1', projectId: id, title: 'Once' });
        const second = h.send('chat.create', { requestId: 'req-idempotent-1', projectId: id, title: 'Twice' });

        expect(second).toEqual(first);
        expect((h.store.db.query('SELECT COUNT(*) AS n FROM chats').get() as { n: number }).n).toBe(1);
        expect(h.events().filter(event => event.data.type === 'chat.upserted')).toHaveLength(1);
    });

    test('a failed command is remembered too, and leaves no effects', () => {
        const { id } = h.openRepo();
        const bad = { requestId: 'req-failing-0001', projectId: id, title: 'T', dependsOn: ['tsk_missing'] };
        const cursor = h.store.headCursor();
        const first = h.send('task.create', bad);

        expect(failure(first).code).toBe('not_found');
        expect(h.send('task.create', bad)).toEqual(first);
        expect(h.store.headCursor()).toBe(cursor);
        expect((h.store.db.query('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(0);
    });

    test('the result is stored in the commands table', () => {
        const { id } = h.openRepo();

        h.send('chat.create', { requestId: 'req-stored-0001', projectId: id });

        const row = h.store.db.query('SELECT result FROM commands WHERE request_id = ?').get('req-stored-0001') as {
            result: string;
        };

        expect(JSON.parse(row.result)).toMatchObject({ ok: true, requestId: 'req-stored-0001' });
    });
});

describe('projects', () => {
    test('project.add names the project after its main folder, creates default statuses, and answers the same folders with that project', () => {
        const path = realpathSync.native(makeRepo(h.config.projectsDir, 'car-rental'));
        const { project, existing } = h.ok('project.add', { folders: [path] });
        const again = h.ok('project.add', { folders: [path] });

        expect(project).toMatchObject({
            name: 'car-rental',
            taskPrefix: 'CAR',
            settings: {},
            folders: [{ id: expect.stringMatching(/^fld_/), path }],
        });
        expect(existing).toBeUndefined();
        expect(again).toMatchObject({ project: { id: project.id }, existing: true });

        const created = h
            .events()
            .filter(event => event.data.type === 'project.upserted' && event.projectId === project.id);

        expect(created).toHaveLength(1);
        expect(
            (created[0].data as { statuses: { name: string; category: string }[] }).statuses.map(status => [
                status.name,
                status.category,
            ])
        ).toEqual([
            ['To do', 'todo'],
            ['In progress', 'active'],
            ['Review', 'review'],
            ['Done', 'done'],
            ['Canceled', 'canceled'],
        ]);
    });

    test('project.add takes any folder, a repository or not, with an explicit name, and leaves it as it is', () => {
        const repo = makeRepo(h.config.projectsDir, 'named');
        const plain = join(tempDir(), 'plain');

        mkdirSync(plain);
        mkdirSync(join(repo, 'src'));

        expect(h.ok('project.add', { folders: [repo], name: 'Fancy Name' }).project).toMatchObject({
            name: 'Fancy Name',
            taskPrefix: 'FAN',
        });
        expect(h.ok('project.add', { folders: [plain] }).project.name).toBe('plain');
        expect(existsSync(join(plain, '.git'))).toBe(false);
        expect(h.ok('project.add', { folders: [join(repo, 'src')] }).project.name).toBe('src');

        expect(failure(h.send('project.add', { folders: [join(repo, 'missing')] })).code).toBe('invalid');
        expect(failure(h.send('project.add', { folders: ['relative/path'] })).message).toContain('absolute');
    });

    test('project.add keeps the order of several folders, finds the same set in any order, and refuses a folder twice or inside another', () => {
        const web = realpathSync.native(makeRepo(h.config.projectsDir, 'web'));
        const api = realpathSync.native(makeRepo(h.config.projectsDir, 'api'));

        mkdirSync(join(web, 'src'));

        const { project } = h.ok('project.add', { folders: [web, api], name: 'Shop' });

        expect(project.folders.map((folder: { path: string }) => folder.path)).toEqual([web, api]);
        expect(h.ok('project.add', { folders: [api, web] })).toMatchObject({
            project: { id: project.id },
            existing: true,
        });
        // A folder can be in several projects.
        expect(h.ok('project.add', { folders: [web] }).project.id).not.toBe(project.id);

        expect(failure(h.send('project.add', { folders: [web, web] })).message).toContain('twice');
        expect(failure(h.send('project.add', { folders: [web, join(web, 'src')] })).message).toContain('inside');
        expect(failure(h.send('project.add', { folders: [join(web, 'src'), web] })).message).toContain('inside');
    });

    test('project.add without folders makes a kebab-case folder, a main branch, and a first empty commit', () => {
        const { project } = h.ok('project.add', { name: 'My New App!' });
        const path = project.folders[0].path;

        expect(project.folders).toHaveLength(1);
        expect(path).toEndWith(join('projects', 'my-new-app'));
        expect(project.name).toBe('My New App!');
        expect(git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
        expect(git(path, 'rev-list', '--count', 'HEAD')).toBe('1');
        expect(git(path, 'log', '-1', '--format=%s')).toBe('Initial commit');
    });

    test('project.add without folders reuses an empty folder, never touches a non-empty one, and needs a name', () => {
        mkdirSync(join(h.config.projectsDir, 'empty-one'), { recursive: true });
        expect(h.ok('project.add', { name: 'Empty One' }).project.folders[0].path).toEndWith('empty-one');

        const occupied = join(h.config.projectsDir, 'occupied');

        mkdirSync(occupied);
        writeFileSync(join(occupied, 'keep.txt'), 'precious');
        expect(failure(h.send('project.add', { name: 'Occupied' })).code).toBe('conflict');
        expect(readFileSync(join(occupied, 'keep.txt'), 'utf8')).toBe('precious');
        expect(existsSync(join(occupied, '.git'))).toBe(false);

        expect(failure(h.send('project.add', {})).message).toContain('needs a name');
        expect(failure(h.send('project.add', { folders: [] })).message).toContain('needs a name');
    });

    test('project.add and project.update keep the name non-blank', () => {
        expect(failure(h.send('project.add', { name: '   ' })).code).toBe('invalid');
        expect(existsSync(h.config.projectsDir)).toBe(false);

        const { id } = h.openRepo();

        expect(failure(h.send('project.update', { projectId: id, name: '  ' })).code).toBe('invalid');
        expect(
            failure(h.send('project.add', { folders: [makeRepo(h.config.projectsDir, 'unopened')], name: ' ' })).code
        ).toBe('invalid');
    });

    test('project.update renames and merges settings', () => {
        const { id } = h.openRepo();

        h.ok('project.update', { projectId: id, name: 'Renamed', settings: { maxParallelRuns: 2, engine: 'fake' } });

        const { project } = h.ok('project.update', { projectId: id, settings: { targetBranch: 'develop' } });

        expect(project).toMatchObject({
            name: 'Renamed',
            settings: { maxParallelRuns: 2, engine: 'fake', targetBranch: 'develop' },
        });
        expect(failure(h.send('project.update', { projectId: 'prj_nope', name: 'x' })).code).toBe('not_found');
    });
});

describe('chats', () => {
    test('create, rename, set mode', () => {
        const { id } = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: id });

        expect(chat).toMatchObject({ title: 'New chat', mode: 'default' });
        expect(h.ok('chat.rename', { chatId: chat.id, title: '  Booking  ' }).chat.title).toBe('Booking');
        expect(h.ok('chat.setMode', { chatId: chat.id, mode: 'autopilot' }).chat.mode).toBe('autopilot');
        expect(failure(h.send('chat.create', { projectId: 'prj_nope' })).code).toBe('not_found');
        expect(failure(h.send('chat.rename', { chatId: chat.id, title: '   ' })).code).toBe('invalid');
    });
});

describe('tasks', () => {
    const setup = () => {
        const { id } = h.openRepo();

        return {
            projectId: id,
            create: (title: string, extra: Record<string, unknown> = {}) =>
                h.ok('task.create', { projectId: id, title, ...extra }).task,
        };
    };

    test('numbers and keys are per project and start in the todo status', () => {
        const { projectId, create } = setup();
        const other = h.openRepo('other');
        const first = create('First');
        const second = create('Second');
        const foreign = h.ok('task.create', { projectId: other.id, title: 'Foreign' }).task;
        const statuses = h.statuses(projectId);

        expect([first.key, second.key, foreign.key]).toEqual(['REP-1', 'REP-2', 'OTH-1']);
        expect(first.statusId).toBe(statuses.find(status => status.name === 'To do')?.id);
        expect(projectId).toBeTruthy();
    });

    test('task.create validates the status, the chat, and the dependencies', () => {
        const { projectId, create } = setup();
        const other = h.openRepo('other');
        const foreignTask = h.ok('task.create', { projectId: other.id, title: 'Foreign' }).task;
        const foreignChat = h.ok('chat.create', { projectId: other.id }).chat;

        expect(failure(h.send('task.create', { projectId, title: 'x', statusId: 'sts_nope' })).code).toBe('invalid');
        expect(failure(h.send('task.create', { projectId, title: 'x', chatId: foreignChat.id })).code).toBe('invalid');
        expect(failure(h.send('task.create', { projectId, title: 'x', dependsOn: [foreignTask.id] })).code).toBe(
            'invalid'
        );
        expect(create('ok').dependsOn).toEqual([]);
    });

    test('a task title that is only whitespace is refused, on create and on update', () => {
        const { projectId, create } = setup();
        const task = create('Kept');

        expect(failure(h.send('task.create', { projectId, title: '   ' })).code).toBe('invalid');
        expect(failure(h.send('task.update', { taskId: task.id, title: ' \n ' })).code).toBe('invalid');
        expect(h.ok('task.update', { taskId: task.id, title: '  Padded  ' }).task.title).toBe('Padded');
    });

    test('task.create with a chat links them and publishes the link', () => {
        const { projectId, create } = setup();
        const { chat } = h.ok('chat.create', { projectId });
        const task = create('Linked', { chatId: chat.id });

        expect(
            h
                .events()
                .filter(event => event.data.type === 'link.chatTask')
                .map(event => event.data)
        ).toEqual([{ type: 'link.chatTask', link: { chatId: chat.id, taskId: task.id }, present: true }]);
    });

    test('dependency cycles are rejected, including through other tasks and on itself', () => {
        const { create } = setup();
        const a = create('A');
        const b = create('B', { dependsOn: [a.id] });
        const c = create('C', { dependsOn: [b.id] });

        expect(failure(h.send('task.update', { taskId: a.id, dependsOn: [c.id] })).message).toContain('Circular');
        expect(failure(h.send('task.update', { taskId: a.id, dependsOn: [b.id] })).code).toBe('invalid');
        expect(failure(h.send('task.update', { taskId: a.id, dependsOn: [a.id] })).code).toBe('invalid');
        expect(h.ok('task.update', { taskId: c.id, dependsOn: [a.id, b.id] }).task.dependsOn).toEqual([a.id, b.id]);
        expect(h.ok('task.update', { taskId: a.id, title: 'A2' }).task.dependsOn).toEqual([]);
    });

    test('task.update changes fields, validates the status, and publishes only real changes', () => {
        const { projectId, create } = setup();
        const task = create('Old');
        const done = h.statuses(projectId).find(status => status.category === 'done')!.id;
        const cursor = h.store.headCursor();

        expect(
            h.ok('task.update', { taskId: task.id, title: 'New', description: 'Body', statusId: done }).task
        ).toMatchObject({ title: 'New', description: 'Body', statusId: done });
        expect(h.store.headCursor()).toBe(cursor + 1);
        h.ok('task.update', { taskId: task.id, title: 'New' });
        expect(h.store.headCursor()).toBe(cursor + 1);
        expect(failure(h.send('task.update', { taskId: task.id, statusId: 'sts_nope' })).code).toBe('invalid');
        expect(projectId).toBeTruthy();
    });

    test('local task assignment persists, can be cleared, and rejects a foreign member', () => {
        const { projectId } = setup();
        const { task } = h.ok('task.create', { projectId, title: 'Assigned', assigneeUserId: LOCAL_TASK_ASSIGNEE_ID });
        expect(getTask(h.store.db, task.id)?.assigneeUserId).toBe(LOCAL_TASK_ASSIGNEE_ID);
        expect(failure(h.send('task.update', { taskId: task.id, assigneeUserId: 'unknown-user' })).code).toBe(
            'invalid'
        );
        h.ok('task.update', { taskId: task.id, title: 'Renamed' });
        expect(getTask(h.store.db, task.id)?.assigneeUserId).toBe(LOCAL_TASK_ASSIGNEE_ID);
        const updated = h.ok('task.update', { taskId: task.id, assigneeUserId: null }).task;
        expect(updated.assigneeUserId).toBeUndefined();
        expect(getTask(h.store.db, task.id)?.assigneeUserId).toBeUndefined();
    });

    test('task.delete removes the links and the dependency edges, and publishes each removal', () => {
        const { projectId, create } = setup();
        const { chat } = h.ok('chat.create', { projectId });
        const a = create('A', { chatId: chat.id });
        const b = create('B', { dependsOn: [a.id] });
        const cursor = h.store.headCursor();

        h.ok('task.delete', { taskId: a.id });

        const types = h.events(cursor).map(event => event.data);

        expect(types).toEqual([
            { type: 'link.chatTask', link: { chatId: chat.id, taskId: a.id }, present: false },
            { type: 'task.upserted', task: expect.objectContaining({ id: b.id, dependsOn: [] }) },
            { type: 'task.deleted', taskId: a.id },
        ]);
        expect((h.store.db.query('SELECT COUNT(*) AS n FROM chat_task_links').get() as { n: number }).n).toBe(0);
        expect((h.store.db.query('SELECT COUNT(*) AS n FROM task_deps').get() as { n: number }).n).toBe(0);
        expect(failure(h.send('task.delete', { taskId: a.id })).code).toBe('not_found');
    });

    test('the task detail has the task itself, and lists chats, runs and artifacts', async () => {
        const { projectId, create } = setup();
        const { chat } = h.ok('chat.create', { projectId });
        const task = create('Detail', { chatId: chat.id });
        const { runId, chatId } = h.ok('task.start', { taskId: task.id });
        const detail = (await (await h.fetch(`/v1/tasks/${task.id}/detail`)).json()) as TaskDetail;

        // Starting a task opens its own chat next to the one that discussed it.
        expect(detail).toEqual({
            taskId: task.id,
            task: getTask(h.store.db, task.id)!,
            chatIds: [chat.id, chatId],
            runIds: [runId],
            artifacts: [],
            attachments: [],
        });
        expect(detail.task).toMatchObject({ id: task.id, key: task.key, title: 'Detail' });
        expect((await h.fetch('/v1/tasks/tsk_nope/detail')).status).toBe(404);
    });

    test('the task detail reads an archived task, which the project snapshot leaves out', async () => {
        const { projectId, create } = setup();
        const done = h.statuses(projectId).find(status => status.category === 'done')!.id;
        const epic = create('Epic');
        const stage = h.ok('task.create', { projectId, title: 'Stage', parentId: epic.id, statusId: done }).task;

        h.ok('task.update', { taskId: epic.id, statusId: done });
        h.ok('task.archive', { taskId: epic.id });

        const snapshot = (await (await h.fetch(`/v1/projects/${projectId}/snapshot`)).json()) as ProjectSnapshot;
        const detail = (await (await h.fetch(`/v1/tasks/${stage.id}/detail`)).json()) as TaskDetail;

        expect(snapshot.tasks.map(entry => entry.id)).not.toContain(stage.id);
        expect(detail).toEqual({
            taskId: stage.id,
            task: getTask(h.store.db, stage.id)!,
            chatIds: [],
            runIds: [],
            artifacts: [],
            attachments: [],
        });
        expect(detail.task).toMatchObject({ id: stage.id, parentId: epic.id });
        expect(detail.task.archivedAt).toBeGreaterThan(0);
        expect(detail.task.closedAt).toBeGreaterThan(0);
    });

    describe('the task detail by key', () => {
        const byKey = (projectId: string, key: string) =>
            h.fetch(`/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(key)}/detail`);

        test('answers what the detail by id does, for a task on the board and for an archived one', async () => {
            const { projectId, create } = setup();
            const done = h.statuses(projectId).find(status => status.category === 'done')!.id;
            const { chat } = h.ok('chat.create', { projectId });
            const onBoard = create('On the board', { chatId: chat.id });
            const epic = create('Epic');
            const stage = h.ok('task.create', { projectId, title: 'Stage', parentId: epic.id, statusId: done }).task;

            h.ok('task.update', { taskId: epic.id, statusId: done });
            h.ok('task.archive', { taskId: epic.id });

            const board = await byKey(projectId, onBoard.key);
            const archived = await byKey(projectId, stage.key);

            expect(board.status).toBe(200);

            const boardDetail = (await board.json()) as TaskDetail;

            expect(boardDetail).toEqual(await (await h.fetch(`/v1/tasks/${onBoard.id}/detail`)).json());
            expect(boardDetail).toMatchObject({ taskId: onBoard.id, task: { key: onBoard.key }, chatIds: [chat.id] });
            expect(archived.status).toBe(200);

            const detail = (await archived.json()) as TaskDetail;

            expect(detail).toEqual({
                taskId: stage.id,
                task: getTask(h.store.db, stage.id)!,
                chatIds: [],
                runIds: [],
                artifacts: [],
                attachments: [],
            });
            expect(detail.task).toMatchObject({ key: stage.key, parentId: epic.id });
            expect(detail.task.archivedAt).toBeGreaterThan(0);
        });

        test('takes the prefix in any case, as the reference of a command does', async () => {
            const { projectId, create } = setup();
            const task = create('Mixed case');
            const [prefix, number] = task.key.split('-');

            for (const key of [
                task.key,
                `${prefix.toLowerCase()}-${number}`,
                `${prefix[0]}${prefix.slice(1).toLowerCase()}-${number}`,
            ]) {
                const response = await byKey(projectId, key);

                expect(response.status).toBe(200);
                expect(((await response.json()) as TaskDetail).taskId).toBe(task.id);
            }
        });

        test("is not_found, never invalid, for an unknown number, another project's key, a malformed key and an unknown project", async () => {
            const { projectId, create } = setup();
            const other = h.openRepo('other');
            const mine = create('Mine');
            const foreign = h.ok('task.create', { projectId: other.id, title: 'Foreign' }).task;
            const [prefix] = mine.key.split('-');
            const keys = [
                // Nobody has this number, or a number too large to be one.
                `${prefix}-999`,
                `${prefix}-0`,
                `${prefix}-99999999999999999999999`,
                // The other project's key, which that project has: a project answers for its own keys only.
                foreign.key,
                // Not a key at all.
                prefix,
                `${prefix}-`,
                `-${mine.key.split('-')[1]}`,
                mine.key.split('-')[1],
                `${prefix}-abc`,
                `${prefix}-1.5`,
                `${mine.key} `,
                `${mine.key}-2`,
                `${prefix}--1`,
                mine.id,
                '',
                'x/y',
            ];

            for (const key of keys) {
                const response = await byKey(projectId, key);

                expect([key, response.status]).toEqual([key, 404]);
                expect([key, ((await response.json()) as { error: { code: string } }).error.code]).toEqual([
                    key,
                    'not_found',
                ]);
            }

            const project = await byKey('prj_nope', mine.key);

            expect(project.status).toBe(404);
            expect(((await project.json()) as { error: { code: string } }).error.code).toBe('not_found');
            // The other project still reads its own task, so the refusal above was about the project asked.
            expect((await byKey(other.id, foreign.key)).status).toBe(200);
            expect((await byKey(other.id, mine.key)).status).toBe(404);
        });
    });
});
