import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { cleanTempDirs, git, Harness, makeRepo, startHarness, tempDir } from './helpers';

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
        expect(h.events().filter(event => event.data.type === 'chat.upserted')).toEqual([
            expect.objectContaining({
                data: expect.objectContaining({ creationRequestId: first.requestId }),
            }),
        ]);
    });

    test('a failed command is remembered too, and leaves no effects', () => {
        const { id } = h.openRepo();
        const bad = { requestId: 'req-failing-0001', projectId: 'prj_missing', title: 'T' };
        const cursor = h.store.headCursor();
        const first = h.send('chat.create', bad);

        expect(failure(first).code).toBe('not_found');
        expect(h.send('chat.create', bad)).toEqual(first);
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
    test('project.add names the project after its main folder, leaves task statuses to the backend, and reuses the same folders', () => {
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
        expect((created[0].data as { statuses: unknown[] }).statuses).toEqual([]);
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

        expect(chat).toMatchObject({ title: 'New chat', mode: 'autopilot' });
        expect(chat.autopilotPolicy).toMatchObject({ level: 'safe', grill: true });
        expect(h.ok('chat.rename', { chatId: chat.id, title: '  Booking  ' }).chat.title).toBe('Booking');
        expect(h.ok('chat.setMode', { chatId: chat.id, mode: 'default' }).chat.mode).toBe('default');
        expect(h.ok('chat.setMode', { chatId: chat.id, mode: 'autopilot' }).chat.mode).toBe('autopilot');
        expect(failure(h.send('chat.create', { projectId: 'prj_nope' })).code).toBe('not_found');
        expect(failure(h.send('chat.rename', { chatId: chat.id, title: '   ' })).code).toBe('invalid');
    });
});
