import { afterAll, afterEach, describe, expect, test } from 'bun:test';

import { upsertRun } from '../src/db/runs';
import { getWorkflowRun } from '../src/db/workflowRuns';
import { createChat } from '../src/domain/chats';
import { projectSnapshot } from '../src/domain/snapshots';
import { saveWorkflowCall, saveWorkflowRun } from '../src/domain/workflowRuns';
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
    const { chat } = h.ok('chat.create', { projectId: project.id });

    return { h, project, chat };
}

const count = (h: Harness, sql: string, ...params: string[]) =>
    (h.store.db.query(sql).get(...params) as { n: number }).n;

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
        const { h, project, chat } = await setup();
        const { runId } = h.ok('chat.send', {
            chatId: chat.id,
            text: 'Simplify the booking flow so users book in two steps',
        });

        await waitFor(() => h.run(runId).status === 'succeeded', 'the orchestrator to succeed', 8000);

        const before = projectSnapshot(h.store, project.id);
        const runIds = before.runs.map(run => run.id);
        const cursor = h.store.headCursor();

        expect(runIds.length).toBeGreaterThan(1);
        expect(before.tasks.length).toBeGreaterThan(0);

        h.ok('chat.delete', { chatId: chat.id });

        const after = projectSnapshot(h.store, project.id);

        expect(after.chats).toEqual([]);
        expect(after.runs).toEqual([]);
        expect(after.runTaskLinks).toEqual([]);
        expect(after.chatTaskLinks).toEqual([]);
        expect(after.tasks.map(task => task.id)).toEqual(before.tasks.map(task => task.id));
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
});
