import { afterAll, afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';

import { executeCommand } from '../src/commands';
import { getChat } from '../src/db/chats';
import { openDatabase } from '../src/db/connection';
import { MIGRATIONS } from '../src/db/migrations';
import { getProject, upsertProject } from '../src/db/projects';
import { DAY_MS } from '../src/domain/archiveRetention';
import { ArchiveRetentionService } from '../src/retention';
import {
    cleanTempDirs,
    command,
    git,
    makeRepo,
    restartHarness,
    ScriptEngine,
    scriptEngines,
    startHarness,
    tempDir,
    waitFor,
} from './helpers';

import type { Chat, ChatWorkspace, Project, Task } from '@clowdy/protocol';
import type { Harness } from './helpers';

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(harness => harness.stop()));
});
afterAll(cleanTempDirs);

async function start(...args: Parameters<typeof startHarness>): Promise<Harness> {
    const harness = await startHarness(...args);
    harnesses.push(harness);
    return harness;
}

function activity(harness: Harness, projectId: string, kind?: string) {
    return harness.store.db
        .query<
            { kind: string; data: string; folder_id: string | null; workspace_id: string | null },
            [string, string | null, string | null]
        >(
            'SELECT kind, data, folder_id, workspace_id FROM activity_events WHERE project_id = ? AND (? IS NULL OR kind = ?) ORDER BY id'
        )
        .all(projectId, kind ?? null, kind ?? null)
        .map(row => ({ ...row, data: JSON.parse(row.data) }));
}

test('keeps chat, worktree and agent measurements after archive cleanup and daemon restart', async () => {
    const engine = new ScriptEngine(async function* () {
        yield {
            type: 'usage',
            inputTokens: 120,
            outputTokens: 8,
            cache: { inputTokens: 120, readTokens: 90, writeTokens: 4 },
            costUsd: 0.02,
        };
        yield { type: 'usage', inputTokens: 20, outputTokens: 3 };
        yield { type: 'usage', costUsd: 0.01 };
        yield { type: 'done', result: 'Reply text' };
    });
    const h = await start({}, { engines: scriptEngines(engine), archiveRetention: false });
    const project = h.openRepo();
    const { chat } = (await h.okAsync('chat.create', {
        projectId: project.id,
        workspace: { mode: 'new' },
    })) as { chat: Chat };
    h.ok('chat.send', { chatId: chat.id, text: 'Private prompt text' });
    await waitFor(() => {
        const runId = getChat(h.store.db, chat.id)?.orchestratorRunId;
        return runId && h.run(runId).status === 'succeeded';
    }, 'the worktree and agent run to finish');
    h.ok('chat.setArchived', { chatId: chat.id, archived: true });

    const workspaceId = chat.workspace!.id;
    const before = activity(h, project.id);
    expect(before).toEqual(
        expect.arrayContaining([
            expect.objectContaining({ kind: 'chat.created', data: { chatKind: 'root' }, workspace_id: workspaceId }),
            expect.objectContaining({ kind: 'chat.message', data: {}, workspace_id: workspaceId }),
            expect.objectContaining({ kind: 'workspace.ready', data: {}, workspace_id: workspaceId }),
            expect.objectContaining({ kind: 'chat.archived', data: {}, workspace_id: workspaceId }),
            expect.objectContaining({ kind: 'run.transition', data: expect.objectContaining({ to: 'running' }) }),
            expect.objectContaining({ kind: 'run.transition', data: expect.objectContaining({ to: 'succeeded' }) }),
        ])
    );
    expect(before.filter(row => row.kind === 'run.usage').map(row => row.data)).toEqual([
        {
            engine: 'fake',
            inputTokens: 120,
            outputTokens: 8,
            cacheInputTokens: 120,
            cacheReadTokens: 90,
            cacheWriteTokens: 4,
            costUsd: 0.02,
        },
        { engine: 'fake', inputTokens: 20, outputTokens: 3 },
        { engine: 'fake', costUsd: 0.01 },
    ]);
    expect(JSON.stringify(before)).not.toMatch(/Private prompt text|Reply text/);

    h.store.db.query('UPDATE chats SET archived_at = ? WHERE id = ?').run(Date.now() - 10 * DAY_MS, chat.id);
    const retention = new ArchiveRetentionService(h.store, () => h.daemon.services, { log: () => undefined });
    expect((await retention.sweep()).chats).toBe(1);
    expect(getChat(h.store.db, chat.id)).toBeUndefined();
    await h.stop();
    harnesses.pop();

    const restarted = await restartHarness(h, { archiveRetention: false });
    harnesses.push(restarted);
    expect(activity(restarted, project.id)).toEqual(before);
});

