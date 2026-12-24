import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { defaultAutopilotPolicy, preferencesFromAutopilotPolicy } from '@clowdy/protocol';

import { upsertRun } from '../src/db/runs';
import { getWorkflowRun } from '../src/db/workflowRuns';
import { createChat } from '../src/domain/chats';
import { projectSnapshot } from '../src/domain/snapshots';
import { saveWorkflowCall, saveWorkflowRun } from '../src/domain/workflowRuns';
import { ORPHAN_WORKER_REASON, recoverWorkflows } from '../src/workflows';
import { cleanTempDirs, type Harness, startHarness, waitFor } from './helpers';

import type { WorkflowRun } from '@clowdy/protocol';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

async function setup() {
    const h = await startHarness();

    harnesses.push(h);

    const project = h.openRepo();
    const backend = await h.useTaskBackend(project.id);
    h.ok('project.update', {
        projectId: project.id,
        settings: {
            autopilotProfiles: {
                safe: { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')), grill: false },
            },
        },
    });
    const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'autopilot' });

    return { h, project, chat, backend };
}

const count = (h: Harness, sql: string, ...params: string[]) =>
    (h.store.db.query(sql).get(...params) as { n: number }).n;

const limits = {
    maxConcurrentAgents: 8,
    maxAgentCalls: 100,
    runTimeoutMs: 1000,
    callTimeoutMs: 1000,
    maxRecoveries: 3,
};

/** A run of the chat, with a call, and `workers` worker chats for it (the second one has a thread of its own). */
function startRun(h: Harness, projectId: string, originChatId: string, id: string, workers = 2) {
    const run: WorkflowRun = {
        id,
        projectId,
        originChatId,
        name: 'review-change',
        description: 'Review',
        phases: [],
        sourceHash: 'ab'.repeat(32),
        state: 'running',
        limits,
        folder: '/work',
        recoveries: 0,
        notice: 'pending',
        createdAt: Date.now(),
    };

    h.store.tx(() => {
        saveWorkflowRun(h.store, run, 'return null;');
        saveWorkflowCall(h.store, id, {
            index: 0,
            key: 'k',
            prompt: 'p',
            options: { onRestart: 'rerun' },
            state: 'running',
            attempts: 1,
            chats: [],
            createdAt: Date.now(),
        });
    });

    return Array.from({ length: workers }, (_, call) =>
        createChat(h.store, {
            projectId,
            title: `worker ${call}`,
            parentChatId: originChatId,
            workflowRunId: id,
            workflowCall: call,
        })
    );
}

describe('chat.delete', () => {
    test('removes an empty chat and announces it', async () => {
        const { h, project, chat } = await setup();
        const cursor = h.store.headCursor();

        h.ok('chat.delete', { chatId: chat.id });

        expect(projectSnapshot(h.store, project.id).chats).toEqual([]);
        expect(h.events(cursor).map(event => event.data)).toEqual([
            { type: 'chat.deleted', chatId: chat.id, runIds: [] },
        ]);
    });

    test('removes a finished chat with its runs, streams and links, and keeps the tasks', async () => {
        const { h, project, chat, backend } = await setup();
        const { runId } = h.ok('chat.send', {
            chatId: chat.id,
            text: 'Simplify the booking flow so users book in two steps',
        });

        await waitFor(() => h.run(runId).status === 'succeeded', 'the orchestrator to succeed', 8000);

        const before = projectSnapshot(h.store, project.id, undefined, backend.worker);
        const tasksBefore = (await backend.board()).tasks;
        const runIds = before.runs.map(run => run.id);
        const cursor = h.store.headCursor();

        expect(runIds.length).toBeGreaterThan(1);
        expect(tasksBefore.length).toBeGreaterThan(0);
        expect(before.chatTaskLinks.length).toBeGreaterThan(0);

        h.ok('chat.delete', { chatId: chat.id });

        const after = projectSnapshot(h.store, project.id, undefined, backend.worker);

        expect(after.chats).toEqual([]);
        expect(after.runs).toEqual([]);
        expect(after.runTaskLinks).toEqual([]);
        expect(after.chatTaskLinks).toEqual([]);
        expect((await backend.board()).tasks.map(task => task.id)).toEqual(tasksBefore.map(task => task.id));
        expect(count(h, 'SELECT COUNT(*) AS n FROM stream_items')).toBe(0);

        const [deleted] = h.events(cursor).map(event => event.data);

        expect(deleted).toMatchObject({ type: 'chat.deleted', chatId: chat.id });
        expect([...(deleted as { runIds: string[] }).runIds].sort()).toEqual([...runIds].sort());
    });

    test('keeps the other chats of the project', async () => {
        const { h, project, chat } = await setup();
        const { chat: other } = h.ok('chat.create', { projectId: project.id, title: 'Other' });

        h.ok('chat.delete', { chatId: chat.id });

        expect(projectSnapshot(h.store, project.id).chats.map(candidate => candidate.id)).toEqual([other.id]);
    });

    test("is refused while the chat's agents are working", async () => {
        const { h, project, chat } = await setup();
        const { runId } = h.ok('chat.send', {
            chatId: chat.id,
            text: 'Simplify the booking flow so users book in two steps',
        });
        const result = h.send('chat.delete', { chatId: chat.id });

        expect(result.ok).toBe(false);
        expect(result.ok ? '' : result.error.code).toBe('conflict');
        expect(projectSnapshot(h.store, project.id).chats.map(candidate => candidate.id)).toEqual([chat.id]);

        // Once the work is over the same command goes through.
        await waitFor(() => h.run(runId).status === 'succeeded', 'the orchestrator to succeed', 8000);
        h.ok('chat.delete', { chatId: chat.id });
        expect(projectSnapshot(h.store, project.id).chats).toEqual([]);
    });

    test('says so for a chat that does not exist', async () => {
        const { h } = await setup();
        const result = h.send('chat.delete', { chatId: 'cht_missing' });

        expect(result.ok ? '' : result.error.code).toBe('not_found');
    });
});

