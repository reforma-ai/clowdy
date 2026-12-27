import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    type ClowdyEvent,
    defaultAutopilotPolicy,
    LAST_USED,
    type Project,
    type ProjectInfo,
    preferencesFromAutopilotPolicy,
    ROUTES,
} from '@clowdy/protocol';

import { openDatabase } from '../src/db/connection';
import { getPersonalProject, listProjects, projectCounts } from '../src/db/projects';
import { setRunWork } from '../src/db/runs';
import { createChat } from '../src/domain/chats';
import { ensurePersonalProject } from '../src/domain/projects';
import { projectSnapshot, rootSnapshot } from '../src/domain/snapshots';
import { systemPrompt } from '../src/runs/prompts';
import { FolderWatchers } from '../src/skills/watch';
import { Store } from '../src/store';
import {
    cleanTempDirs,
    command,
    GateEngine,
    gateEngines,
    git,
    makeRepo,
    REAL_GIT,
    restartHarness,
    startHarness,
    tempDir,
    testConfig,
    waitFor,
} from './helpers';

import type { Harness } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

async function setup(overrides: Parameters<typeof startHarness>[0] = {}, gate?: GateEngine) {
    const h = await startHarness(overrides, gate ? { engines: gateEngines(gate) } : {});

    harnesses.push(h);

    return h;
}

const failure = (result: ReturnType<Harness['send']>) => {
    if (result.ok) {
        throw new Error('expected a failure');
    }

    return result.error;
};