test('an explicit worktree directory is the recorded place of a run and its native sub-agent', async () => {
    const h = await start();
    const checkout = makeRepo(tempDir('activity-repository'));
    const { project } = h.ok('project.add', {
        name: 'Two folders',
        folders: [tempDir('activity-main'), checkout],
    }) as { project: Project };
    const folderId = project.folders[1]!.id;
    const path = join(tempDir('activity-worktree'), 'checkout');
    git(checkout, 'worktree', 'add', '-q', '-b', 'activity-branch', path);
    const { workspace } = h.ok('workspace.open', { projectId: project.id, folderId, path }) as {
        workspace: ChatWorkspace;
    };
    const { chat } = h.ok('chat.create', { projectId: project.id }) as { chat: Chat };
    const { runs } = h.daemon.services;
    const run = runs.createRun({ project, chatId: chat.id, role: 'orchestrator', summary: 'Inspect', cwd: path });
    runs.setStatus(run.id, 'running');
    const native = runs.createNative(run, { name: 'Inspector', summary: 'Inspect' });
    runs.addUsage(run.id, { inputTokens: 7 });

    const place = { chat_id: chat.id, folder_id: folderId, workspace_id: workspace.id, workspace_ready: 1 };
    expect(
        h.store.db
            .query(`
                SELECT kind, run_id, chat_id, folder_id, workspace_id, workspace_ready
                FROM activity_events WHERE project_id = ? AND run_id IS NOT NULL ORDER BY id
            `)
            .all(project.id)
    ).toEqual([
        { ...place, kind: 'run.created', run_id: run.id },
        { ...place, kind: 'run.transition', run_id: run.id },
        { ...place, kind: 'run.created', run_id: native.id },
        { ...place, kind: 'run.usage', run_id: run.id },
    ]);
});

test('a run in an unregistered directory has a chat but no recorded place', async () => {
    const h = await start();
    const opened = h.openRepo();
    const project = getProject(h.store.db, opened.id)!;
    const { chat } = h.ok('chat.create', { projectId: project.id }) as { chat: Chat };
    const run = h.daemon.services.runs.createRun({
        project,
        chatId: chat.id,
        role: 'orchestrator',
        summary: 'Inspect',
        cwd: tempDir('activity-external'),
    });

    expect(
        h.store.db
            .query(`
                SELECT chat_id, folder_id, workspace_id, workspace_ready
                FROM activity_events WHERE run_id = ? AND kind = 'run.created'
            `)
            .get(run.id)
    ).toEqual({ chat_id: chat.id, folder_id: null, workspace_id: null, workspace_ready: null });
});

test('a retried command and repeated archive request leave one observation of each change', async () => {
    const h = await start();
    const projectId = h.personal.id;
    const create = command('chat.create', { projectId });
    const first = executeCommand(h.daemon.services, create);
    expect(executeCommand(h.daemon.services, create)).toEqual(first);
    if (!first.ok) throw new Error(first.error.message);
    const { id: chatId } = (first.data as { chat: Chat }).chat;

    h.ok('chat.setArchived', { chatId, archived: true });
    h.ok('chat.setArchived', { chatId, archived: true });
    h.ok('chat.setArchived', { chatId, archived: false });
    expect(activity(h, projectId).map(row => row.kind)).toEqual(['chat.created', 'chat.archived', 'chat.restored']);
});

test('keeps task category transitions after a task is reopened, canceled and deleted', async () => {
    const h = await start();
    const projectId = h.personal.id;
    const statuses = h.statuses(projectId);
    const status = (category: string) => statuses.find(candidate => candidate.category === category)!.id;
    const { task } = h.ok('task.create', { projectId, title: 'Private task title' }) as { task: Task };

    h.ok('task.update', { taskId: task.id, statusId: status('active') });
    h.ok('task.update', { taskId: task.id, statusId: status('review') });
    h.ok('task.update', { taskId: task.id, statusId: status('done') });
    h.ok('task.update', { taskId: task.id, statusId: status('active') });
    h.ok('task.archive', { taskId: task.id, cancel: true });
    h.ok('task.delete', { taskId: task.id });

    expect(activity(h, projectId).map(row => [row.kind, row.data])).toEqual([
        ['task.created', { status: 'todo' }],
        ['task.transition', { from: 'todo', to: 'active' }],
        ['task.transition', { from: 'active', to: 'review' }],
        ['task.transition', { from: 'review', to: 'done' }],
        ['task.transition', { from: 'done', to: 'active' }],
        ['task.transition', { from: 'active', to: 'canceled' }],
    ]);
});

test('upgrading an existing database starts collecting from the next real action', async () => {
    const dataDir = tempDir('activity-upgrade');
    const now = Date.now();
    const project: Project = {
        id: 'prj_prior',
        name: 'Existing space',
        folders: [],
        taskPrefix: 'PAST',
        settings: {},
        createdAt: now,
        position: 0,
    };
    const old = openDatabase(
        join(dataDir, 'clowdy.db'),
        MIGRATIONS.filter(migration => migration.version < 70)
    );
    try {
        upsertProject(old, project);
        old.query(
            "INSERT INTO chats (id, project_id, title, mode, created_at, updated_at) VALUES (?, ?, 'Previous work', 'autopilot', ?, ?)"
        ).run('cht_prior', project.id, now, now);
    } finally {
        old.close();
    }

    const h = await start({ dataDir });
    expect(activity(h, project.id)).toEqual([]);
    const collection = h.store.db.query<{ started_at: number }, []>('SELECT started_at FROM activity_collection').get();
    expect(collection?.started_at).toBeGreaterThanOrEqual(now);
    h.ok('chat.setArchived', { chatId: 'cht_prior', archived: true });
    expect(activity(h, project.id).map(row => row.kind)).toEqual(['chat.archived']);
});