describe('chat.delete of a chat that started workflows', () => {
    /** A run of the chat in the state the daemon's own runs have while an agent works. */
    function working(h: Harness, projectId: string, chatId: string) {
        upsertRun(h.store.db, {
            id: `run_${chatId}`,
            projectId,
            rootRunId: `run_${chatId}`,
            chatId,
            role: 'orchestrator',
            name: 'Orchestrator 01',
            summary: '',
            status: 'running',
            engine: 'fake',
            createdAt: Date.now(),
        });
    }

    const chatIds = (h: Harness, projectId: string) =>
        projectSnapshot(h.store, projectId)
            .chats.map(chat => chat.id)
            .sort();

    test('takes the workers of its runs with it, their threads too, and the runs, calls and log lines, and announces each chat', async () => {
        const { h, project, chat } = await setup();
        const { chat: other } = h.ok('chat.create', { projectId: project.id });
        const [first, second] = startRun(h, project.id, chat.id, 'wfr_1');
        const [kept] = startRun(h, project.id, other.id, 'wfr_2', 1);
        const thread = createChat(h.store, { projectId: project.id, parentChatId: second.id });

        expect(chatIds(h, project.id)).toEqual([chat.id, other.id, first.id, second.id, thread.id, kept.id].sort());

        const cursor = h.store.headCursor();

        h.ok('chat.delete', { chatId: chat.id });

        expect(chatIds(h, project.id)).toEqual([other.id, kept.id].sort());
        expect(getWorkflowRun(h.store.db, 'wfr_1')).toBeUndefined();
        expect(count(h, 'SELECT COUNT(*) AS n FROM workflow_calls WHERE run_id = ?', 'wfr_1')).toBe(0);
        // The other chat's run, its call and its worker are left alone.
        expect(getWorkflowRun(h.store.db, 'wfr_2')).toBeDefined();
        expect(count(h, 'SELECT COUNT(*) AS n FROM workflow_calls WHERE run_id = ?', 'wfr_2')).toBe(1);

        const deleted = h
            .events(cursor)
            .flatMap(event => (event.data.type === 'chat.deleted' ? [event.data.chatId] : []));

        // The worker's thread goes before its worker, the workers before the chat that started them.
        expect(deleted).toEqual([thread.id, second.id, first.id, chat.id]);
    });

    test('takes the workers of a run that a worker started too', async () => {
        const { h, project, chat } = await setup();
        const [worker] = startRun(h, project.id, chat.id, 'wfr_1', 1);
        const [nested] = startRun(h, project.id, worker.id, 'wfr_nested', 1);

        h.ok('chat.delete', { chatId: chat.id });

        expect(chatIds(h, project.id)).toEqual([]);
        expect(getWorkflowRun(h.store.db, 'wfr_nested')).toBeUndefined();
        expect(nested.workflowRunId).toBe('wfr_nested');
    });

    test('cancels the run and stops a worker that is at work, then deletes the chat with its workers', async () => {
        const { h, project, chat } = await setup();
        const [, second] = startRun(h, project.id, chat.id, 'wfr_1');

        working(h, project.id, second.id);
        h.ok('chat.delete', { chatId: chat.id });

        expect(chatIds(h, project.id)).toEqual([]);
        expect(getWorkflowRun(h.store.db, 'wfr_1')).toBeUndefined();
    });

    test('is still refused while a thread that is no worker of its runs is at work, naming it, and then nothing is cancelled or deleted', async () => {
        const { h, project, chat } = await setup();
        const [first, second] = startRun(h, project.id, chat.id, 'wfr_1');
        const thread = createChat(h.store, { projectId: project.id, parentChatId: chat.id, title: 'Reader' });

        working(h, project.id, second.id);
        working(h, project.id, thread.id);

        const result = h.send('chat.delete', { chatId: chat.id });

        expect(result.ok).toBe(false);
        expect(result.ok ? '' : result.error.code).toBe('conflict');
        expect(result.ok ? '' : result.error.message).toBe(
            'The thread "Reader" below this chat is still working. Stop it first.'
        );
        expect(chatIds(h, project.id)).toEqual([chat.id, first.id, second.id, thread.id].sort());
        expect(getWorkflowRun(h.store.db, 'wfr_1')?.state).toBe('running');
        expect(h.run(`run_${second.id}`).status).toBe('running');
    });

    test('deleting the chat of a worker leaves the run it works for', async () => {
        const { h, project, chat } = await setup();
        const [first, second] = startRun(h, project.id, chat.id, 'wfr_1');

        h.ok('chat.delete', { chatId: first.id });

        expect(chatIds(h, project.id)).toEqual([chat.id, second.id].sort());
        expect(getWorkflowRun(h.store.db, 'wfr_1')).toBeDefined();
    });

    test('archiving the chat that started a run puts its workers away as it does its threads, and leaves the run', async () => {
        const { h, project, chat } = await setup();
        const [first] = startRun(h, project.id, chat.id, 'wfr_1', 1);

        h.ok('chat.setArchived', { chatId: chat.id, archived: true });

        expect(projectSnapshot(h.store, project.id).chats.find(candidate => candidate.id === first.id)).toHaveProperty(
            'archivedAt'
        );
        expect(getWorkflowRun(h.store.db, 'wfr_1')).toBeDefined();
    });

    test("archives the origin when a worker's turn has ended and a sub-agent inside it has not", async () => {
        const { h, project, chat } = await setup();
        const [worker] = startRun(h, project.id, chat.id, 'wfr_1', 1);
        const parentId = `run_${worker.id}`;

        upsertRun(h.store.db, {
            id: parentId,
            projectId: project.id,
            rootRunId: parentId,
            chatId: worker.id,
            role: 'orchestrator',
            name: 'Worker',
            summary: '',
            status: 'succeeded',
            engine: 'fake',
            createdAt: 1,
            finishedAt: 2,
        });
        upsertRun(h.store.db, {
            id: 'run_child',
            projectId: project.id,
            parentRunId: parentId,
            rootRunId: parentId,
            role: 'executor',
            origin: 'native',
            name: 'Sub-agent',
            summary: '',
            status: 'running',
            engine: 'fake',
            createdAt: 3,
        });

        h.ok('chat.setArchived', { chatId: chat.id, archived: true });

        expect(h.run('run_child').status).toBe('cancelled');
        expect(getWorkflowRun(h.store.db, 'wfr_1')?.state).toBe('cancelled');
        expect(h.store.db.query('SELECT archived_at FROM chats WHERE id = ?').get(chat.id)).toMatchObject({
            archived_at: expect.any(Number),
        });
    });
});

