import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import { deleteChatAndRuns, getChat, listWorkflowWorkers, upsertChat } from '../src/db/chats';
import { openDatabase } from '../src/db/connection';
import {
    appendWorkflowLog,
    countWorkflowCalls,
    countWorkflowCallsByState,
    countWorkflowLogs,
    countWorkflowRuns,
    getWorkflowCall,
    getWorkflowRun,
    getWorkflowSource,
    insertWorkflowRun,
    listWorkflowCalls,
    listWorkflowLogs,
    listWorkflowRuns,
    updateWorkflowRun,
    upsertWorkflowCall,
} from '../src/db/workflowRuns';
import { createChat } from '../src/domain/chats';
import { projectSnapshot } from '../src/domain/snapshots';
import { saveWorkflowCall, saveWorkflowRun, workflowRunDetail, workflowRunsPage } from '../src/domain/workflowRuns';
import { cleanTempDirs, type Harness, startHarness, tempDir } from './helpers';

import type { Database } from 'bun:sqlite';
import type { ClowdyEvent, WorkflowCall, WorkflowRun, WorkflowRunDetail, WorkflowRunsPage } from '@clowdy/protocol';

afterAll(cleanTempDirs);

const limits = {
    maxConcurrentAgents: 8,
    maxAgentCalls: 100,
    runTimeoutMs: 86_400_000,
    callTimeoutMs: 3_600_000,
    maxRecoveries: 3,
};
const SOURCE = "export const meta = { name: 'review-change' };\nreturn await agent('SECRET-PROMPT-TEXT');\n";

const aRun = (overrides: Partial<WorkflowRun> = {}): WorkflowRun => ({
    id: 'wfr_1',
    projectId: 'prj_1',
    originChatId: 'cht_1',
    name: 'review-change',
    description: 'Review a change and verify the findings',
    phases: [{ title: 'Review', detail: 'One review per area' }, { title: 'Verify' }],
    sourceHash: 'ab'.repeat(32),
    state: 'queued',
    limits,
    folder: '/work/repo',
    recoveries: 0,
    notice: 'pending',
    createdAt: 100,
    ...overrides,
});

const aCall = (index: number, overrides: Partial<WorkflowCall> = {}): WorkflowCall => ({
    index,
    key: `key-${index}`,
    prompt: `Review area ${index}`,
    options: { onRestart: 'rerun', selection: { engine: 'fake', mode: 'autopilot' } },
    state: 'queued',
    attempts: 0,
    chats: [],
    createdAt: 100 + index,
    ...overrides,
});

function seed(db: Database): void {
    const project = db.query('INSERT INTO projects (id, name, task_prefix, created_at) VALUES (?, ?, ?, ?)');

    project.run('prj_1', 'One', 'ONE', 1);
    project.run('prj_2', 'Two', 'TWO', 2);

    for (const [id, projectId] of [
        ['cht_1', 'prj_1'],
        ['cht_2', 'prj_1'],
        ['cht_3', 'prj_2'],
    ]) {
        upsertChat(db, { id, projectId, title: id, mode: 'autopilot', createdAt: 1, updatedAt: 1 });
    }
}