const projectsOf = (h: Harness) => listProjects(h.store.db);
const projectOf = (h: Harness, id: string) => projectsOf(h).find(project => project.id === id) as Project;
const pathOf = (project: Project) => project.folders[0].path;
const pathsOf = (project: Project) => project.folders.map(folder => folder.path);
const count = (h: Harness, table: string) =>
    (h.store.db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const activeRuns = (h: Harness, projectId: string) => projectCounts(h.store.db).get(projectId)?.activeRuns;

/** What belongs to a project, table by table, as the foreign keys see it. */
const OWNED_BY_PROJECT: Record<string, string> = {
    task_statuses: 'project_id = ?1',
    chats: 'project_id = ?1',
    tasks: 'project_id = ?1',
    task_deps: 'task_id IN (SELECT id FROM tasks WHERE project_id = ?1)',
    chat_task_links: 'chat_id IN (SELECT id FROM chats WHERE project_id = ?1)',
    runs: 'project_id = ?1',
    run_task_links: 'run_id IN (SELECT id FROM runs WHERE project_id = ?1)',
    stream_items: 'run_id IN (SELECT id FROM runs WHERE project_id = ?1)',
    artifacts: 'project_id = ?1',
    attachments: 'project_id = ?1',
};

const rowsOf = (h: Harness, projectId: string) =>
    Object.fromEntries(
        Object.entries(OWNED_BY_PROJECT).map(([table, where]) => [
            table,
            (h.store.db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(projectId) as { n: number }).n,
        ])
    );
const info = async (h: Harness) => (await (await h.fetch('/v1/projects/info')).json()) as ProjectInfo[];
const upserted = (events: ClowdyEvent[]) => events.filter(event => event.data.type === 'project.upserted');

/** A project with a task that a gated agent is working on, so the project has an unfinished run until the gate is released. */
async function busyProject(name: string) {
    const gate = new GateEngine();
    const h = await setup({}, gate);
    const project = h.openRepo(name);
    const { task } = h.fixtureTask({ projectId: project.id, title: 'Hold the line' });

    const { chatId } = h.startFixture({ taskId: task.id });
    h.ok('chat.setMode', { chatId, mode: 'default' });
    await waitFor(() => gate.isStarted(task.key), 'the agent to start');

    return { h, gate, project, task };
}

test('the root snapshot includes a compact view of work in every space', async () => {
    const { h, project } = await busyProject('activity');
    const { chat: personalChat } = h.ok('chat.create', { projectId: h.personal.id, title: 'Personal work' });
    const snapshot = (await (await h.fetch('/v1/snapshot')).json()) as ReturnType<typeof rootSnapshot>;
    expect(snapshot.activity?.chatCompletions).toBe(true);
    const chats = snapshot.activity?.chats.filter(chat => chat.projectId === project.id);
    const runs = snapshot.activity?.runs.filter(run => run.projectId === project.id);

    expect(chats).toEqual([
        expect.objectContaining({
            projectId: project.id,
            title: 'Hold the line',
            engine: 'fake',
            orchestratorRunId: expect.any(String),
        }),
    ]);
    expect(runs).toEqual([
        expect.objectContaining({
            id: chats?.[0].orchestratorRunId,
            status: 'running',
            projectId: project.id,
            engine: 'fake',
        }),
    ]);
    expect(snapshot.activity?.chats).toContainEqual(
        expect.objectContaining({ id: personalChat.id, projectId: h.personal.id, title: 'Personal work' })
    );
    expect(runs?.[0]).not.toHaveProperty('sessionId');
    expect(chats?.[0]).not.toHaveProperty('queue');
});

test('the activity snapshot keeps an archived ancestor of a visible thread', async () => {
    const h = await setup();
    const project = h.openRepo('activity-ancestors');
    const parent = createChat(h.store, { projectId: project.id, title: 'Parent' });
    const middle = createChat(h.store, { projectId: project.id, title: 'Middle', parentChatId: parent.id });
    const child = createChat(h.store, { projectId: project.id, title: 'Child', parentChatId: middle.id });
    const unrelated = createChat(h.store, { projectId: project.id, title: 'Archived' });
    h.ok('chat.setArchived', { chatId: middle.id, archived: true });
    h.ok('chat.setArchived', { chatId: child.id, archived: false });
    h.ok('chat.setArchived', { chatId: unrelated.id, archived: true });

    const snapshot = (await (await h.fetch('/v1/snapshot')).json()) as ReturnType<typeof rootSnapshot>;
    const chats = snapshot.activity!.chats.filter(chat => chat.projectId === project.id);
    expect(chats).toEqual(
        expect.arrayContaining([
            expect.objectContaining({ id: parent.id }),
            expect.objectContaining({ id: middle.id, parentChatId: parent.id, archivedAt: expect.any(Number) }),
            expect.objectContaining({ id: child.id, parentChatId: middle.id }),
        ])
    );
    expect(chats.map(chat => chat.id)).not.toContain(unrelated.id);
});

describe('the personal space', () => {
    test('a fresh daemon has exactly one personal project, first, in a repository of its own', async () => {
        const h = await setup();
        const folder = realpathSync.native(h.config.personalDir);
        const { projects } = rootSnapshot(h.store);

        expect(projects).toEqual([
            expect.objectContaining({
                name: 'Personal',
                folders: [{ id: expect.any(String), path: folder }],
                personal: true,
                position: 0,
                taskPrefix: 'PER',
                settings: {},
            }),
        ]);
        expect(git(folder, 'rev-parse', '--show-toplevel')).toBe(folder);
        expect(git(folder, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
        expect(git(folder, 'rev-list', '--count', 'HEAD')).toBe('1');
        expect(h.statuses(projects[0].id)).toEqual([]);
        expect(upserted(h.events()).map(event => event.projectId)).toEqual([projects[0].id]);

        // Opened projects come after it, whatever their own numbers are.
        h.openRepo('one');
        h.openRepo('two');
        expect(rootSnapshot(h.store).projects.map(project => project.name)).toEqual(['Personal', 'one', 'two']);
    });

    test('a second start keeps it, and makes the folder again when it was deleted', async () => {
        const first = await setup();
        const { id } = first.personal;
        const path = pathOf(first.personal);

        writeFileSync(join(path, 'notes.txt'), 'kept');
        await first.stop();

        const second = await restartHarness(first);

        harnesses.push(second);
        expect(second.personal.id).toBe(id);
        expect(projectsOf(second)).toHaveLength(1);
        expect(readFileSync(join(path, 'notes.txt'), 'utf8')).toBe('kept');
        await second.stop();
        rmSync(path, { recursive: true, force: true });

        const third = await restartHarness(second);

        harnesses.push(third);
        expect(projectsOf(third).map(project => project.id)).toEqual([id]);
        expect(git(path, 'rev-parse', '--show-toplevel')).toBe(path);
        expect(upserted(third.events()).filter(event => event.projectId === id)).toHaveLength(1);
    });

    test('a folder that exists but is not a repository becomes one', async () => {
        const first = await setup();
        const path = pathOf(first.personal);

        await first.stop();
        rmSync(join(path, '.git'), { recursive: true });

        const second = await restartHarness(first);

        harnesses.push(second);
        expect(git(path, 'rev-parse', '--show-toplevel')).toBe(path);
    });

    test('without git the folder and the row are still made', () => {
        const store = new Store(openDatabase(':memory:'));
        const config = testConfig();
        const warn = spyOn(console, 'warn').mockImplementation(() => {});
        const spawn = Bun.spawnSync;
        // What Bun does for a program that is not installed: the spawn itself throws.
        const noGit = spyOn(Bun, 'spawnSync').mockImplementation(((...args: Parameters<typeof spawn>) => {
            const cmd = args[0] as string[] | { cmd: string[] };

            if ((Array.isArray(cmd) ? cmd[0] : cmd.cmd[0]) === 'git') {
                throw new Error('Executable not found in $PATH: "git"');
            }

            return spawn(...args);
        }) as typeof spawn);

        try {
            const project = ensurePersonalProject(store, config);

            expect(project).toMatchObject({ personal: true, name: 'Personal' });
            expect(existsSync(config.personalDir)).toBe(true);
            expect(existsSync(join(config.personalDir, '.git'))).toBe(false);
            expect(getPersonalProject(store.db)?.id).toBe(project?.id);
            expect(noGit).toHaveBeenCalled();
            expect(warn).toHaveBeenCalled();
        } finally {
            noGit.mockRestore();
            warn.mockRestore();
            store.db.close();
        }
    });

    test('a folder that cannot be made gives no project and no error', () => {
        const store = new Store(openDatabase(':memory:'));
        const config = testConfig();
        const warn = spyOn(console, 'warn').mockImplementation(() => {});

        // A file where the folder should be.
        writeFileSync(config.personalDir, 'in the way');

        try {
            expect(ensurePersonalProject(store, config)).toBeUndefined();
            expect(listProjects(store.db)).toEqual([]);
            expect(warn).toHaveBeenCalled();
        } finally {
            warn.mockRestore();
            store.db.close();
        }
    });

    test('keeps an existing personal project folder across restarts even when config.personalDir changes', () => {
        const store = new Store(openDatabase(':memory:'));
        const before = testConfig();
        const after = testConfig();

        try {
            const made = ensurePersonalProject(store, before) as Project;
            const cursor = store.headCursor();
            const kept = ensurePersonalProject(store, after) as Project;
            const folder = realpathSync.native(before.personalDir);

            expect(kept).toEqual(made);
            expect(kept.folders[0]?.path).toBe(folder);
            expect(listProjects(store.db)).toEqual([made]);
            expect(git(folder, 'rev-parse', '--show-toplevel')).toBe(folder);
            expect(store.headCursor()).toBe(cursor);
        } finally {
            store.db.close();
        }
    });

    test('the system prompt calls it a personal space, and a project of one folder the folder at its path even when it is a repository', async () => {
        const h = await setup();
        const repo = h.openRepo('shop');
        const personal = systemPrompt('autopilot', h.personal);
        const regular = systemPrompt('autopilot', projectsOf(h).find(project => project.id === repo.id) as Project);

        expect(personal).toContain('Personal');
        expect(personal).toContain(pathOf(h.personal));
        expect(personal).toContain('PER-<number>');
        expect(personal).toContain('personal space');
        expect(regular).toContain('shop');
        expect(regular).toContain(repo.path);
        expect(regular).toContain('SHO-<number>');
        expect(regular).not.toContain('personal');
        expect(regular).not.toContain('repository');
    });
});

describe('the order of projects', () => {
    test('adding hands out increasing positions', async () => {
        const h = await setup();
        const first = h.openRepo('first');

        h.openRepo('second');

        const created = h.ok('project.add', { name: 'Third' }).project as Project;

        expect(created.position).toBe(3);
        expect(projectsOf(h).map(project => [project.name, project.position])).toEqual([
            ['Personal', 0],
            ['first', 1],
            ['second', 2],
            ['Third', 3],
        ]);

        // Adding the same folders again changes nothing, and a removed place is not handed out twice.
        h.ok('project.add', { folders: [first.path] });
        h.ok('project.delete', { projectId: first.id });
        h.openRepo('fourth');
        expect(projectsOf(h).map(project => [project.name, project.position])).toEqual([
            ['Personal', 0],
            ['second', 2],
            ['Third', 3],
            ['fourth', 4],
        ]);
    });

    test('reorder puts the listed projects first, in the order given, and the others after them as they were', async () => {
        const h = await setup();
        const { a, c, d } = Object.fromEntries(['a', 'b', 'c', 'd'].map(name => [name, h.openRepo(name).id]));
        const order = () => projectsOf(h).map(project => project.name);

        const result = h.ok('project.reorder', { projectIds: [c, a] });

        expect(order()).toEqual(['Personal', 'c', 'a', 'b', 'd']);
        expect(result.projects).toEqual(projectsOf(h));
        expect(projectsOf(h).map(project => project.position)).toEqual([0, 1, 2, 3, 4]);

        h.ok('project.reorder', { projectIds: [d] });
        expect(order()).toEqual(['Personal', 'd', 'c', 'a', 'b']);
        expect(projectsOf(h).map(project => project.position)).toEqual([0, 1, 2, 3, 4]);

        // The same order again, and the empty list, change nothing.
        h.ok('project.reorder', { projectIds: [d, c, a] });
        h.ok('project.reorder', { projectIds: [] });
        expect(order()).toEqual(['Personal', 'd', 'c', 'a', 'b']);
    });

    test('the personal space stays first and at zero, a repeated id counts once, and an unknown id changes nothing', async () => {
        const h = await setup();
        const [a, b] = ['a', 'b'].map(name => h.openRepo(name).id);

        h.ok('project.reorder', { projectIds: [b, h.personal.id, b, a] });
        expect(projectsOf(h).map(project => [project.name, project.position])).toEqual([
            ['Personal', 0],
            ['b', 1],
            ['a', 2],
        ]);

        const cursor = h.store.headCursor();
        const refused = failure(h.send('project.reorder', { projectIds: [a, 'prj_missing'] }));

        expect(refused).toMatchObject({ code: 'invalid', message: expect.stringContaining('prj_missing') });
        expect(projectsOf(h).map(project => project.name)).toEqual(['Personal', 'b', 'a']);
        expect(h.store.headCursor()).toBe(cursor);
    });

    test('only the projects that moved are published, one event each', async () => {
        const h = await setup();
        const [a, b, c] = ['a', 'b', 'c'].map(name => h.openRepo(name).id);
        let cursor = h.store.headCursor();

        h.ok('project.reorder', { projectIds: [a, b, c] });
        expect(h.events(cursor)).toEqual([]);

        h.ok('project.reorder', { projectIds: [b] });
        expect(
            upserted(h.events(cursor))
                .map(event => event.projectId)
                .sort()
        ).toEqual([a, b].sort());
        expect(h.events(cursor)).toHaveLength(2);
        expect(
            upserted(h.events(cursor))
                .map(event => (event.data as { project: Project }).project.position)
                .sort()
        ).toEqual([1, 2]);

        cursor = h.store.headCursor();
        h.ok('project.reorder', { projectIds: [c, b, a] });
        expect(
            upserted(h.events(cursor))
                .map(event => event.projectId)
                .sort()
        ).toEqual([a, b, c].sort());
    });
});

describe('project.delete', () => {
    test('deleting the space reserves just the confirmed folders and leaves shared folders with their other spaces', async () => {
        const h = await setup();
        const project = h.openRepo('main');
        const shared = h.openRepo('shared');
        const added = h.ok('project.update', {
            projectId: project.id,
            folders: [{ path: project.path }, { path: shared.path }],
        }).project;
        const [main, sharedFolder] = added.folders;
        const path = ROUTES.folderTrash(project.id);

        expect(await (await h.fetch(path)).json()).toEqual({ folderIds: [main.id] });

        const remove = (folderIds: string[]) =>
            h.fetch(path, {
                method: 'POST',
                body: JSON.stringify({
                    command: command('project.delete', { projectId: project.id, expectedFolders: added.folders }),
                    folderIds,
                }),
            });

        const refused = await remove([sharedFolder.id]);
        expect(refused.status).toBe(409);
        expect(pathsOf(projectOf(h, project.id))).toEqual([project.path, shared.path]);

        const response = await remove([main.id]);
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        try {
            const { value } = await reader.read();
            expect(JSON.parse(new TextDecoder().decode(value).trim())).toMatchObject({
                ok: true,
                data: { projectId: project.id },
            });
            expect(projectOf(h, project.id)).toBeUndefined();
            expect(pathsOf(projectOf(h, shared.id))).toEqual([shared.path]);
            expect(failure(h.send('project.add', { folders: [project.path] })).code).toBe('conflict');
        } finally {
            await reader.cancel();
        }
        await waitFor(
            () => h.send('project.add', { folders: [project.path] }).ok,
            'the folder reservation to be released'
        );
    });

    test('refuses to delete a space when the list of folders changed after confirmation opened', async () => {
        const h = await setup();
        const project = h.openRepo('main');
        const expectedFolders = projectOf(h, project.id).folders;
        const newPath = realpathSync.native(makeRepo(h.config.projectsDir, 'extra'));
        h.ok('project.update', { projectId: project.id, folders: [{ id: expectedFolders[0].id }, { path: newPath }] });

        const result = h.send('project.delete', { projectId: project.id, expectedFolders });

        expect(failure(result).code).toBe('conflict');
        expect(pathsOf(projectOf(h, project.id))).toEqual([project.path, newPath]);
    });

    /** A project with everything that hangs from one: a chat run by the fake engine (orchestrator and its sub-agents, tasks, links, streams), a task chain, an artifact and files. */
    async function fill(h: Harness, name: string) {
        const project = h.openRepo(name);
        const { chat } = h.ok('chat.create', {
            projectId: project.id,
            mode: 'autopilot',
        });
        h.ok('project.update', {
            projectId: project.id,
            settings: {
                autopilotProfiles: {
                    safe: { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')), grill: false },
                },
            },
        });
        const unsent = (await (
            await h.fetch(`/v1/projects/${project.id}/attachments?name=unsent.txt`, {
                method: 'POST',
                body: new Uint8Array(4).fill(1),
            })
        ).json()) as { id: string };
        const sent = (await (
            await h.fetch(`/v1/projects/${project.id}/attachments?name=sent.txt`, {
                method: 'POST',
                body: new Uint8Array(4).fill(2),
            })
        ).json()) as { id: string };
        const { runId } = h.ok('chat.send', {
            chatId: chat.id,
            text: 'Simplify the booking flow so users book in two steps',
            attachmentIds: [sent.id],
        });

        await waitFor(() => h.run(runId).status === 'succeeded', 'the orchestrator to succeed', 8000);

        const child = h.daemon.services.runs.createNative(h.run(runId), { name: 'Child', summary: 'Inspect' });
        h.daemon.services.runs.setStatus(child.id, 'succeeded');
        const childId = child.id;

        h.store.db
            .query(
                'INSERT INTO artifacts (id, project_id, run_id, task_id, kind, title, ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
            )
            .run(`art_${name}`, project.id, childId, null, 'file', 'Notes', 'notes.md', 1);

        return { project, chat, runId, files: [unsent.id, sent.id], tasks: [] };
    }

    test('removes the chats, runs, tasks, links, streams, artifacts and files, and leaves the folder and the other projects alone', async () => {
        const h = await setup();
        const doomed = await fill(h, 'doomed');
        const other = await fill(h, 'other');
        const attachmentsRoot = join(h.config.dataDir, 'attachments');

        // The project's own files: some of them the app's, some of them the person's.
        mkdirSync(join(doomed.project.path, '.clowdy', 'docs'), { recursive: true });
        writeFileSync(join(doomed.project.path, '.clowdy', 'docs', 'plan.md'), '# Plan');
        writeFileSync(join(doomed.project.path, 'src.txt'), 'mine');

        // Everything is there to be removed, children of runs and chats of runs included.
        const before = rowsOf(h, doomed.project.id);

        expect(before.chats).toBeGreaterThan(0);
        expect(before.runs).toBeGreaterThan(0);
        expect(before.artifacts).toBeGreaterThan(0);
        expect(before.tasks).toBe(0);
        expect(
            (
                h.store.db
                    .query('SELECT COUNT(*) AS n FROM runs WHERE parent_run_id IS NOT NULL AND project_id = ?')
                    .get(doomed.project.id) as { n: number }
            ).n
        ).toBeGreaterThan(0);
        expect(
            (
                h.store.db
                    .query('SELECT COUNT(*) AS n FROM runs WHERE chat_id IS NOT NULL AND project_id = ?')
                    .get(doomed.project.id) as { n: number }
            ).n
        ).toBeGreaterThan(0);
        doomed.files.forEach(id => expect(existsSync(join(attachmentsRoot, id))).toBe(true));

        const otherBefore = {
            rows: rowsOf(h, other.project.id),
            snapshot: JSON.stringify({ ...projectSnapshot(h.store, other.project.id), cursor: 0 }),
        };
        const cursor = h.store.headCursor();

        expect(h.ok('project.delete', { projectId: doomed.project.id })).toEqual({ projectId: doomed.project.id });

        // Rows: nothing of the project is left, everything of the other one is.
        expect(projectsOf(h).map(project => project.name)).toEqual(['Personal', 'other']);
        expect(Object.values(rowsOf(h, doomed.project.id)).every(rows => rows === 0)).toBe(true);
        expect(count(h, 'runs')).toBe(otherBefore.rows.runs);
        expect(count(h, 'stream_items')).toBe(otherBefore.rows.stream_items);
        expect(count(h, 'task_statuses')).toBe(0);
        expect(rowsOf(h, other.project.id)).toEqual(otherBefore.rows);
        expect(JSON.stringify({ ...projectSnapshot(h.store, other.project.id), cursor: 0 })).toBe(otherBefore.snapshot);

        // Files: the attachments of the project are gone with it, the other project's are not.
        doomed.files.forEach(id => expect(existsSync(join(attachmentsRoot, id))).toBe(false));
        other.files.forEach(id => expect(existsSync(join(attachmentsRoot, id))).toBe(true));

        // The folder and everything in it stay.
        expect(readFileSync(join(doomed.project.path, 'src.txt'), 'utf8')).toBe('mine');
        expect(readFileSync(join(doomed.project.path, '.clowdy', 'docs', 'plan.md'), 'utf8')).toBe('# Plan');
        expect(git(doomed.project.path, 'rev-parse', '--show-toplevel')).toBe(doomed.project.path);

        // One event, for that project.
        expect(h.events(cursor).map(event => [event.projectId, event.data])).toEqual([
            [doomed.project.id, { type: 'project.deleted' }],
        ]);
        expect((await h.fetch(`/v1/projects/${doomed.project.id}/snapshot`)).status).toBe(404);
        expect(failure(h.send('project.delete', { projectId: doomed.project.id })).code).toBe('not_found');
    });

    test('the folder can be added again as a new project', async () => {
        const h = await setup();
        const project = h.openRepo('again');

        h.ok('project.delete', { projectId: project.id });

        const reopened = h.ok('project.add', { folders: [project.path] }).project as Project;

        expect(reopened.id).not.toBe(project.id);
        expect(pathsOf(reopened)).toEqual([project.path]);
        expect(count(h, 'chats')).toBe(0);
    });

    test('is refused for the personal space', async () => {
        const h = await setup();
        const cursor = h.store.headCursor();

        expect(failure(h.send('project.delete', { projectId: h.personal.id }))).toMatchObject({
            code: 'conflict',
            message: expect.stringContaining('personal'),
        });
        expect(h.personal).toBeTruthy();
        expect(h.store.headCursor()).toBe(cursor);
    });

    test('is refused while an agent of the project is working, and goes through once it has finished', async () => {
        const { h, gate, project, task } = await busyProject('busy');
        const cursor = h.store.headCursor();

        expect(failure(h.send('project.delete', { projectId: project.id }))).toMatchObject({
            code: 'conflict',
            message: 'The agents of this space are still working. Stop them first.',
        });
        expect(projectsOf(h).map(candidate => candidate.id)).toContain(project.id);
        expect(h.events(cursor).some(event => event.data.type === 'project.deleted')).toBe(false);

        gate.release(task.key);
        await waitFor(() => activeRuns(h, project.id) === 0, 'the agent to finish');
        h.ok('project.delete', { projectId: project.id });
        expect(projectsOf(h).map(candidate => candidate.id)).not.toContain(project.id);
    });

    test('forgets the skills the project had read', async () => {
        const h = await setup();
        const project = h.openRepo('watched');

        await h.fetch(`/v1/skills?projectId=${project.id}`);

        const cursor = h.store.headCursor();

        h.ok('project.delete', { projectId: project.id });
        await Bun.sleep(100);

        expect(h.events(cursor).map(event => event.data.type)).toEqual(['project.deleted']);
        expect(
            (
                h.daemon.services.skills as unknown as { projectFingerprints: Map<string, string> }
            ).projectFingerprints.has(project.id)
        ).toBe(false);
    });
});

describe('project.update', () => {
    test('the personal space cannot be renamed, while its folders and settings can change', async () => {
        const h = await setup();
        const { id, folders } = h.personal;
        const elsewhere = realpathSync.native(makeRepo(h.config.projectsDir, 'elsewhere'));

        expect(failure(h.send('project.update', { projectId: id, name: 'Mine' })).code).toBe('conflict');
        expect(h.personal).toMatchObject({ name: 'Personal', folders });

        const updated = h.ok('project.update', {
            projectId: id,
            name: 'Personal',
            folders: [{ id: folders[0].id }, { path: elsewhere }],
            settings: { engine: 'claude', chatMode: 'default' },
        }).project as Project;

        expect(updated).toMatchObject({
            name: 'Personal',
            folders: [folders[0], expect.objectContaining({ path: elsewhere })],
            personal: true,
            position: 0,
            settings: { engine: 'claude', chatMode: 'default' },
        });
    });

    test('renames and keeps its place in the order', async () => {
        const h = await setup();
        const [a, b] = ['a', 'b'].map(name => h.openRepo(name).id);

        h.ok('project.reorder', { projectIds: [b, a] });
        h.ok('project.update', { projectId: a, name: 'Renamed' });
        expect(projectsOf(h).map(project => [project.name, project.position])).toEqual([
            ['Personal', 0],
            ['b', 1],
            ['Renamed', 2],
        ]);
    });

    test('a settings field set to null is cleared, the others stay, and a missing one is left alone', async () => {
        const h = await setup();
        const { id } = h.openRepo();

        h.ok('project.update', {
            projectId: id,
            settings: {
                maxParallelRuns: 3,
                engine: 'fake',
                chatMode: 'default',
                targetBranch: 'develop',
                model: 'big',
                effort: 'high',
            },
        });

        const cleared = h.ok('project.update', {
            projectId: id,
            settings: {
                engine: null,
                chatMode: null,
                model: null,
                effort: null,
                targetBranch: null,
                maxParallelRuns: undefined,
            },
        }).project as Project;

        expect(cleared.settings).toEqual({ maxParallelRuns: 3 });
        expect(Object.keys(cleared.settings)).toEqual(['maxParallelRuns']);
        expect(projectsOf(h).find(project => project.id === id)?.settings).toEqual({ maxParallelRuns: 3 });

        // Clearing what is not there is fine too.
        expect(h.ok('project.update', { projectId: id, settings: { engine: null } }).project.settings).toEqual({
            maxParallelRuns: 3,
        });
    });

    test('over HTTP the schema accepts null for every settings field', async () => {
        const h = await setup();
        const { id } = h.openRepo();

        h.ok('project.update', {
            projectId: id,
            settings: {
                maxParallelRuns: 2,
                engine: 'fake',
                chatMode: 'default',
                targetBranch: 'x',
                model: 'y',
                effort: 'high',
            },
        });

        const body = command('project.update', {
            projectId: id,
            settings: {
                maxParallelRuns: null,
                engine: null,
                chatMode: null,
                targetBranch: null,
                model: null,
                effort: null,
            },
        });
        const response = await h.fetch('/v1/commands', { method: 'POST', body: JSON.stringify(body) });

        expect(await response.json()).toMatchObject({ ok: true, data: { project: { id, settings: {} } } });
    });

    test('changing the agent drops its model and level unless the same update names replacements', async () => {
        const h = await setup();
        const { id } = h.openRepo();

        h.ok('project.update', {
            projectId: id,
            settings: { engine: 'gemini', model: 'old-model', effort: 'high', maxParallelRuns: 2 },
        });

        const switched = h.ok('project.update', { projectId: id, settings: { engine: 'pi' } }).project as Project;

        expect(switched.settings).toEqual({ engine: 'pi', maxParallelRuns: 2 });

        const named = h.ok('project.update', {
            projectId: id,
            settings: { engine: 'other', model: 'fresh', effort: 'low' },
        }).project as Project;

        expect(named.settings).toEqual({ engine: 'other', model: 'fresh', effort: 'low', maxParallelRuns: 2 });
    });

    test('a new model drops the level unless the same update names another', async () => {
        const h = await setup();
        const { id } = h.openRepo();

        h.ok('project.update', { projectId: id, settings: { engine: 'fake', model: 'smart', effort: 'high' } });

        const changed = h.ok('project.update', { projectId: id, settings: { model: 'fast' } }).project as Project;

        expect(changed.settings).toEqual({ engine: 'fake', model: 'fast' });

        const kept = h.ok('project.update', { projectId: id, settings: { model: 'fast', effort: 'low' } })
            .project as Project;

        expect(kept.settings).toEqual({ engine: 'fake', model: 'fast', effort: 'low' });
        expect(
            (h.ok('project.update', { projectId: id, settings: { model: 'fast' } }).project as Project).settings.effort
        ).toBe('low');
    });

    test('dynamic agent selections are distinct from each other and the daemon engine', async () => {
        const h = await setup();
        const { id } = h.openRepo();

        h.ok('project.update', { projectId: id, settings: { model: 'smart', effort: 'high' } });

        const lastUsed = h.ok('project.update', { projectId: id, settings: { engine: LAST_USED } }).project as Project;

        expect(lastUsed.settings).toEqual({ engine: LAST_USED });

        h.ok('project.update', { projectId: id, settings: { model: 'dynamic-model', effort: 'low' } });

        const repeated = h.ok('project.update', { projectId: id, settings: { engine: LAST_USED } }).project as Project;

        expect(repeated.settings).toEqual({ engine: LAST_USED, model: 'dynamic-model', effort: 'low' });

        const explicit = h.ok('project.update', { projectId: id, settings: { engine: 'fake' } }).project as Project;

        expect(explicit.settings).toEqual({ engine: 'fake' });

        h.ok('project.update', { projectId: id, settings: { model: 'fake-model', effort: 'high' } });

        const cleared = h.ok('project.update', { projectId: id, settings: { engine: null } }).project as Project;

        expect(cleared.settings).toEqual({});

        h.ok('project.update', { projectId: id, settings: { model: 'default-model', effort: 'high' } });

        const other = h.ok('project.update', { projectId: id, settings: { engine: LAST_USED } }).project as Project;

        expect(other.settings).toEqual({ engine: LAST_USED });
        expect(
            (h.ok('project.update', { projectId: id, settings: { engine: 'pi' } }).project as Project).settings
        ).toEqual({ engine: 'pi' });
    });

    test('an engine change and a later model are applied in order, and repeating the engine change does nothing', async () => {
        const h = await setup();
        const { id } = h.openRepo();

        h.ok('project.update', {
            projectId: id,
            settings: { engine: 'gemini', model: 'old-model', effort: 'high' },
        });
        h.ok('project.update', { projectId: id, settings: { model: 'newer', effort: 'max' } });

        const switched = h.ok('project.update', { projectId: id, settings: { engine: 'pi' } }).project as Project;

        expect(switched.settings).toEqual({ engine: 'pi' });

        const named = h.ok('project.update', {
            projectId: id,
            settings: { model: 'pi-model', effort: 'low' },
        }).project as Project;

        expect(named.settings).toEqual({ engine: 'pi', model: 'pi-model', effort: 'low' });

        const retry = command('project.update', { projectId: id, settings: { engine: 'pi' } });
        const first = await h.fetch('/v1/commands', { method: 'POST', body: JSON.stringify(retry) });
        const second = await h.fetch('/v1/commands', { method: 'POST', body: JSON.stringify(retry) });

        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(projectOf(h, id).settings).toEqual({ engine: 'pi', model: 'pi-model', effort: 'low' });
    });

    test('overlapping engine and model updates finish as one of the two orders', async () => {
        const h = await setup();
        const { id } = h.openRepo();

        h.ok('project.update', {
            projectId: id,
            settings: { engine: 'gemini', model: 'old-model', effort: 'high' },
        });

        const post = (settings: { engine?: string; model?: string; effort?: string }) =>
            h.fetch('/v1/commands', {
                method: 'POST',
                body: JSON.stringify(command('project.update', { projectId: id, settings })),
            });
        const [left, right] = await Promise.all([post({ engine: 'pi' }), post({ model: 'pi-model', effort: 'low' })]);

        expect(left.status).toBe(200);
        expect(right.status).toBe(200);

        const settings = projectOf(h, id).settings;
        const recorded = JSON.stringify({
            model: settings.model ?? null,
            effort: settings.effort ?? null,
            keys: Object.keys(settings).sort(),
        });

        expect(settings.engine).toBe('pi');
        expect([
            JSON.stringify({ model: null, effort: null, keys: ['engine'] }),
            JSON.stringify({ model: 'pi-model', effort: 'low', keys: ['effort', 'engine', 'model'] }),
        ]).toContain(recorded);
    });

    test('keeps the folders it is told by id, adds the ones it is told by path, and keeps the order given', async () => {
        const h = await setup();
        const project = h.openRepo('web');
        const main = projectOf(h, project.id).folders[0];
        const api = realpathSync.native(makeRepo(h.config.projectsDir, 'api'));
        const notes = join(tempDir(), 'notes');

        mkdirSync(notes);

        const added = h.ok('project.update', { projectId: project.id, folders: [{ id: main.id }, { path: api }] })
            .project as Project;

        expect(added.folders[0]).toEqual(main);
        expect(added.folders[1]).toEqual({ id: expect.stringMatching(/^fld_/), path: api });

        // A folder that is not a repository is welcome, and a path the project has already keeps its folder.
        const grown = h.ok('project.update', {
            projectId: project.id,
            folders: [{ id: main.id }, { path: notes }, { path: api }],
        }).project as Project;

        expect(grown.folders.map(folder => folder.id)).toEqual([
            main.id,
            expect.stringMatching(/^fld_/),
            added.folders[1].id,
        ]);
        expect(pathsOf(grown)).toEqual([project.path, realpathSync.native(notes), api]);
        expect(existsSync(join(notes, '.git'))).toBe(false);

        // Removing a folder other than the main one.
        const shrunk = h.ok('project.update', {
            projectId: project.id,
            folders: [{ id: main.id }, { id: added.folders[1].id }],
        }).project as Project;

        expect(pathsOf(shrunk)).toEqual([project.path, api]);
        expect(pathsOf(projectSnapshot(h.store, project.id).project)).toEqual([project.path, api]);
    });

    test('rejects a folder edit if another edit changed the ordered list', async () => {
        const h = await setup();
        const project = h.openRepo('web');
        const initial = projectOf(h, project.id).folders;
        const api = realpathSync.native(makeRepo(h.config.projectsDir, 'api'));
        const notes = realpathSync.native(makeRepo(h.config.projectsDir, 'notes'));

        h.ok('project.update', {
            projectId: project.id,
            expectedFolders: initial,
            folders: [{ id: initial[0].id }, { path: api }],
        });
        const stale = failure(
            h.send('project.update', {
                projectId: project.id,
                expectedFolders: initial,
                folders: [{ id: initial[0].id }, { path: notes }],
            })
        );

        expect({ code: stale.code, paths: pathsOf(projectOf(h, project.id)) }).toEqual({
            code: 'conflict',
            paths: [project.path, api],
        });
    });

    test('removing the main folder archives its chats and restores them into the new main folder', async () => {
        const gate = new GateEngine();
        const start = spyOn(gate, 'start');
        const h = await setup({}, gate);
        const project = h.openRepo('web');
        const api = realpathSync.native(makeRepo(h.config.projectsDir, 'api'));
        const { folders } = h.ok('project.update', {
            projectId: project.id,
            folders: [{ path: project.path }, { path: api }],
        }).project;
        const primary = folders[0]!;
        const secondary = folders[1]!;
        const { chat: followsMain } = h.ok('chat.create', { projectId: project.id });
        const { chat: explicit } = h.ok('chat.create', { projectId: project.id, folderId: primary.id });
        const { chat: elsewhere } = h.ok('chat.create', { projectId: project.id, folderId: secondary.id });

        const { chat: pinned } = h.ok('chat.create', { projectId: project.id, folderId: secondary.id });

        const { runId } = h.ok('chat.send', { chatId: pinned.id, text: 'Start with an explicit working directory' });
        await waitFor(() => gate.isStarted('Start with an explicit working directory'), 'the original chat to start');
        gate.release('Start with an explicit working directory');
        await waitFor(() => activeRuns(h, project.id) === 0, 'the original chat to finish');
        const checkout = join(h.config.projectsDir, 'web-external-worktree');
        const alias = join(h.config.projectsDir, 'worktree-alias');
        git(project.path, 'worktree', 'add', '-q', '-b', 'external', checkout);
        mkdirSync(join(checkout, 'nested'));
        symlinkSync(checkout, alias, 'dir');
        setRunWork(h.store.db, runId, { cwd: join(alias, 'nested') });

        const snapshot = () => projectSnapshot(h.store, project.id).chats;
        const getPreview = async () => (await h.fetch(ROUTES.folderRemovalPreview(project.id, primary.id))).json();
        const remove = (archiveToken: string) =>
            h.send('project.update', {
                projectId: project.id,
                expectedFolders: folders,
                folderArchiveToken: archiveToken,
                folders: [{ id: secondary.id }],
            });
        expect(await getPreview()).toMatchObject({
            chatCount: 3,
            archiveToken: expect.any(String),
            archiveRetention: 7,
        });
        expect(
            failure(
                h.send('project.update', {
                    projectId: project.id,
                    folders: [{ id: secondary.id }],
                })
            ).code
        ).toBe('conflict');
        expect(failure(remove('stale-preview')).code).toBe('conflict');
        expect(snapshot().every(chat => chat.archivedAt === undefined)).toBe(true);
        expect(pathsOf(projectOf(h, project.id))).toEqual([project.path, api]);

        const { archiveToken } = await getPreview();
        expect(remove(archiveToken).ok).toBe(true);
        expect(snapshot().find(chat => chat.id === followsMain.id)?.archivedAt).toBeTypeOf('number');
        expect(
            snapshot()
                .filter(chat => chat.archivedAt === undefined)
                .map(chat => chat.id)
        ).toEqual([elsewhere.id]);
        expect(snapshot().find(chat => chat.id === explicit.id)?.folderId).toBeUndefined();

        expect(snapshot().find(chat => chat.id === pinned.id)?.folderId).toBeUndefined();
        h.ok('chat.setArchived', { chatId: pinned.id, archived: false });
        h.ok('chat.send', { chatId: pinned.id, text: 'Resume in the new main folder' });
        await waitFor(() => gate.isStarted('Resume in the new main folder'), 'the restored chat to start');
        expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: api }));
        gate.release('Resume in the new main folder');
    });

    test('folder trash reserves the removed path until the desktop releases the response', async () => {
        const h = await setup();
        const project = h.openRepo('web');
        const removed = realpathSync.native(makeRepo(h.config.projectsDir, 'api'));
        const initial = (
            h.ok('project.update', {
                projectId: project.id,
                folders: [{ path: project.path }, { path: removed }],
            }).project as Project
        ).folders;

        const other = h.openRepo('other');
        const otherFolder = realpathSync.native(makeRepo(h.config.projectsDir, 'other-api'));
        const otherInitial = (
            h.ok('project.update', {
                projectId: other.id,
                folders: [{ path: other.path }, { path: otherFolder }],
            }).project as Project
        ).folders;

        const response = await h.fetch(ROUTES.folderTrash(project.id), {
            method: 'POST',
            body: JSON.stringify(
                command('project.update', {
                    projectId: project.id,
                    expectedFolders: initial,
                    folders: [{ id: initial[0].id }],
                })
            ),
        });
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        try {
            const { value } = await reader.read();
            expect(JSON.parse(new TextDecoder().decode(value).trim())).toMatchObject({ ok: true });
            expect(pathsOf(projectOf(h, project.id))).toEqual([project.path]);
            expect(failure(h.send('project.add', { folders: [removed] })).code).toBe('conflict');
            const clone = await h.fetch('/v1/git/clone', {
                method: 'POST',
                body: JSON.stringify({ url: project.path, path: join(removed, 'nested') }),
            });
            expect(await clone.text()).toContain('The worktree is being removed');

            const concurrent = await h.fetch(ROUTES.folderTrash(other.id), {
                method: 'POST',
                body: JSON.stringify(
                    command('project.update', {
                        projectId: other.id,
                        expectedFolders: otherInitial,
                        folders: [{ id: otherInitial[0].id }, { path: removed }],
                    })
                ),
            });
            expect(concurrent.status).toBe(409);
            expect(pathsOf(projectOf(h, other.id))).toEqual([other.path, otherFolder]);
        } finally {
            await reader.cancel();
        }

        await waitFor(() => h.send('project.add', { folders: [removed] }).ok, 'the folder reservation to be released');
    });

    test('folder trash allows an absent worktree that is still referenced by a chat', async () => {
        const h = await setup();
        const project = h.openRepo('web');
        const removed = realpathSync.native(makeRepo(h.config.projectsDir, 'api'));
        const { folders } = h.ok('project.update', {
            projectId: project.id,
            folders: [{ path: project.path }, { path: removed }],
        }).project;
        const checkout = join(h.config.projectsDir, 'api-worktree');
        git(removed, 'worktree', 'add', '-q', '-b', 'feature', checkout);
        const { chat } = await h.okAsync('chat.create', {
            projectId: project.id,
            folderId: folders[1].id,
            workspace: { mode: 'existing', path: checkout },
        });
        expect(chat.workspace?.ready).toBe(true);

        const route = ROUTES.folderTrash(project.id);
        const preview = async () => (await h.fetch(`${route}?folderId=${folders[1].id}`)).json();
        expect(await preview()).toEqual({ folderIds: [] });

        git(removed, 'worktree', 'remove', checkout);
        expect(await preview()).toEqual({ folderIds: [folders[1].id] });
        const { archiveToken } = await (await h.fetch(ROUTES.folderRemovalPreview(project.id, folders[1].id))).json();
        const response = await h.fetch(route, {
            method: 'POST',
            body: JSON.stringify(
                command('project.update', {
                    projectId: project.id,
                    expectedFolders: folders,
                    folders: [{ id: folders[0].id }],
                    folderArchiveToken: archiveToken,
                })
            ),
        });
        expect(response.status).toBe(200);
        await response.body!.cancel();
        expect(pathsOf(projectOf(h, project.id))).toEqual([project.path]);
    });

    test('folder trash includes a linked worktree when its chat is idle and refuses while the chat is running', async () => {
        const gate = new GateEngine();
        const h = await setup({}, gate);
        const project = h.openRepo('web');
        const repo = realpathSync.native(makeRepo(h.config.projectsDir, 'api'));
        const { folders } = h.ok('project.update', {
            projectId: project.id,
            folders: [{ path: project.path }, { path: repo }],
        }).project;
        const checkout = join(realpathSync.native(h.config.projectsDir), 'api-worktree');
        git(repo, 'worktree', 'add', '-q', '-b', 'feature', checkout);
        const { chat } = await h.okAsync('chat.create', {
            projectId: project.id,
            folderId: folders[1].id,
            workspace: { mode: 'existing', path: checkout },
        });
        await h.okAsync('chat.create', {
            projectId: project.id,
            folderId: folders[1].id,
            workspace: { mode: 'new' },
        });
        const route = ROUTES.folderTrash(project.id);
        const { folderIds, worktrees } = await (
            await h.fetch(`${route}?cascade=true&folderId=${folders[1].id}`)
        ).json();
        expect({ folderIds, worktrees }).toEqual({
            folderIds: [folders[1].id],
            worktrees: { [folders[1].id]: [checkout] },
        });

        const { archiveToken } = await (await h.fetch(ROUTES.folderRemovalPreview(project.id, folders[1].id))).json();
        const trash = () =>
            h.fetch(route, {
                method: 'POST',
                body: JSON.stringify({
                    command: command('project.update', {
                        projectId: project.id,
                        expectedFolders: folders,
                        folderArchiveToken: archiveToken,
                        folders: [{ id: folders[0].id }],
                    }),
                    folderIds,
                    worktrees,
                }),
            });
        h.ok('chat.send', { chatId: chat.id, text: 'Hold this checkout' });
        await waitFor(() => gate.isStarted('Hold this checkout'), 'the worktree chat to start');
        expect((await trash()).status).toBe(409);
        expect(pathsOf(projectOf(h, project.id))).toEqual([project.path, repo]);

        gate.release('Hold this checkout');
        await waitFor(() => activeRuns(h, project.id) === 0, 'the worktree chat to finish');
        const response = await trash();
        expect(response.status).toBe(200);
        await response.body!.cancel();
        expect(pathsOf(projectOf(h, project.id))).toEqual([project.path]);
        expect(projectSnapshot(h.store, project.id).chats.find(item => item.id === chat.id)).toMatchObject({
            archivedAt: expect.any(Number),
        });
    });

    test("new folders are checked like the ones of project.add, and another project's folder is fine", async () => {
        const h = await setup();
        const project = h.openRepo('home');
        const other = h.openRepo('other');
        const main = projectOf(h, project.id).folders[0];
        const cursor = h.store.headCursor();

        mkdirSync(join(project.path, 'src'));

        expect(
            failure(
                h.send('project.update', {
                    projectId: project.id,
                    folders: [{ id: main.id }, { path: join(project.path, 'src') }],
                })
            ).message
        ).toContain('inside');
        expect(
            failure(h.send('project.update', { projectId: project.id, folders: [{ id: main.id }, { id: main.id }] }))
                .message
        ).toContain('twice');
        expect(
            failure(
                h.send('project.update', {
                    projectId: project.id,
                    folders: [{ id: main.id }, { path: join(project.path, 'missing') }],
                })
            ).code
        ).toBe('invalid');
        expect(
            failure(h.send('project.update', { projectId: project.id, folders: [{ path: 'relative/path' }] })).code
        ).toBe('invalid');
        expect(
            failure(h.send('project.update', { projectId: project.id, folders: [{ id: 'fld_nope' }] })).message
        ).toContain('not one of the space');
        expect(failure(h.send('project.update', { projectId: project.id, folders: [] })).code).toBe('invalid');
        expect(projectOf(h, project.id).folders).toEqual([main]);
        expect(h.store.headCursor()).toBe(cursor);

        expect(
            pathsOf(
                h.ok('project.update', { projectId: project.id, folders: [{ id: main.id }, { path: other.path }] })
                    .project
            )
        ).toEqual([project.path, other.path]);
    });

    test('refuses to give a project exactly the folders another project has, in any order', async () => {
        const h = await setup();
        const shop = h.openRepo('shop');
        const api = h.openRepo('api');
        const both = h.ok('project.add', { folders: [shop.path, api.path], name: 'Both' }).project as Project;

        expect(
            failure(h.send('project.update', { projectId: api.id, folders: [{ path: api.path }, { path: shop.path }] }))
        ).toMatchObject({ code: 'conflict', message: 'Both has these folders already' });
        expect(failure(h.send('project.update', { projectId: shop.id, folders: [{ path: api.path }] }))).toMatchObject({
            code: 'conflict',
            message: 'api has these folders already',
        });
        // Its own set, reordered, is no clash.
        expect(
            pathsOf(
                h.ok('project.update', {
                    projectId: both.id,
                    folders: [{ id: both.folders[1].id }, { id: both.folders[0].id }],
                }).project
            )
        ).toEqual([api.path, shop.path]);
    });

    test('over HTTP an entry is a folder to keep, a path to add, or a folder with its new path, and nothing else', async () => {
        const h = await setup();
        const project = h.openRepo('both');
        const main = projectOf(h, project.id).folders[0];
        const send = (entry: object) =>
            h.fetch('/v1/commands', {
                method: 'POST',
                body: JSON.stringify(command('project.update', { projectId: project.id, folders: [entry] })),
            });

        for (const entry of [{}, { id: main.id, path: project.path, extra: true }, { id: main.id, path: '' }]) {
            const response = await send(entry);

            expect(response.status).toBe(400);
            expect(await response.json()).toMatchObject({ ok: false, error: { code: 'invalid' } });
        }

        expect((await send({ id: main.id, path: project.path })).status).toBe(200);
    });

    test('a folder is moved by its id and its new path: it keeps its id and its place in the order, and the new path takes the checks of a new folder', async () => {
        const h = await setup();
        const project = h.openRepo('web');
        const main = projectOf(h, project.id).folders[0];
        const api = realpathSync.native(makeRepo(h.config.projectsDir, 'api'));
        const { project: two } = h.ok('project.update', {
            projectId: project.id,
            folders: [{ id: main.id }, { path: api }],
        });
        const second = two.folders[1];
        const next = realpathSync.native(makeRepo(h.config.projectsDir, 'api-next'));
        const cursor = h.store.headCursor();

        const moved = h.ok('project.update', {
            projectId: project.id,
            folders: [{ id: main.id }, { id: second.id, path: next }],
        }).project as Project;

        expect(moved.folders).toEqual([main, { id: second.id, path: next }]);
        expect(pathsOf(projectOf(h, project.id))).toEqual([project.path, next]);
        expect(upserted(h.events(cursor)).map(event => pathsOf((event.data as { project: Project }).project))).toEqual([
            [project.path, next],
        ]);

        // The checks of a new folder: it exists, is a folder, and neither repeats nor lies inside (or around) another folder of the project.
        mkdirSync(join(project.path, 'src'));
        writeFileSync(join(tempDir(), 'file'), '');

        const move = (path: string) =>
            h.send('project.update', { projectId: project.id, folders: [{ id: main.id }, { id: second.id, path }] });

        expect(failure(move(join(project.path, 'src'))).message).toContain('inside');
        expect(failure(move(project.path)).message).toContain('twice');
        expect(failure(move(join(next, 'missing'))).code).toBe('invalid');
        expect(failure(move('relative/path')).code).toBe('invalid');
        expect(
            failure(h.send('project.update', { projectId: project.id, folders: [{ id: 'fld_nope', path: next }] }))
                .message
        ).toContain('not one of the space');
        expect(pathsOf(projectOf(h, project.id))).toEqual([project.path, next]);
    });

    test('a move of the main folder waits for the agents, as a new main folder does, and a move of another folder does not', async () => {
        const { h, gate, project, task } = await busyProject('busy');
        const main = projectOf(h, project.id).folders[0];
        const api = realpathSync.native(makeRepo(h.config.projectsDir, 'api'));
        const apiNext = realpathSync.native(makeRepo(h.config.projectsDir, 'api-next'));
        const mainNext = realpathSync.native(makeRepo(h.config.projectsDir, 'busy-next'));
        const working = { code: 'conflict', message: 'The agents of this space are still working. Stop them first.' };
        const { project: grown } = h.ok('project.update', {
            projectId: project.id,
            folders: [{ id: main.id }, { path: api }],
        });
        const second = grown.folders[1].id;

        const trash = await h.fetch(ROUTES.folderTrash(project.id), {
            method: 'POST',
            body: JSON.stringify(
                command('project.update', {
                    projectId: project.id,
                    expectedFolders: grown.folders,
                    folders: [{ id: main.id }],
                })
            ),
        });
        expect(await trash.json()).toMatchObject({ ok: false, error: working });

        expect(
            failure(
                h.send('project.update', {
                    projectId: project.id,
                    folders: [{ id: main.id, path: mainNext }, { id: second }],
                })
            )
        ).toMatchObject(working);
        expect(pathsOf(projectOf(h, project.id))).toEqual([project.path, api]);

        expect(
            pathsOf(
                h.ok('project.update', {
                    projectId: project.id,
                    folders: [{ id: main.id }, { id: second, path: apiNext }],
                }).project
            )
        ).toEqual([project.path, apiNext]);

        gate.release(task.key);
    });

    test('a new main folder waits for the agents, while other folders, a rename and the same list do not', async () => {
        const { h, gate, project, task } = await busyProject('busy');
        const main = projectOf(h, project.id).folders[0];
        const next = realpathSync.native(makeRepo(h.config.projectsDir, 'next'));
        const working = { code: 'conflict', message: 'The agents of this space are still working. Stop them first.' };

        const { project: grown } = h.ok('project.update', {
            projectId: project.id,
            folders: [{ id: main.id }, { path: next }],
        });
        const second = grown.folders[1].id;

        expect(
            failure(h.send('project.update', { projectId: project.id, folders: [{ id: second }, { id: main.id }] }))
        ).toMatchObject(working);
        expect(failure(h.send('project.update', { projectId: project.id, folders: [{ id: second }] }))).toMatchObject(
            working
        );
        expect(
            failure(
                h.send('project.update', {
                    projectId: project.id,
                    folders: [{ path: makeRepo(h.config.projectsDir, 'third') }],
                })
            )
        ).toMatchObject(working);
        expect(pathsOf(projectOf(h, project.id))).toEqual([project.path, next]);

        expect(
            h.ok('project.update', { projectId: project.id, folders: [{ id: main.id }], name: 'Busy' }).project
        ).toMatchObject({ name: 'Busy', folders: [main] });

        gate.release(task.key);
    });

    test('a new main folder: the documents and the project follow', async () => {
        const h = await setup();
        const project = h.openRepo('before');
        const next = makeRepo(h.config.projectsDir, 'after');
        const oldDocs = join(project.path, '.clowdy', 'docs');
        const newDocs = join(realpathSync.native(next), '.clowdy', 'docs');

        mkdirSync(oldDocs, { recursive: true });
        mkdirSync(newDocs, { recursive: true });
        writeFileSync(join(oldDocs, 'old.md'), '# Old');
        writeFileSync(join(newDocs, 'new.md'), '# New');

        const tree = async () => JSON.stringify(await (await h.fetch(`/v1/projects/${project.id}/docs`)).json());

        expect(await tree()).toContain('old.md');

        const cursor = h.store.headCursor();
        const { project: moved } = h.ok('project.update', { projectId: project.id, folders: [{ path: next }] });

        expect(moved).toMatchObject({
            id: project.id,
            name: 'before',
            folders: [{ path: realpathSync.native(next) }],
            position: 1,
        });
        expect(upserted(h.events(cursor)).map(event => pathsOf((event.data as { project: Project }).project))).toEqual([
            [realpathSync.native(next)],
        ]);
        expect(await tree()).toContain('new.md');
        expect(await tree()).not.toContain('old.md');
        expect(pathsOf(projectSnapshot(h.store, project.id).project)).toEqual([realpathSync.native(next)]);
    });

    test('a project works in its new main folder, and the old folder can be added as a project of its own', async () => {
        const h = await setup();
        const project = h.openRepo('before');
        const next = makeRepo(h.config.projectsDir, 'after');

        h.ok('project.update', { projectId: project.id, folders: [{ path: next }] });

        const reopened = h.ok('project.add', { folders: [project.path] });

        expect(reopened.existing).toBeUndefined();
        expect(reopened.project.id).not.toBe(project.id);

        const { chat } = h.ok('chat.create', {
            projectId: project.id,
            mode: 'autopilot',
        });
        h.ok('project.update', {
            projectId: project.id,
            settings: {
                autopilotProfiles: {
                    safe: { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')), grill: false },
                },
            },
        });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Say hello' });

        await waitFor(() => h.run(runId).status === 'succeeded', 'the orchestrator to succeed', 8000);
    });
});

describe('project.updateFolder', () => {
    /** A project of two repositories, whose folders' settings the tests set. */
    async function twoFolders() {
        const h = await setup();
        const web = h.openRepo('web');
        const infra = h.openRepo('infra');
        const { project } = h.ok('project.add', { folders: [web.path, infra.path], name: 'Both' }) as {
            project: Project;
        };

        return { h, project, web: project.folders[0], infra: project.folders[1] };
    }

    const update = (h: Harness, projectId: string, folderId: string, settings: unknown) =>
        h.send('project.updateFolder', { projectId, folderId, settings });
    const settingsOf = (h: Harness, projectId: string, folderId: string) =>
        projectOf(h, projectId).folders.find(folder => folder.id === folderId)?.settings;

    test('saves, reads and clears a folder name without changing its path or other settings', async () => {
        const { h, project, web, infra } = await twoFolders();
        h.ok('project.updateFolder', {
            projectId: project.id,
            folderId: web.id,
            settings: { baseBranch: 'main', name: '  Front end  ' },
        });
        expect(settingsOf(h, project.id, web.id)).toEqual({ baseBranch: 'main', name: 'Front end' });
        expect(projectOf(h, project.id).folders.map(folder => folder.path)).toEqual([web.path, infra.path]);
        expect(update(h, project.id, web.id, { name: 'bad/name' }).ok).toBe(false);
        expect(settingsOf(h, project.id, web.id)?.name).toBe('Front end');
        h.ok('project.updateFolder', { projectId: project.id, folderId: web.id, settings: { name: null } });
        expect(settingsOf(h, project.id, web.id)).toEqual({ baseBranch: 'main' });
    });

    test('sets the base branch and the setup of one folder, answers the project and publishes it', async () => {
        const { h, project, web, infra } = await twoFolders();
        const cursor = h.store.headCursor();
        const settings = { baseBranch: 'origin/next', setup: { files: ['.env', '.env.*'], command: 'bun install' } };
        const answer = h.ok('project.updateFolder', { projectId: project.id, folderId: web.id, settings })
            .project as Project;

        expect(answer.folders).toEqual([{ ...web, settings }, infra]);
        expect(projectOf(h, project.id).folders).toEqual([{ ...web, settings }, infra]);
        expect(projectSnapshot(h.store, project.id).project.folders[0]).toEqual({ ...web, settings });
        expect(
            upserted(h.events(cursor)).map(event => (event.data as { project: Project }).project.folders[0]?.settings)
        ).toEqual([settings]);
    });

    test('a field that is left out stays, one set to null is cleared, and a folder with none left has no settings at all', async () => {
        const { h, project, web } = await twoFolders();

        h.ok('project.updateFolder', {
            projectId: project.id,
            folderId: web.id,
            settings: { baseBranch: 'develop', setup: { files: ['.env'], command: 'make' } },
        });

        h.ok('project.updateFolder', { projectId: project.id, folderId: web.id, settings: { baseBranch: 'main' } });
        expect(settingsOf(h, project.id, web.id)).toEqual({
            baseBranch: 'main',
            setup: { files: ['.env'], command: 'make' },
        });

        h.ok('project.updateFolder', {
            projectId: project.id,
            folderId: web.id,
            settings: { setup: { files: ['.npmrc'] } },
        });
        expect(settingsOf(h, project.id, web.id)).toEqual({ baseBranch: 'main', setup: { files: ['.npmrc'] } });

        h.ok('project.updateFolder', { projectId: project.id, folderId: web.id, settings: { baseBranch: null } });
        expect(settingsOf(h, project.id, web.id)).toEqual({ setup: { files: ['.npmrc'] } });

        const cleared = h.ok('project.updateFolder', {
            projectId: project.id,
            folderId: web.id,
            settings: { setup: null },
        }).project as Project;

        expect(cleared.folders[0]).toEqual({ id: web.id, path: web.path });
        expect(cleared.folders[0]).not.toHaveProperty('settings');
        expect(projectOf(h, project.id).folders[0]).not.toHaveProperty('settings');
        expect(h.store.db.query('SELECT settings FROM project_folders WHERE id = ?').get(web.id)).toEqual({
            settings: null,
        });

        // Clearing what is not there, and saying nothing, are fine.
        expect(update(h, project.id, web.id, { baseBranch: null, setup: null }).ok).toBe(true);
        expect(update(h, project.id, web.id, {}).ok).toBe(true);
    });

    test('keeps a setup as it is read: the lines trimmed and listed once, and a setup with no files and no command is none', async () => {
        const { h, project, web } = await twoFolders();

        h.ok('project.updateFolder', {
            projectId: project.id,
            folderId: web.id,
            settings: {
                baseBranch: '  next  ',
                setup: { files: ['  .env ', '.env', 'apps/web/.env*'], command: '\n  bun install\nbun run build  \n' },
            },
        });
        expect(settingsOf(h, project.id, web.id)).toEqual({
            baseBranch: 'next',
            setup: { files: ['.env', 'apps/web/.env*'], command: 'bun install\nbun run build' },
        });

        h.ok('project.updateFolder', {
            projectId: project.id,
            folderId: web.id,
            settings: { setup: { files: [], command: '   ' } },
        });
        expect(settingsOf(h, project.id, web.id)).toEqual({ baseBranch: 'next' });

        h.ok('project.updateFolder', {
            projectId: project.id,
            folderId: web.id,
            settings: { setup: { files: [], command: 'touch ready' } },
        });
        expect(settingsOf(h, project.id, web.id)).toEqual({
            baseBranch: 'next',
            setup: { files: [], command: 'touch ready' },
        });
    });

    test('refuses a file outside the folder, however a system writes it, and changes nothing', async () => {
        const { h, project, web } = await twoFolders();
        const before = { baseBranch: 'main', setup: { files: ['.env'] } };

        h.ok('project.updateFolder', { projectId: project.id, folderId: web.id, settings: before });

        const cursor = h.store.headCursor();
        const refused = [
            '/etc/passwd',
            '/.env',
            '..',
            '../secrets',
            'a/../../b',
            'a/..',
            './.env',
            'a/./b',
            '.',
            '...',
            '.. ',
            'a/.. /b',
            'C:/Users/me/.env',
            'C:.env',
            'c:\\Users\\.env',
            '\\\\server\\share\\.env',
            '\\.env',
            'a\\b',
            '.env:stream',
            'a//b',
            'a/',
            '/',
            '*/.env',
            'config/*/x',
            '.env\0',
            '.env\n.npmrc',
            ' ',
            '',
            // The repository's own entry, however a system spells it; a file in a linked worktree that points at the repository.
            '.git',
            '.git/config',
            '.GIT/hooks/pre-commit',
            'a/.git/config',
            '.Git.',
            '.git ',
            '.git/*',
            // What no file is named with: DEL, a C1 control, a line separator, a mark that turns the text round, and a name too long.
            '.env\u007f',
            '.env\u0085',
            '.en\u2028v',
            '\u202Eexe.txt',
            'a'.repeat(501),
        ];

        for (const file of refused) {
            expect(
                failure(update(h, project.id, web.id, { setup: { files: [file] } })),
                JSON.stringify(file)
            ).toMatchObject({ code: 'invalid' });
        }

        expect(
            failure(
                update(h, project.id, web.id, {
                    setup: { files: Array.from({ length: 51 }, (_, index) => `f${index}`) },
                })
            ).code
        ).toBe('invalid');
        expect(failure(update(h, project.id, web.id, { setup: { files: [], command: 'x'.repeat(4001) } })).code).toBe(
            'invalid'
        );
        expect(settingsOf(h, project.id, web.id)).toEqual(before);
        expect(h.store.headCursor()).toBe(cursor);

        // What is fine: a name with a dot or a space in it, a nested path, a pattern in the last part, and the limits themselves.
        const fine = [
            '.env',
            '.env.local',
            '.env*',
            'my notes.txt',
            'apps/web/.env',
            'apps/web/*',
            'a..b',
            '..hidden',
            '.config/app.json',
            'ünï/ф.txt',
            '*',
            '.gitignore',
            '.github/workflows/ci.yml',
            'my.git/x',
            'a'.repeat(500),
        ];

        expect(update(h, project.id, web.id, { setup: { files: fine } }).ok).toBe(true);
        expect(settingsOf(h, project.id, web.id)?.setup?.files).toEqual(fine);
        expect(
            update(h, project.id, web.id, {
                setup: { files: Array.from({ length: 50 }, (_, index) => `f${index}`), command: 'x'.repeat(4000) },
            }).ok
        ).toBe(true);
    });

    test('checks the limits on the text as it is kept, and says which limit a refusal is', async () => {
        const { h, project, web } = await twoFolders();
        const message = (settings: unknown) => failure(update(h, project.id, web.id, settings)).message;

        expect(message({ setup: { files: Array.from({ length: 51 }, (_, index) => `f${index}`) } })).toBe(
            'A setup lists at most 50 files'
        );
        expect(message({ setup: { files: [], command: 'x'.repeat(4001) } })).toBe(
            'The command is longer than 4000 characters'
        );
        expect(message({ setup: { files: [], command: 'a\0b' } })).toBe('The command has a NUL character');
        expect(message({ baseBranch: 'b'.repeat(301) })).toBe('The base branch is longer than 300 characters');
        expect(message({ baseBranch: '-x' })).toBe('The base branch cannot start with -');
        expect(message({ baseBranch: '--upload-pack=x' })).toBe('The base branch cannot start with -');
        expect(message({ baseBranch: '' })).toBe('The base branch is empty');
        expect(message({ setup: { files: ['.git/config'] } })).toBe('The file ".git/config" must not name .git');
        expect(message({ setup: { files: ['a'.repeat(501)] } })).toContain('is longer than 500 characters');

        // 51 lines with one repeated are 50 files, and spaces round a command do not count against its limit.
        const lines = Array.from({ length: 50 }, (_, index) => `f${index}`);

        expect(
            update(h, project.id, web.id, {
                setup: { files: [...lines, 'f0'], command: `\n  ${'x'.repeat(4000)}  \n` },
            }).ok
        ).toBe(true);
        expect(settingsOf(h, project.id, web.id)?.setup?.files).toEqual(lines);
        expect(settingsOf(h, project.id, web.id)?.setup?.command).toHaveLength(4000);
    });

    test('refuses a base branch that is empty, has no name, is too long, starts with a dash or holds a control character', async () => {
        const { h, project, web } = await twoFolders();

        for (const baseBranch of ['', '   ', 'b'.repeat(301), 'dev\nelop', 'dev\u007f', 'dev\u202E', '-x']) {
            expect(failure(update(h, project.id, web.id, { baseBranch })), JSON.stringify(baseBranch)).toMatchObject({
                code: 'invalid',
            });
        }

        expect(settingsOf(h, project.id, web.id)).toBeUndefined();
        expect(update(h, project.id, web.id, { baseBranch: 'b'.repeat(300) }).ok).toBe(true);
    });

    test('a folder the project does not have is not found, even when another project has it', async () => {
        const { h, project, web } = await twoFolders();
        const other = h.openRepo('other');
        const otherFolder = projectOf(h, other.id).folders[0];
        const settings = { baseBranch: 'main' };

        expect(failure(update(h, project.id, otherFolder.id, settings)).code).toBe('not_found');
        expect(failure(update(h, project.id, 'fld_nope', settings)).code).toBe('not_found');
        expect(failure(update(h, 'prj_nope', web.id, settings)).code).toBe('not_found');

        expect(projectOf(h, other.id).folders[0]).toEqual(otherFolder);
        expect(settingsOf(h, project.id, web.id)).toBeUndefined();
    });

    test('allows a personal space base branch but refuses other folder settings without changing it', async () => {
        const h = await setup();
        const { id, folders } = h.personal;
        const folderId = folders[0].id;
        h.ok('project.updateFolder', { projectId: id, folderId, settings: { baseBranch: 'main' } });
        expect(settingsOf(h, id, folderId)).toEqual({ baseBranch: 'main' });
        expect(failure(update(h, id, folderId, { baseBranch: 'next', setup: { files: [] } })).code).toBe('conflict');
        expect(failure(update(h, id, folderId, { name: 'Other' })).code).toBe('conflict');
        expect(failure(update(h, id, 'fld_nope', { baseBranch: 'next' })).code).toBe('not_found');
        expect(settingsOf(h, id, folderId)).toEqual({ baseBranch: 'main' });
        h.ok('project.updateFolder', { projectId: id, folderId, settings: { baseBranch: null } });
        expect(settingsOf(h, id, folderId)).toBeUndefined();
    });

    test("settings stay through the other changes of a project: a rename, a reorder of folders, a removal and an addition of one, another folder's update, a reorder of projects, and a restart", async () => {
        const { h, project, web, infra } = await twoFolders();
        const webSettings = { baseBranch: 'origin/main', setup: { files: ['.env'], command: 'bun install' } };
        const infraSettings = { setup: { files: ['terraform.tfvars'] } };

        h.ok('project.updateFolder', { projectId: project.id, folderId: web.id, settings: webSettings });
        h.ok('project.updateFolder', { projectId: project.id, folderId: infra.id, settings: infraSettings });
        expect(settingsOf(h, project.id, web.id)).toEqual(webSettings);

        h.ok('project.update', { projectId: project.id, name: 'Renamed', settings: { engine: 'fake' } });
        expect(projectOf(h, project.id).folders).toEqual([
            { ...web, settings: webSettings },
            { ...infra, settings: infraSettings },
        ]);

        const reordered = h.ok('project.update', { projectId: project.id, folders: [{ id: infra.id }, { id: web.id }] })
            .project as Project;

        expect(reordered.folders).toEqual([
            { ...infra, settings: infraSettings },
            { ...web, settings: webSettings },
        ]);
        expect(projectOf(h, project.id).folders).toEqual([
            { ...infra, settings: infraSettings },
            { ...web, settings: webSettings },
        ]);

        // A path the project has already keeps its folder, so its settings; a new folder has none.
        const notes = realpathSync.native(tempDir());
        const grown = h.ok('project.update', {
            projectId: project.id,
            folders: [{ path: web.path }, { id: infra.id }, { path: notes }],
        }).project as Project;

        expect(grown.folders.map(folder => folder.settings)).toEqual([webSettings, infraSettings, undefined]);

        h.ok('project.updateFolder', {
            projectId: project.id,
            folderId: grown.folders[2].id,
            settings: { baseBranch: 'trunk' },
        });
        expect(settingsOf(h, project.id, web.id)).toEqual(webSettings);
        expect(settingsOf(h, project.id, infra.id)).toEqual(infraSettings);

        const shrunk = h.ok('project.update', { projectId: project.id, folders: [{ id: web.id }, { id: infra.id }] })
            .project as Project;

        expect(shrunk.folders.map(folder => folder.settings)).toEqual([webSettings, infraSettings]);

        const other = h.openRepo('other');

        h.ok('project.reorder', { projectIds: [other.id, project.id] });
        expect(settingsOf(h, project.id, web.id)).toEqual(webSettings);

        await h.stop();

        const second = await restartHarness(h);

        harnesses.push(second);
        expect(projectOf(second, project.id).folders).toEqual([
            { ...web, settings: webSettings },
            { ...infra, settings: infraSettings },
        ]);
    });

    test('go with a folder that is moved to another place on the disk: it is the same folder of the project', async () => {
        const { h, project, web, infra } = await twoFolders();
        const settings = { baseBranch: 'origin/main', setup: { files: ['.env'], command: 'bun install' } };
        const elsewhere = realpathSync.native(tempDir());

        h.ok('project.updateFolder', { projectId: project.id, folderId: infra.id, settings });

        const moved = h.ok('project.update', {
            projectId: project.id,
            folders: [{ id: web.id }, { id: infra.id, path: elsewhere }],
        }).project as Project;

        expect(moved.folders[1]).toEqual({ id: infra.id, path: elsewhere, settings });
        expect(settingsOf(h, project.id, infra.id)).toEqual(settings);
    });

    test("belong to the project's row of the folder: the same folder in two projects has two sets, and removing one project leaves the other's", async () => {
        const h = await setup();
        const shared = h.openRepo('shared');
        const a = h.ok('project.add', { folders: [shared.path, h.openRepo('a-only').path], name: 'A' })
            .project as Project;
        const b = h.ok('project.add', { folders: [shared.path, h.openRepo('b-only').path], name: 'B' })
            .project as Project;

        expect([a.folders[0].path, b.folders[0].path]).toEqual([shared.path, shared.path]);
        expect(a.folders[0].id).not.toBe(b.folders[0].id);

        h.ok('project.updateFolder', {
            projectId: a.id,
            folderId: a.folders[0].id,
            settings: { baseBranch: 'develop', setup: { files: ['.env'] } },
        });
        h.ok('project.updateFolder', {
            projectId: b.id,
            folderId: b.folders[0].id,
            settings: { baseBranch: 'release' },
        });

        expect(settingsOf(h, a.id, a.folders[0].id)).toEqual({ baseBranch: 'develop', setup: { files: ['.env'] } });
        expect(settingsOf(h, b.id, b.folders[0].id)).toEqual({ baseBranch: 'release' });

        // A change of one project's folders writes that project's rows only.
        h.ok('project.update', { projectId: a.id, folders: [{ id: a.folders[1].id }, { id: a.folders[0].id }] });
        expect(settingsOf(h, b.id, b.folders[0].id)).toEqual({ baseBranch: 'release' });

        h.ok('project.delete', { projectId: a.id });
        expect(settingsOf(h, b.id, b.folders[0].id)).toEqual({ baseBranch: 'release' });
        expect(
            h.ok('project.add', { folders: [shared.path, a.folders[1].path], name: 'A again' }).project.folders[0]
                .settings
        ).toBeUndefined();
    });

    test('a project that never had settings reads as it did: its folders have an id and a path only', async () => {
        const h = await setup();
        const project = h.openRepo('plain');

        expect(projectOf(h, project.id).folders).toEqual([{ id: expect.stringMatching(/^fld_/), path: project.path }]);
        expect(projectOf(h, project.id).folders[0]).not.toHaveProperty('settings');
    });

    test('over HTTP the schema keeps null, drops what is not a setting, refuses a malformed command, and the limits answer with their own message', async () => {
        const { h, project, web } = await twoFolders();
        const post = async (settings: unknown) => {
            const response = await h.fetch('/v1/commands', {
                method: 'POST',
                body: JSON.stringify(
                    command('project.updateFolder', { projectId: project.id, folderId: web.id, settings })
                ),
            });

            return { status: response.status, body: await response.json() };
        };

        expect(
            (await post({ baseBranch: 'dev', setup: { files: ['.env'], command: 'make' }, engine: 'x' })).body
        ).toMatchObject({
            ok: true,
            data: {
                project: {
                    folders: [{ settings: { baseBranch: 'dev', setup: { files: ['.env'], command: 'make' } } }, {}],
                },
            },
        });
        expect((await post({ baseBranch: null, setup: null })).body).toMatchObject({
            ok: true,
            data: { project: { id: project.id } },
        });
        expect(settingsOf(h, project.id, web.id)).toBeUndefined();

        for (const settings of [{ baseBranch: 3 }, { setup: { command: 'x' } }, { setup: { files: 'a' } }, 'main']) {
            const { status, body } = await post(settings);

            expect(status, JSON.stringify(settings)).toBe(400);
            expect(body).toMatchObject({ ok: false, error: { code: 'invalid', message: 'The command is not valid' } });
        }

        // The limits and the paths are the daemon's to refuse, with a message that says which and that the person sees.
        const refusals: [unknown, string][] = [
            [{ baseBranch: '' }, 'The base branch is empty'],
            [{ setup: { files: ['../x'] } }, 'The file "../x" must not have a . or .. part'],
            [
                { setup: { files: Array.from({ length: 51 }, (_, index) => `f${index}`) } },
                'A setup lists at most 50 files',
            ],
            [{ setup: { files: [], command: 'x'.repeat(4001) } }, 'The command is longer than 4000 characters'],
        ];

        for (const [settings, message] of refusals) {
            const { status, body } = await post(settings);

            expect(status, message).toBe(400);
            expect(body).toMatchObject({ ok: false, error: { code: 'invalid', message } });
        }
    });
});

describe('GET /v1/projects/info', () => {
    test('needs the bearer token and does not shadow the project routes', async () => {
        const h = await setup();
        const project = h.openRepo();

        expect((await fetch(`${h.url}/v1/projects/info`)).status).toBe(401);
        expect((await h.fetch(`/v1/projects/${project.id}/snapshot`)).status).toBe(200);
    });

    test('lists every project in list order with each folder, its remote and branch, and the counts', async () => {
        const h = await setup();
        const repo = h.openRepo('repo');
        const bare = h.openRepo('bare');
        const gone = h.openRepo('gone');
        const plain = join(tempDir(), 'plain');
        const folderIds = (id: string) => projectOf(h, id).folders.map(folder => folder.id);

        mkdirSync(plain);
        h.ok('project.update', { projectId: bare.id, folders: [{ id: folderIds(bare.id)[0] }, { path: plain }] });
        git(repo.path, 'remote', 'add', 'origin', 'git@github.com:acme/app.git');
        // Where git goes for it is not what the repository is called.
        git(repo.path, 'config', 'url.git@elsewhere.example:x/y.git.insteadOf', 'git@github.com:acme/app.git');
        rmSync(gone.path, { recursive: true, force: true });
        h.ok('chat.create', { projectId: repo.id });
        h.ok('chat.create', { projectId: repo.id });
        h.fixtureTask({ projectId: repo.id, title: 'One' });

        const projects = await info(h);
        const [personalFolder] = folderIds(h.personal.id);
        const [repoFolder] = folderIds(repo.id);
        const [bareMain, bareNotes] = folderIds(bare.id);
        const [goneFolder] = folderIds(gone.id);

        expect(projects.map(entry => entry.projectId)).toEqual(
            rootSnapshot(h.store).projects.map(project => project.id)
        );
        expect(projects[0]).toEqual({
            projectId: h.personal.id,
            folders: [{ folderId: personalFolder, exists: true, branch: 'main', chats: 0 }],
            chats: 0,
            tasks: 0,
            activeRuns: 0,
        });
        expect(projects[1]).toEqual({
            projectId: repo.id,
            folders: [
                {
                    folderId: repoFolder,
                    exists: true,
                    remoteUrl: 'git@github.com:acme/app.git',
                    branch: 'main',
                    chats: 0,
                },
            ],
            chats: 2,
            tasks: 0,
            activeRuns: 0,
        });
        expect(projects[2]).toEqual({
            projectId: bare.id,
            folders: [
                { folderId: bareMain, exists: true, branch: 'main', chats: 0 },
                { folderId: bareNotes, exists: true, chats: 0 },
            ],
            chats: 0,
            tasks: 0,
            activeRuns: 0,
        });
        expect(projects[3]).toEqual({
            projectId: gone.id,
            folders: [{ folderId: goneFolder, exists: false, chats: 0 }],
            chats: 0,
            tasks: 0,
            activeRuns: 0,
        });
    });

    test('tells the branch a folder has checked out, and the short hash on a detached HEAD', async () => {
        const h = await setup();
        const project = h.openRepo('branches');
        const folder = projectOf(h, project.id).folders[0].id;
        const folderInfo = async () =>
            (await info(h))
                .find(entry => entry.projectId === project.id)
                ?.folders.find(entry => entry.folderId === folder);

        expect(await folderInfo()).toMatchObject({ branch: 'main' });
        expect(await folderInfo()).not.toHaveProperty('detached');

        git(project.path, 'checkout', '-q', '-b', 'feature/open-menu');
        expect(await folderInfo()).toMatchObject({ branch: 'feature/open-menu' });

        git(project.path, 'checkout', '-q', '--detach');
        expect(await folderInfo()).toMatchObject({
            branch: git(project.path, 'rev-parse', '--short', 'HEAD'),
            detached: true,
        });
    });

    test('has no branch for a folder that is not a repository, or that is gone', async () => {
        const h = await setup();
        const plain = h.openRepo('plain');
        const gone = h.openRepo('gone');
        const folders = (id: string) => projectOf(h, id).folders;

        // A folder in a temporary directory, away from any repository.
        const outside = join(tempDir(), 'outside');

        mkdirSync(outside);
        h.ok('project.update', { projectId: plain.id, folders: [{ path: outside }, { id: folders(plain.id)[0].id }] });
        rmSync(gone.path, { recursive: true, force: true });

        const projects = await info(h);
        const foldersOf = (id: string) => projects.find(entry => entry.projectId === id)!.folders;

        expect(foldersOf(plain.id).map(entry => entry.branch)).toEqual([undefined, 'main']);
        expect(foldersOf(gone.id)[0]).not.toHaveProperty('branch');
    });

    test('reads one project alone with ?project, and answers not found for one that is not there', async () => {
        const h = await setup();
        const first = h.openRepo('first');

        h.openRepo('second');

        const one = (await (await h.fetch(`/v1/projects/info?project=${first.id}`)).json()) as ProjectInfo[];

        expect(one.map(entry => entry.projectId)).toEqual([first.id]);
        expect(one[0].folders[0]).toMatchObject({ exists: true, branch: 'main' });
        expect((await info(h)).length).toBeGreaterThan(1);
        expect((await h.fetch('/v1/projects/info?project=prj_missing')).status).toBe(404);
    });

    test('a path that is a file and not a folder does not count as one', async () => {
        const h = await setup();
        const project = h.openRepo('flat');

        rmSync(project.path, { recursive: true, force: true });
        writeFileSync(project.path, 'not a folder');

        expect((await info(h)).find(entry => entry.projectId === project.id)?.folders).toEqual([
            { folderId: projectOf(h, project.id).folders[0].id, exists: false, chats: 0 },
        ]);
    });

    test.skipIf(process.platform === 'win32')(
        'reads the folders without stopping the daemon while git is slow',
        async () => {
            const h = await setup();

            ['a', 'b', 'c'].forEach(name => h.openRepo(name));

            // A git that takes 0.3 s to answer for the remote: four projects make over a second of waiting, which the daemon must spend on other work.
            const bin = tempDir('slow-git');
            const path = process.env.PATH;

            writeFileSync(join(bin, 'git'), `#!/bin/sh\n[ "$1" = config ] && sleep 0.3\nexec '${REAL_GIT}' "$@"\n`, {
                mode: 0o755,
            });
            process.env.PATH = `${bin}:${path}`;

            try {
                let ticks = 0;
                const timer = setInterval(() => ticks++, 10);
                const started = Date.now();
                const projects = await info(h);

                clearInterval(timer);
                expect(projects).toHaveLength(4);
                expect(Date.now() - started).toBeGreaterThan(900);
                // A daemon held up by git would tick only once the answer was out.
                expect(ticks).toBeGreaterThan(40);
            } finally {
                process.env.PATH = path;
            }
        }
    );

    test('counts the runs that have not finished', async () => {
        const { h, gate, project, task } = await busyProject('busy');

        expect((await info(h)).find(entry => entry.projectId === project.id)).toMatchObject({
            tasks: 0,
            activeRuns: 1,
        });
        gate.release(task.key);
        await waitFor(() => activeRuns(h, project.id) === 0, 'the run to finish');
        expect((await info(h)).find(entry => entry.projectId === project.id)).toMatchObject({
            tasks: 0,
            activeRuns: 0,
        });
    });
});

/**
 * Writes a new file into `dir` every 50 ms until `heard` holds: the file system may not report a change made right after a watch began, and a
 * test should not depend on that moment.
 */
async function writeUntil(dir: string, heard: () => boolean, what: string): Promise<void> {
    let last = 0;
    let written = 0;

    await waitFor(() => {
        if (heard()) {
            return true;
        }

        if (Date.now() - last >= 50) {
            last = Date.now();
            writeFileSync(join(dir, `change-${written++}.txt`), 'x');
        }

        return false;
    }, what);
}

describe('FolderWatchers', () => {
    test('unwatch stops calling back for a folder, and the folder can be watched again', async () => {
        const watchers = new FolderWatchers(20);
        const dir = tempDir('watched');
        let calls = 0;

        try {
            watchers.watch('key', dir, () => calls++);
            await writeUntil(dir, () => calls > 0, 'the first change');

            watchers.unwatch('key', dir);
            await Bun.sleep(100);

            const seen = calls;

            writeFileSync(join(dir, 'b.txt'), 'b');
            await Bun.sleep(150);
            expect(calls).toBe(seen);

            watchers.watch('key', dir, () => calls++);
            await writeUntil(dir, () => calls > seen, 'a change after watching again');

            // Unwatching what is not watched is harmless.
            watchers.unwatch('key', join(dir, 'nothing'));
        } finally {
            watchers.stop();
        }
    });

    test('a folder two keys watch calls back both, and keeps calling the one left after the other unwatched', async () => {
        const watchers = new FolderWatchers(20);
        const dir = tempDir('shared');
        const calls = { one: 0, two: 0 };

        try {
            watchers.watch('one', dir, () => calls.one++);
            watchers.watch('two', dir, () => calls.two++);
            await writeUntil(dir, () => calls.one > 0 && calls.two > 0, 'both to hear the change');

            watchers.unwatch('one', dir);
            await Bun.sleep(100);

            const seen = { ...calls };

            await writeUntil(dir, () => calls.two > seen.two, 'the one left to hear the change');
            await Bun.sleep(100);
            expect(calls.one).toBe(seen.one);
        } finally {
            watchers.stop();
        }
    });
});