describe('workflow recovery on a restart', () => {
    test('cancels a worker that never started and leaves a later turn of a finished worker, and a normal thread', async () => {
        const { h, project, chat } = await setup();
        const [finished] = startRun(h, project.id, chat.id, 'wfr_done', 1);
        const [waiting] = startRun(h, project.id, chat.id, 'wfr_live', 1);
        const thread = createChat(h.store, { projectId: project.id, parentChatId: chat.id, title: 'Reader' });

        h.store.db.query(`UPDATE workflow_runs SET state = 'succeeded' WHERE id = 'wfr_done'`).run();
        h.store.db.query(`UPDATE workflow_calls SET state = 'succeeded' WHERE run_id = 'wfr_done'`).run();

        upsertRun(h.store.db, {
            id: 'run_follow',
            projectId: project.id,
            rootRunId: 'run_follow',
            chatId: finished.id,
            role: 'orchestrator',
            name: 'Worker',
            summary: '',
            status: 'queued',
            statusReason: 'Waiting for a free slot',
            engine: 'fake',
            createdAt: 1,
            startedAt: 1,
        });
        upsertRun(h.store.db, {
            id: 'run_orphan',
            projectId: project.id,
            rootRunId: 'run_orphan',
            chatId: waiting.id,
            role: 'orchestrator',
            name: 'Worker',
            summary: '',
            status: 'queued',
            statusReason: 'Waiting for a free slot',
            engine: 'fake',
            createdAt: 2,
        });
        upsertRun(h.store.db, {
            id: 'run_blocked',
            projectId: project.id,
            rootRunId: 'run_blocked',
            chatId: waiting.id,
            role: 'orchestrator',
            name: 'Worker',
            summary: '',
            status: 'blocked',
            statusReason: 'The agent is at its usage limit',
            engine: 'fake',
            createdAt: 3,
            startedAt: 3,
        });
        upsertRun(h.store.db, {
            id: 'run_thread',
            projectId: project.id,
            rootRunId: 'run_thread',
            chatId: thread.id,
            role: 'orchestrator',
            name: 'Reader',
            summary: '',
            status: 'queued',
            statusReason: 'Waiting for a free slot',
            engine: 'fake',
            createdAt: 4,
        });

        const { runs, queue, workflows } = h.daemon.services;

        recoverWorkflows({ store: h.store, runs, queue, workflows });

        expect(h.run('run_follow').status).toBe('queued');
        expect(h.run('run_thread').status).toBe('queued');
        expect(h.run('run_orphan')).toMatchObject({ status: 'cancelled', statusReason: ORPHAN_WORKER_REASON });
        expect(h.run('run_blocked')).toMatchObject({ status: 'cancelled', statusReason: ORPHAN_WORKER_REASON });
    });
});