describe('workflow rows', () => {
    test('a run with its calls and log lines survives closing and reopening the database', () => {
        const path = join(tempDir(), 'clowdy.db');
        const first = openDatabase(path);

        seed(first);
        insertWorkflowRun(first, aRun({ args: { areas: ['a', 'b'] } }), SOURCE);
        updateWorkflowRun(
            first,
            aRun({
                args: { areas: ['a', 'b'] },
                state: 'succeeded',
                phase: 'Verify',
                result: ['found'],
                recoveries: 1,
                cancelRequestedAt: 190,
                notice: 'delivered',
                startedAt: 110,
                finishedAt: 200,
            })
        );
        upsertWorkflowCall(
            first,
            'wfr_1',
            aCall(0, {
                state: 'succeeded',
                attempts: 1,
                chats: ['cht_w1'],
                result: 'text answer',
                label: 'review:a',
                phase: 'Review',
                startedAt: 111,
                finishedAt: 150,
            })
        );
        // A structured call whose value is `null` has a result, unlike a call that has none yet.
        upsertWorkflowCall(
            first,
            'wfr_1',
            aCall(1, {
                state: 'succeeded',
                attempts: 2,
                chats: ['cht_w2', 'cht_w3'],
                result: null,
                options: {
                    onRestart: 'fail',
                    schema: { type: 'null' },
                    role: 'review',
                    selection: { engine: 'fake', model: 'm', effort: 'high', mode: 'autopilot' },
                },
            })
        );
        upsertWorkflowCall(
            first,
            'wfr_1',
            aCall(2, { state: 'succeeded', result: { ok: true }, replayedFrom: { runId: 'wfr_old', index: 5 } })
        );
        upsertWorkflowCall(first, 'wfr_1', aCall(3, { state: 'failed', attempts: 1, error: 'overloaded' }));
        appendWorkflowLog(first, 'wfr_1', { message: 'started', at: 120 });
        appendWorkflowLog(first, 'wfr_1', { message: 'verifying', phase: 'Verify', at: 130 });
        first.close();

        const db = openDatabase(path);
        const run = getWorkflowRun(db, 'wfr_1');

        expect(run).toEqual(
            aRun({
                args: { areas: ['a', 'b'] },
                state: 'succeeded',
                phase: 'Verify',
                result: ['found'],
                recoveries: 1,
                cancelRequestedAt: 190,
                notice: 'delivered',
                startedAt: 110,
                finishedAt: 200,
            })
        );
        // The script is kept as it was and is in no run the protocol describes.
        expect(getWorkflowSource(db, 'wfr_1')).toBe(SOURCE);
        expect(run).not.toHaveProperty('source');
        expect(listWorkflowCalls(db, 'wfr_1')).toEqual([
            aCall(0, {
                state: 'succeeded',
                attempts: 1,
                chats: ['cht_w1'],
                result: 'text answer',
                label: 'review:a',
                phase: 'Review',
                startedAt: 111,
                finishedAt: 150,
            }),
            aCall(1, {
                state: 'succeeded',
                attempts: 2,
                chats: ['cht_w2', 'cht_w3'],
                result: null,
                options: {
                    onRestart: 'fail',
                    schema: { type: 'null' },
                    role: 'review',
                    selection: { engine: 'fake', model: 'm', effort: 'high', mode: 'autopilot' },
                },
            }),
            aCall(2, { state: 'succeeded', result: { ok: true }, replayedFrom: { runId: 'wfr_old', index: 5 } }),
            aCall(3, { state: 'failed', attempts: 1, error: 'overloaded' }),
        ]);
        expect(getWorkflowCall(db, 'wfr_1', 1)).toHaveProperty('result', null);
        expect(getWorkflowCall(db, 'wfr_1', 3)).not.toHaveProperty('result');
        expect(getWorkflowCall(db, 'wfr_1', 9)).toBeUndefined();
        expect(listWorkflowLogs(db, 'wfr_1')).toEqual([
            { seq: 0, message: 'started', at: 120 },
            { seq: 1, message: 'verifying', phase: 'Verify', at: 130 },
        ]);
        db.close();
    });

    test('a run that was started without arguments has none, and one that succeeded with nothing has a null result', () => {
        const db = openDatabase(join(tempDir(), 'clowdy.db'));

        seed(db);
        insertWorkflowRun(db, aRun({ args: null }), SOURCE);
        expect(getWorkflowRun(db, 'wfr_1')).not.toHaveProperty('args');
        expect(getWorkflowRun(db, 'wfr_1')).not.toHaveProperty('result');

        updateWorkflowRun(db, aRun({ state: 'succeeded', result: null, finishedAt: 5 }));
        expect(getWorkflowRun(db, 'wfr_1')).toHaveProperty('result', null);
        db.close();
    });

    test('an update writes what changes while a run lives and never the script or what the run was made from', () => {
        const db = openDatabase(join(tempDir(), 'clowdy.db'));

        seed(db);
        insertWorkflowRun(db, aRun({ args: { x: 1 } }), SOURCE);

        const wrote = updateWorkflowRun(
            db,
            aRun({
                name: 'other',
                description: 'other',
                phases: [],
                sourceHash: 'cd'.repeat(32),
                args: { x: 2 },
                limits: { ...limits, maxAgentCalls: 1 },
                folder: '/elsewhere',
                originChatId: 'cht_2',
                projectId: 'prj_2',
                createdAt: 999,
                state: 'running',
                phase: 'Review',
                startedAt: 120,
            })
        );

        expect(wrote).toBe(true);
        expect(getWorkflowRun(db, 'wfr_1')).toEqual(
            aRun({ args: { x: 1 }, state: 'running', phase: 'Review', startedAt: 120 })
        );
        expect(getWorkflowSource(db, 'wfr_1')).toBe(SOURCE);
        expect(updateWorkflowRun(db, aRun({ id: 'wfr_missing' }))).toBe(false);
        expect(getWorkflowSource(db, 'wfr_missing')).toBeUndefined();
        db.close();
    });

    test('runs are listed newest first by project, by origin chat and by state, and counted, a page at a time', () => {
        const db = openDatabase(join(tempDir(), 'clowdy.db'));

        seed(db);
        insertWorkflowRun(db, aRun({ id: 'wfr_a', createdAt: 10 }), SOURCE);
        insertWorkflowRun(db, aRun({ id: 'wfr_b', createdAt: 20, originChatId: 'cht_2', state: 'running' }), SOURCE);
        // The same millisecond: the id breaks the tie, so a page never repeats or skips one.
        insertWorkflowRun(db, aRun({ id: 'wfr_c', createdAt: 30 }), SOURCE);
        insertWorkflowRun(db, aRun({ id: 'wfr_d', createdAt: 30, state: 'failed', error: 'boom' }), SOURCE);
        insertWorkflowRun(db, aRun({ id: 'wfr_e', projectId: 'prj_2', originChatId: 'cht_3', createdAt: 40 }), SOURCE);

        const ids = (runs: WorkflowRun[]) => runs.map(run => run.id);

        expect(ids(listWorkflowRuns(db, { projectId: 'prj_1' }))).toEqual(['wfr_d', 'wfr_c', 'wfr_b', 'wfr_a']);
        expect(ids(listWorkflowRuns(db, { projectId: 'prj_1', originChatId: 'cht_1' }))).toEqual([
            'wfr_d',
            'wfr_c',
            'wfr_a',
        ]);
        expect(ids(listWorkflowRuns(db, { originChatId: 'cht_3' }))).toEqual(['wfr_e']);
        expect(ids(listWorkflowRuns(db, { states: ['queued', 'running'] }))).toEqual([
            'wfr_e',
            'wfr_c',
            'wfr_b',
            'wfr_a',
        ]);
        expect(ids(listWorkflowRuns(db, { states: [] }))).toEqual([]);
        expect(countWorkflowRuns(db, { projectId: 'prj_1' })).toBe(4);
        expect(countWorkflowRuns(db, { projectId: 'prj_1', originChatId: 'cht_2' })).toBe(1);
        expect(countWorkflowRuns(db, { states: ['failed'] })).toBe(1);

        const first = listWorkflowRuns(db, { projectId: 'prj_1' }, { limit: 2 });
        const second = listWorkflowRuns(
            db,
            { projectId: 'prj_1' },
            { limit: 2, after: { createdAt: first[1].createdAt, id: first[1].id } }
        );

        expect(ids(first)).toEqual(['wfr_d', 'wfr_c']);
        expect(ids(second)).toEqual(['wfr_b', 'wfr_a']);
        db.close();
    });

    test('calls are listed by number a page at a time, counted by state, and a call is replaced whole at its number', () => {
        const db = openDatabase(join(tempDir(), 'clowdy.db'));

        seed(db);
        insertWorkflowRun(db, aRun(), SOURCE);
        insertWorkflowRun(db, aRun({ id: 'wfr_2' }), SOURCE);

        for (const index of [3, 0, 2, 1, 4])
            upsertWorkflowCall(db, 'wfr_1', aCall(index, { state: index < 2 ? 'succeeded' : 'queued' }));
        upsertWorkflowCall(db, 'wfr_2', aCall(0));

        expect(listWorkflowCalls(db, 'wfr_1').map(call => call.index)).toEqual([0, 1, 2, 3, 4]);
        expect(listWorkflowCalls(db, 'wfr_1', { limit: 2 }).map(call => call.index)).toEqual([0, 1]);
        expect(listWorkflowCalls(db, 'wfr_1', { limit: 2, after: 1 }).map(call => call.index)).toEqual([2, 3]);
        expect(listWorkflowCalls(db, 'wfr_1', { after: 4 })).toEqual([]);
        expect(countWorkflowCalls(db, 'wfr_1')).toBe(5);
        expect(countWorkflowCallsByState(db, 'wfr_1')).toEqual({
            queued: 3,
            running: 0,
            succeeded: 2,
            failed: 0,
            cancelled: 0,
            interrupted: 0,
        });

        // The same number again with another request: the call is that request now, and keeps only the time it was made.
        upsertWorkflowCall(
            db,
            'wfr_1',
            aCall(4, {
                key: 'other-key',
                prompt: 'Another prompt',
                state: 'running',
                attempts: 1,
                chats: ['cht_w'],
                startedAt: 500,
                createdAt: 9999,
            })
        );
        expect(getWorkflowCall(db, 'wfr_1', 4)).toEqual(
            aCall(4, {
                key: 'other-key',
                prompt: 'Another prompt',
                state: 'running',
                attempts: 1,
                chats: ['cht_w'],
                startedAt: 500,
                createdAt: 104,
            })
        );
        expect(countWorkflowCalls(db, 'wfr_1')).toBe(5);
        expect(() => upsertWorkflowCall(db, 'wfr_missing', aCall(0))).toThrow();
        db.close();
    });

    test('log lines are numbered from 0 within their run', () => {
        const db = openDatabase(join(tempDir(), 'clowdy.db'));

        seed(db);
        insertWorkflowRun(db, aRun(), SOURCE);
        insertWorkflowRun(db, aRun({ id: 'wfr_2' }), SOURCE);

        expect(appendWorkflowLog(db, 'wfr_1', { message: 'one', at: 1 })).toEqual({ seq: 0, message: 'one', at: 1 });
        expect(appendWorkflowLog(db, 'wfr_1', { message: 'two', phase: 'Review', at: 2 })).toEqual({
            seq: 1,
            message: 'two',
            phase: 'Review',
            at: 2,
        });
        expect(appendWorkflowLog(db, 'wfr_2', { message: 'other', at: 3 }).seq).toBe(0);
        expect(listWorkflowLogs(db, 'wfr_1').map(line => line.message)).toEqual(['one', 'two']);
        expect(countWorkflowLogs(db, 'wfr_1')).toBe(2);
        expect(() => appendWorkflowLog(db, 'wfr_missing', { message: 'x', at: 1 })).toThrow();
        db.close();
    });

    test('the runs, calls and log lines of a chat go with the chat, the others stay, and the project takes everything', () => {
        const db = openDatabase(join(tempDir(), 'clowdy.db'));

        seed(db);

        for (const [id, chat, project] of [
            ['wfr_1', 'cht_1', 'prj_1'],
            ['wfr_2', 'cht_2', 'prj_1'],
            ['wfr_3', 'cht_3', 'prj_2'],
        ]) {
            insertWorkflowRun(db, aRun({ id, originChatId: chat, projectId: project }), SOURCE);
            upsertWorkflowCall(db, id, aCall(0));
            appendWorkflowLog(db, id, { message: 'x', at: 1 });
        }

        const left = (table: string, runId: string) =>
            (db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE run_id = ?`).get(runId) as { n: number }).n;

        deleteChatAndRuns(db, 'cht_1');
        expect(getWorkflowRun(db, 'wfr_1')).toBeUndefined();
        expect([left('workflow_calls', 'wfr_1'), left('workflow_logs', 'wfr_1')]).toEqual([0, 0]);
        expect(getWorkflowRun(db, 'wfr_2')).toBeDefined();
        expect([left('workflow_calls', 'wfr_2'), left('workflow_logs', 'wfr_2')]).toEqual([1, 1]);

        db.query('DELETE FROM projects WHERE id = ?').run('prj_2');
        expect(getWorkflowRun(db, 'wfr_3')).toBeUndefined();
        expect([left('workflow_calls', 'wfr_3'), left('workflow_logs', 'wfr_3')]).toEqual([0, 0]);
        db.close();
    });

    test('the run and the call of a worker are written when its chat is made and nothing changes them', () => {
        const db = openDatabase(join(tempDir(), 'clowdy.db'));

        seed(db);

        const worker = {
            id: 'cht_w',
            projectId: 'prj_1',
            title: 'Worker',
            mode: 'autopilot' as const,
            workflowRunId: 'wfr_1',
            workflowCall: 0,
            createdAt: 2,
            updatedAt: 2,
        };

        upsertChat(db, worker);
        // Call 0 is a number like any other: it is kept, not mistaken for none.
        expect(getChat(db, 'cht_w')).toMatchObject({ workflowRunId: 'wfr_1', workflowCall: 0 });
        expect(getChat(db, 'cht_1')).not.toHaveProperty('workflowRunId');
        expect(getChat(db, 'cht_1')).not.toHaveProperty('workflowCall');
        expect(getChat(db, 'cht_w')).not.toHaveProperty('parentChatId');

        upsertChat(db, { ...worker, title: 'Renamed', workflowRunId: 'wfr_2', workflowCall: 7 });
        expect(getChat(db, 'cht_w')).toMatchObject({ title: 'Renamed', workflowRunId: 'wfr_1', workflowCall: 0 });

        const { workflowRunId: _run, workflowCall: _call, ...plain } = worker;

        upsertChat(db, plain);
        expect(getChat(db, 'cht_w')).toMatchObject({ workflowRunId: 'wfr_1', workflowCall: 0 });
        db.close();
    });

    test('the workers of the runs a set of chats started are found through the runs, oldest first, and only those', () => {
        const db = openDatabase(join(tempDir(), 'clowdy.db'));

        seed(db);
        insertWorkflowRun(db, aRun({ id: 'wfr_1', originChatId: 'cht_1' }), SOURCE);
        insertWorkflowRun(db, aRun({ id: 'wfr_2', originChatId: 'cht_2' }), SOURCE);

        const worker = (id: string, workflowRunId: string, createdAt: number) =>
            upsertChat(db, {
                id,
                projectId: 'prj_1',
                title: id,
                mode: 'autopilot',
                workflowRunId,
                workflowCall: 0,
                createdAt,
                updatedAt: createdAt,
            });

        worker('cht_w2', 'wfr_1', 20);
        worker('cht_w1', 'wfr_1', 10);
        worker('cht_w3', 'wfr_2', 30);

        const ids = (chatIds: string[]) => listWorkflowWorkers(db, chatIds).map(chat => chat.id);

        expect(ids(['cht_1'])).toEqual(['cht_w1', 'cht_w2']);
        expect(ids(['cht_1', 'cht_2'])).toEqual(['cht_w1', 'cht_w2', 'cht_w3']);
        expect(ids(['cht_3'])).toEqual([]);
        expect(ids([])).toEqual([]);
        db.close();
    });
});

describe('workflow runs in the daemon', () => {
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

    const eventsOf = (h: Harness, after: number): ClowdyEvent[] => h.events(after);

    test('saving a run and a call writes them and announces them, in the transaction of the caller', async () => {
        const { h, project, chat } = await setup();
        const run = aRun({ projectId: project.id, originChatId: chat.id });
        const cursor = h.store.headCursor();

        h.store.tx(() => {
            saveWorkflowRun(h.store, run, SOURCE);
            saveWorkflowCall(h.store, run.id, aCall(0));
            saveWorkflowRun(h.store, { ...run, state: 'running', startedAt: 101 });
            saveWorkflowCall(h.store, run.id, aCall(0, { state: 'running', attempts: 1, chats: ['cht_w'] }));
        });

        const events = eventsOf(h, cursor);

        expect(events.map(event => [event.projectId, event.data.type])).toEqual([
            [project.id, 'workflow.run.upserted'],
            [project.id, 'workflow.call.upserted'],
            [project.id, 'workflow.run.upserted'],
            [project.id, 'workflow.call.upserted'],
        ]);
        expect(events[0].data).toEqual({ type: 'workflow.run.upserted', run });
        expect(events[2].data).toEqual({
            type: 'workflow.run.upserted',
            run: { ...run, state: 'running', startedAt: 101 },
        });
        expect(events[3].data).toEqual({
            type: 'workflow.call.upserted',
            runId: run.id,
            call: aCall(0, { state: 'running', attempts: 1, chats: ['cht_w'] }),
        });
        // The script is stored with the run and is in no event, and an update that passes none keeps it.
        expect(JSON.stringify(events)).not.toContain('SECRET-PROMPT-TEXT');
        expect(getWorkflowSource(h.store.db, run.id)).toBe(SOURCE);
        expect(getWorkflowRun(h.store.db, run.id)).toMatchObject({ state: 'running' });
    });

    test('a run that is saved in a transaction that fails is neither written nor announced', async () => {
        const { h, project, chat } = await setup();
        const cursor = h.store.headCursor();

        expect(() =>
            h.store.tx(() => {
                saveWorkflowRun(h.store, aRun({ projectId: project.id, originChatId: chat.id }), SOURCE);
                throw new Error('rolled back');
            })
        ).toThrow('rolled back');
        expect(getWorkflowRun(h.store.db, 'wfr_1')).toBeUndefined();
        expect(eventsOf(h, cursor)).toEqual([]);
    });

    test('a run that is not there needs its script, and a call needs its run', async () => {
        const { h, project, chat } = await setup();

        expect(() =>
            h.store.tx(() => saveWorkflowRun(h.store, aRun({ projectId: project.id, originChatId: chat.id })))
        ).toThrow('needs its script');
        expect(() => h.store.tx(() => saveWorkflowCall(h.store, 'wfr_missing', aCall(0)))).toThrow('wfr_missing');
    });

    test('a worker chat is made with its run and call, root and in autopilot, and its chat.upserted carries both', async () => {
        const { h, project, chat } = await setup();

        h.store.tx(() => saveWorkflowRun(h.store, aRun({ projectId: project.id, originChatId: chat.id }), SOURCE));

        const cursor = h.store.headCursor();
        const worker = createChat(h.store, {
            projectId: project.id,
            title: 'review:a',
            workflowRunId: 'wfr_1',
            workflowCall: 0,
        });

        expect(worker).toMatchObject({ mode: 'autopilot', workflowRunId: 'wfr_1', workflowCall: 0 });
        expect(worker).not.toHaveProperty('parentChatId');

        const upserted = eventsOf(h, cursor).find(event => event.data.type === 'chat.upserted');

        expect(upserted?.data).toMatchObject({
            type: 'chat.upserted',
            chat: { id: worker.id, workflowRunId: 'wfr_1', workflowCall: 0 },
        });
        // The snapshot lists it as any other chat: the client is the one that leaves workers out of the Agents list.
        expect(projectSnapshot(h.store, project.id).chats.find(candidate => candidate.id === worker.id)).toMatchObject({
            workflowRunId: 'wfr_1',
            workflowCall: 0,
        });
    });

    test('a worker chat is refused without its call, as a thread, for a run of another project, or with a call that is not a number from 0', async () => {
        const { h, project, chat } = await setup();
        const other = h.openRepo('other');

        h.store.tx(() => saveWorkflowRun(h.store, aRun({ projectId: project.id, originChatId: chat.id }), SOURCE));

        const make = (input: Record<string, unknown>) => () => createChat(h.store, { projectId: project.id, ...input });

        expect(make({ workflowRunId: 'wfr_1' })).toThrow('together');
        expect(make({ workflowCall: 0 })).toThrow('together');
        expect(make({ workflowRunId: 'wfr_1', workflowCall: 0, parentChatId: chat.id })).toThrow('no thread');
        expect(make({ workflowRunId: 'wfr_1', workflowCall: -1 })).toThrow('from 0');
        expect(make({ workflowRunId: 'wfr_1', workflowCall: 1.5 })).toThrow('from 0');
        expect(make({ workflowRunId: 'wfr_missing', workflowCall: 0 })).toThrow('wfr_missing');
        expect(() => createChat(h.store, { projectId: other.id, workflowRunId: 'wfr_1', workflowCall: 0 })).toThrow(
            'wfr_1'
        );
    });

    describe('the read routes', () => {
        async function seeded() {
            const context = await setup();
            const { h, project, chat } = context;
            const { chat: second } = h.ok('chat.create', { projectId: project.id });

            h.store.tx(() => {
                saveWorkflowRun(
                    h.store,
                    aRun({ id: 'wfr_A', projectId: project.id, originChatId: chat.id, createdAt: 10, args: { n: 1 } }),
                    SOURCE
                );
                saveWorkflowRun(
                    h.store,
                    aRun({
                        id: 'wfr_B',
                        projectId: project.id,
                        originChatId: second.id,
                        createdAt: 20,
                        state: 'running',
                        startedAt: 21,
                    }),
                    SOURCE
                );
                saveWorkflowRun(
                    h.store,
                    aRun({
                        id: 'wfr_C',
                        projectId: project.id,
                        originChatId: chat.id,
                        createdAt: 30,
                        state: 'succeeded',
                        result: null,
                        finishedAt: 40,
                    }),
                    SOURCE
                );

                for (const index of [2, 0, 1])
                    saveWorkflowCall(h.store, 'wfr_C', aCall(index, { state: 'succeeded', result: `answer ${index}` }));

                appendWorkflowLog(h.store.db, 'wfr_C', { message: 'first', at: 31 });
                appendWorkflowLog(h.store.db, 'wfr_C', { message: 'second', phase: 'Verify', at: 32 });
            });

            return { ...context, second };
        }

        const get = async <T>(h: Harness, path: string): Promise<{ status: number; body: T }> => {
            const response = await h.fetch(path);

            return { status: response.status, body: (await response.json()) as T };
        };

        test('the list of a project is newest first, can be narrowed to the chat that started the runs, and has no script', async () => {
            const { h, project, chat, second } = await seeded();
            const all = await get<WorkflowRunsPage>(h, `/v1/projects/${project.id}/workflow-runs`);

            expect(all.status).toBe(200);
            expect(all.body.runs.map(run => run.id)).toEqual(['wfr_C', 'wfr_B', 'wfr_A']);
            expect(all.body.total).toBe(3);
            expect(all.body).not.toHaveProperty('nextCursor');
            expect(all.body.runs[2]).toEqual(
                aRun({ id: 'wfr_A', projectId: project.id, originChatId: chat.id, createdAt: 10, args: { n: 1 } })
            );
            expect(JSON.stringify(all.body)).not.toContain('SECRET-PROMPT-TEXT');
            expect(JSON.stringify(all.body)).not.toContain('"source"');

            const ofChat = await get<WorkflowRunsPage>(h, `/v1/projects/${project.id}/workflow-runs?chatId=${chat.id}`);

            expect(ofChat.body.runs.map(run => run.id)).toEqual(['wfr_C', 'wfr_A']);
            expect(ofChat.body.total).toBe(2);
            expect(
                (
                    await get<WorkflowRunsPage>(h, `/v1/projects/${project.id}/workflow-runs?chatId=${second.id}`)
                ).body.runs.map(run => run.id)
            ).toEqual(['wfr_B']);
            expect(
                (await get<WorkflowRunsPage>(h, `/v1/projects/${project.id}/workflow-runs?chatId=cht_nobody`)).body
            ).toEqual({ runs: [], total: 0 });
        });

        test('the list is paged by a cursor that survives runs made between pages', async () => {
            const { h, project, chat } = await seeded();
            const first = await get<WorkflowRunsPage>(h, `/v1/projects/${project.id}/workflow-runs?limit=2`);

            expect(first.body.runs.map(run => run.id)).toEqual(['wfr_C', 'wfr_B']);
            expect(first.body.total).toBe(3);
            expect(first.body.nextCursor).toBeString();

            h.store.tx(() =>
                saveWorkflowRun(
                    h.store,
                    aRun({ id: 'wfr_D', projectId: project.id, originChatId: chat.id, createdAt: 50 }),
                    SOURCE
                )
            );

            const next = await get<WorkflowRunsPage>(
                h,
                `/v1/projects/${project.id}/workflow-runs?limit=2&cursor=${encodeURIComponent(first.body.nextCursor!)}`
            );

            expect(next.body.runs.map(run => run.id)).toEqual(['wfr_A']);
            expect(next.body.total).toBe(4);
            expect(next.body).not.toHaveProperty('nextCursor');
        });

        test('the list refuses a project that does not exist, a limit that is not a number and a cursor that is not one it gave', async () => {
            const { h, project } = await seeded();

            expect((await get(h, '/v1/projects/prj_missing/workflow-runs')).status).toBe(404);
            expect((await get(h, `/v1/projects/${project.id}/workflow-runs?limit=many`)).status).toBe(400);
            expect((await get(h, `/v1/projects/${project.id}/workflow-runs?cursor=nonsense`)).status).toBe(400);
        });

        test('one run comes with its calls by number and its log, and has no script', async () => {
            const { h, project, chat } = await seeded();
            const { status, body } = await get<WorkflowRunDetail>(h, '/v1/workflow-runs/wfr_C');

            expect(status).toBe(200);
            expect(body.run).toEqual(
                aRun({
                    id: 'wfr_C',
                    projectId: project.id,
                    originChatId: chat.id,
                    createdAt: 30,
                    state: 'succeeded',
                    result: null,
                    finishedAt: 40,
                })
            );
            expect(body.run).toHaveProperty('result', null);
            expect(body.calls.map(call => [call.index, call.result])).toEqual([
                [0, 'answer 0'],
                [1, 'answer 1'],
                [2, 'answer 2'],
            ]);
            expect(body.totalCalls).toBe(3);
            expect(body).not.toHaveProperty('nextCursor');
            expect(body.log).toEqual([
                { seq: 0, message: 'first', at: 31 },
                { seq: 1, message: 'second', phase: 'Verify', at: 32 },
            ]);
            expect(JSON.stringify(body)).not.toContain('SECRET-PROMPT-TEXT');
            expect(JSON.stringify(body)).not.toContain('"source"');
        });

        test('the calls of a run are paged by number', async () => {
            const { h } = await seeded();
            const first = await get<WorkflowRunDetail>(h, '/v1/workflow-runs/wfr_C?limit=2');

            expect(first.body.calls.map(call => call.index)).toEqual([0, 1]);
            expect(first.body.totalCalls).toBe(3);
            expect(first.body.nextCursor).toBe('1');
            expect(first.body.log).toHaveLength(2);

            const next = await get<WorkflowRunDetail>(
                h,
                `/v1/workflow-runs/wfr_C?limit=2&cursor=${first.body.nextCursor}`
            );

            expect(next.body.calls.map(call => call.index)).toEqual([2]);
            expect(next.body).not.toHaveProperty('nextCursor');
            expect((await get(h, '/v1/workflow-runs/wfr_C?cursor=x')).status).toBe(400);
        });

        test('a run that does not exist is not found, and the routes need the token', async () => {
            const { h, project } = await seeded();

            expect((await get(h, '/v1/workflow-runs/wfr_missing')).status).toBe(404);
            expect((await fetch(`${h.url}/v1/workflow-runs/wfr_C`)).status).toBe(401);
            expect((await fetch(`${h.url}/v1/projects/${project.id}/workflow-runs`)).status).toBe(401);
        });

        test('the domain reads the same as the routes', async () => {
            const { h, project } = await seeded();

            expect(workflowRunsPage(h.store, project.id, { limit: 1 }).runs.map(run => run.id)).toEqual(['wfr_C']);
            expect(workflowRunDetail(h.store, 'wfr_C').calls).toHaveLength(3);
        });
    });
});