describe('project.delete of a space with a workflow', () => {
    test('deletes the space when the only agents still working are workers of a live workflow', async () => {
        const { h, project, chat } = await setup();
        const [worker] = startRun(h, project.id, chat.id, 'wfr_1', 1);

        upsertRun(h.store.db, {
            id: `run_${worker.id}`,
            projectId: project.id,
            rootRunId: `run_${worker.id}`,
            chatId: worker.id,
            role: 'orchestrator',
            name: 'Worker',
            summary: '',
            status: 'running',
            engine: 'fake',
            createdAt: Date.now(),
        });

        expect(h.ok('project.delete', { projectId: project.id })).toEqual({ projectId: project.id });
        expect(h.store.db.query('SELECT id FROM projects WHERE id = ?').get(project.id)).toBeNull();
    });

    test('is refused while a thread that is not a worker is at work, and the workflow keeps running', async () => {
        const { h, project, chat } = await setup();
        const [worker] = startRun(h, project.id, chat.id, 'wfr_1', 1);
        const thread = createChat(h.store, { projectId: project.id, parentChatId: chat.id, title: 'Reader' });

        upsertRun(h.store.db, {
            id: `run_${worker.id}`,
            projectId: project.id,
            rootRunId: `run_${worker.id}`,
            chatId: worker.id,
            role: 'orchestrator',
            name: 'Worker',
            summary: '',
            status: 'running',
            engine: 'fake',
            createdAt: 1,
        });
        upsertRun(h.store.db, {
            id: `run_${thread.id}`,
            projectId: project.id,
            rootRunId: `run_${thread.id}`,
            chatId: thread.id,
            role: 'orchestrator',
            name: 'Reader',
            summary: '',
            status: 'running',
            engine: 'fake',
            createdAt: 2,
        });

        const result = h.send('project.delete', { projectId: project.id });

        expect(result.ok ? '' : result.error).toMatchObject({
            code: 'conflict',
            message: 'The agents of this space are still working. Stop them first.',
        });
        expect(getWorkflowRun(h.store.db, 'wfr_1')?.state).toBe('running');
        expect(h.run(`run_${worker.id}`).status).toBe('running');
    });
});
