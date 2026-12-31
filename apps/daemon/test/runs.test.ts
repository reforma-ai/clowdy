import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
    ACTIVE_RUN_STATUSES,
    defaultAutopilotPolicy,
    isBusyRunStatus,
    isTerminalRunStatus,
    preferencesFromAutopilotPolicy,
    shownRunStatus,
} from '@clowdy/protocol';

import { getChat } from '../src/db/chats';
import { listItems } from '../src/db/items';
import { getProject } from '../src/db/projects';
import { listRuns, runningCounts, upsertRun } from '../src/db/runs';
import { createChat } from '../src/domain/chats';
import { appendItem } from '../src/domain/items';
import { projectSnapshot, rootSnapshot } from '../src/domain/snapshots';
import { EngineFailure } from '../src/errors';
import { openWorkPlanMessage, PULL_REQUEST_ATTRIBUTION_TURN, stripOpenWorkPlanMessage } from '../src/runs/prompts';
import { QUEUE_REASON } from '../src/runs/scheduler';
import { describeItem, threadState } from '../src/runs/threads';
import { BACKGROUND_REASON, canTransition, NEEDS_REASON, TRANSITIONS } from '../src/runs/transitions';
import {
    cleanTempDirs,
    GateEngine,
    gateEngines,
    Harness,
    latch,
    restartHarness,
    ScriptEngine,
    SHORT_TIMINGS,
    scriptEngines,
    startHarness,
    waitFor,
} from './helpers';

import type { BackgroundItem, ClowdyEvent, RunStatus, StreamItemBody, WorkPlan } from '@clowdy/protocol';
import type { ApprovalRequest } from '../src/engine/types';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

test('the agent checklist updates the live run without becoming a message and stays until the next message', async () => {
    const verify = latch();
    const clear = latch();
    const finish = latch();
    const followUp = latch();
    const reviewed: WorkPlan = { id: 'main', steps: [{ title: 'Review the change', status: 'completed' }] };
    let turn = 0;
    const engine = new ScriptEngine(async function* ({ signal }) {
        turn += 1;
        if (turn === 1) {
            yield {
                type: 'work_plan',
                plan: { id: 'main', steps: [{ title: 'Review the change', status: 'in_progress' }] },
            };
            await verify.wait(signal);
            yield { type: 'work_plan', plan: reviewed };
            yield { type: 'work_plan', plan: { id: 'other', steps: [] } };
            await clear.wait(signal);
            yield { type: 'work_plan', plan: { id: 'main', steps: [] } };
            await finish.wait(signal);
            yield { type: 'work_plan', plan: reviewed };
            yield { type: 'done', result: 'Reviewed' };
            return;
        }
        await followUp.wait(signal);
        yield { type: 'done', result: 'Followed up' };
    });
    const h = await startHarness({}, { engines: scriptEngines(engine) });
    harnesses.push(h);
    const { id: projectId } = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId, mode: 'default' });
    const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Check the change' });

    await waitFor(() => h.run(runId).workPlan?.steps[0]?.status === 'in_progress', 'the checklist to arrive');
    expect(rootSnapshot(h.store).activity?.runs.find(run => run.id === runId)?.workPlan).toEqual({
        id: 'main',
        steps: [{ title: 'Review the change', status: 'in_progress' }],
    });
    verify.release();
    await waitFor(() => h.run(runId).workPlan?.steps[0]?.status === 'completed', 'the checklist to update');

    const published = h
        .events()
        .filter(event => event.data.type === 'run.upserted' && event.data.run.id === runId)
        .at(-1)?.data;
    expect(published).toMatchObject({ type: 'run.upserted', run: { workPlan: reviewed } });
    expect(listItems(h.store.db, runId, 0).map(item => item.body.kind)).toEqual(['user']);

    clear.release();
    await waitFor(() => h.run(runId).workPlan === undefined, 'the provider to clear the checklist');
    finish.release();
    await waitFor(() => h.run(runId).status === 'succeeded', 'the run to end');
    expect(h.run(runId).workPlan).toEqual(reviewed);
    expect(rootSnapshot(h.store).activity?.runs.find(run => run.id === runId)?.workPlan).toBeUndefined();

    h.ok('chat.send', { chatId: chat.id, text: 'Follow up' });
    expect(h.run(runId).workPlan).toBeUndefined();
    followUp.release();
    await waitFor(() => h.run(runId).status === 'succeeded', 'the follow-up turn to end');
    expect(h.run(runId).workPlan).toBeUndefined();
});

test('activity snapshot keeps workPlan on an idle parent chat while a child thread is active', async () => {
    const childGate = latch();
    const reportGate = latch();
    let count = 0;
    const engine = new ScriptEngine(async function* ({ signal }) {
        count += 1;
        if (count === 1) {
            yield { type: 'work_plan', plan: { steps: [{ title: 'Delegate', status: 'in_progress' }] } };
            yield { type: 'done', result: 'Delegated' };
            return;
        }
        if (count === 2) {
            await childGate.wait(signal);
            yield { type: 'done', result: 'Child done' };
            return;
        }
        await reportGate.wait(signal);
        yield { type: 'done', result: 'Wrapped up' };
    });
    const h = await startHarness({ timings: SHORT_TIMINGS }, { engines: scriptEngines(engine) });
    harnesses.push(h);
    const { id: projectId } = h.openRepo();
    const { chat: parent } = h.ok('chat.create', { projectId, mode: 'default' });
    const { runId: parentRunId } = h.ok('chat.send', { chatId: parent.id, text: 'Orchestrate' });

    await waitFor(() => h.run(parentRunId).status === 'succeeded', 'parent turn to finish');
    const { chat: child } = h.ok('chat.create', { projectId, parentChatId: parent.id, mode: 'default' });
    const { runId: childRunId } = h.ok('chat.send', { chatId: child.id, text: 'Work' });

    await waitFor(() => h.run(childRunId).status === 'running', 'child thread to run');
    expect(rootSnapshot(h.store).activity?.runs.find(run => run.id === parentRunId)?.workPlan).toEqual({
        steps: [{ title: 'Delegate', status: 'in_progress' }],
    });

    childGate.release();
    await waitFor(() => h.run(childRunId).status === 'succeeded', 'child thread to finish');
    reportGate.release();
    await waitFor(
        () => !getChat(h.store.db, parent.id)?.workPending && h.run(parentRunId).status === 'succeeded' && count >= 3,
        'parent to handle notice and settle'
    );
    expect(rootSnapshot(h.store).activity?.runs.find(run => run.id === parentRunId)?.workPlan).toBeUndefined();

    // When a client tracks read state and has not yet seen the completion, workPlan stays for the unread yellow pill.
    const completion = getChat(h.store.db, parent.id)?.completion;
    expect(completion).toBeDefined();
    await h.fetch(`/v1/projects/${projectId}/chat-read`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ since: completion!.at - 1 }),
    });
    expect(rootSnapshot(h.store).activity?.runs.find(run => run.id === parentRunId)?.workPlan).toEqual({
        steps: [{ title: 'Delegate', status: 'in_progress' }],
    });
    await h.fetch(`/v1/projects/${projectId}/chat-read`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seen: { [parent.id]: completion!.id } }),
    });
    expect(rootSnapshot(h.store).activity?.runs.find(run => run.id === parentRunId)?.workPlan).toBeUndefined();
});

test('the checklist survives non-succeeded terminals and promptless resume, and clears on rewind or handoff', async () => {
    const turn1 = latch();
    const turn2 = latch();
    let turn = 0;
    const engine = new ScriptEngine(async function* ({ signal }) {
        turn += 1;
        if (turn === 1) {
            await turn1.wait(signal);
            yield { type: 'done', result: 'Stopped' };
            return;
        }
        await turn2.wait(signal);
        yield { type: 'error', message: 'Boom' };
    });
    const h = await startHarness({}, { engines: scriptEngines(engine) });
    harnesses.push(h);
    const { runs } = h.daemon.services;
    const { id: projectId } = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId, mode: 'default' });
    const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Keep checklist' });
    const plan: WorkPlan = { steps: [{ title: 'Step in flight', status: 'in_progress' }] };

    await waitFor(() => h.run(runId).status === 'running', 'the run to acquire a slot');
    runs.setWorkPlan(runId, plan);
    runs.setStatus(runId, 'waiting_user', { reason: 'Waiting for your answer' });
    runs.resume(runId);
    expect(h.run(runId).workPlan).toEqual(plan);

    h.ok('run.cancel', { runId });
    await waitFor(() => h.run(runId).status === 'cancelled', 'the run to cancel');
    expect(h.run(runId).workPlan).toEqual(plan);

    runs.rewind(runId, undefined);
    expect(h.run(runId).workPlan).toBeUndefined();

    h.ok('chat.send', { chatId: chat.id, text: 'Retry' });
    await waitFor(() => h.run(runId).status === 'running', 'the retried run to start');
    runs.setWorkPlan(runId, plan);
    turn2.release();
    await waitFor(() => h.run(runId).status === 'failed', 'the retried run to fail');
    expect(h.run(runId).workPlan).toEqual(plan);

    runs.handOffSession(runId);
    expect(h.run(runId).workPlan).toBeUndefined();
});

test('unfinished checklist survives the next user message with a single turn reminder and clears once closed', async () => {
    const unfinished: WorkPlan = {
        steps: [
            { title: 'Audit tokens', status: 'completed' },
            { title: 'Update banner', status: 'in_progress' },
            { title: 'Run checks', status: 'pending' },
        ],
    };
    const closed: WorkPlan = {
        steps: [
            { title: 'Audit tokens', status: 'completed' },
            { title: 'Update banner', status: 'completed' },
            { title: 'Run checks', status: 'cancelled' },
        ],
    };
    let attempt = 0;
    const engine = new ScriptEngine(async function* () {
        attempt += 1;
        if (attempt === 1) {
            yield { type: 'work_plan', plan: unfinished };
            yield { type: 'done', result: 'Paused mid-plan' };
            return;
        }
        if (attempt === 2) {
            throw new EngineFailure('Temporary overload', true);
        }
        if (attempt === 3) {
            yield { type: 'work_plan', plan: closed };
            yield { type: 'done', result: 'Finished or cancelled remaining steps' };
            return;
        }
        yield { type: 'done', result: 'Started fresh' };
    });
    const h = await startHarness({ timings: SHORT_TIMINGS }, { engines: scriptEngines(engine) });
    harnesses.push(h);
    const { id: projectId } = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId, mode: 'default' });
    const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Start the task' });

    await waitFor(() => h.run(runId).status === 'succeeded', 'turn 1 to finish');
    expect(h.run(runId).workPlan).toEqual(unfinished);

    h.ok('chat.send', { chatId: chat.id, text: 'Continue or switch' });
    expect(h.run(runId).workPlan).toEqual(unfinished);
    await waitFor(() => attempt === 3 && h.run(runId).status === 'succeeded', 'turn 2 retry to finish');

    const expectedTag = openWorkPlanMessage(unfinished, 'mcp');
    expect(engine.turns[1]?.prompt).toContain(expectedTag);
    expect(engine.turns[1]?.prompt.endsWith(`\n\n${PULL_REQUEST_ATTRIBUTION_TURN}`)).toBe(true);
    expect(engine.turns[2]?.prompt.match(/<clowdy-work-plan>/g)?.length).toBe(1);
    const literalUserTag = 'Earlier\n\n<clowdy-work-plan>\nuser text\n</clowdy-work-plan>\n\nmore';
    expect(stripOpenWorkPlanMessage(`${literalUserTag}\n\n${expectedTag}`)).toBe(literalUserTag);
    expect(h.run(runId).workPlan).toEqual(closed);

    h.ok('chat.send', { chatId: chat.id, text: 'Brand new request' });
    expect(h.run(runId).workPlan).toBeUndefined();
    await waitFor(() => attempt === 4 && h.run(runId).status === 'succeeded', 'turn 3 to finish');
    expect(engine.turns[3]?.prompt).not.toContain('<clowdy-work-plan>');
});

test('waiting_background handoff keeps unfinished checklist reminder on the delivered turn', async () => {
    const unfinished: WorkPlan = {
        steps: [{ title: 'Background step', status: 'in_progress' }],
    };
    const engine = new ScriptEngine(async function* (turn) {
        yield { type: 'work_plan', plan: unfinished };
        yield { type: 'background', items: [{ id: 'bg-1', kind: 'command', title: 'bun test' }] };
        yield { type: 'done', result: 'Waiting in background' };
        const followUp = await turn.received();
        if (followUp !== undefined) {
            yield { type: 'background', items: [] };
            yield { type: 'done', result: 'Handled in background session' };
        }
    });
    engine.sendAnswer = () => true;
    const h = await startHarness({}, { engines: scriptEngines(engine) });
    harnesses.push(h);
    const { id: projectId } = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId, mode: 'default' });
    const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Start background' });

    await waitFor(() => h.run(runId).status === 'waiting_background', 'run to wait in background');
    h.ok('chat.send', { chatId: chat.id, text: 'Follow up while lingering' });
    await waitFor(() => engine.sent.length === 1, 'lingering session to receive message');

    expect(engine.sent[0]).toContain(openWorkPlanMessage(unfinished, 'mcp'));
    await waitFor(() => h.run(runId).status === 'succeeded', 'lingering run to finish');
});

async function setup(overrides: Parameters<typeof startHarness>[0] = {}) {
    const gate = new GateEngine();
    const h = await startHarness(overrides, { engines: gateEngines(gate) });

    harnesses.push(h);

    const project = h.openRepo();
    const task = (title: string, dependsOn: string[] = []) =>
        h.fixtureTask({ projectId: project.id, title, dependsOn }).task;
    const start = (taskId: string, force?: boolean): string => {
        const started = h.startFixture({ taskId, force });
        h.ok('chat.setMode', { chatId: started.chatId, mode: 'default' });
        return started.runId;
    };

    return { h, gate, project, task, start };
}

/** The highest number of runs that were `running` at the same time, replaying the log. */
function peakRunning(events: ClowdyEvent[], projectId?: string): number {
    const status = new Map<string, RunStatus>();
    let peak = 0;

    for (const event of events) {
        if (event.data.type === 'run.upserted' && (!projectId || event.data.run.projectId === projectId)) {
            status.set(event.data.run.id, event.data.run.status);
            peak = Math.max(peak, [...status.values()].filter(value => value === 'running').length);
        }
    }

    return peak;
}

describe('status machine', () => {
    test('terminal states only lead back to queued, and running is entered from queued only', () => {
        for (const status of ['succeeded', 'failed', 'cancelled', 'interrupted'] as const) {
            expect(TRANSITIONS[status]).toEqual(['queued']);
        }

        for (const [from, to] of Object.entries(TRANSITIONS)) {
            expect(to.includes('running')).toBe(from === 'queued');
        }

        expect(canTransition('running', 'waiting_background')).toBe(true);
        expect(canTransition('queued', 'succeeded')).toBe(false);
        expect(canTransition('blocked', 'running')).toBe(false);
    });

    test('setStatus validates transitions, requires reasons, and stamps times', async () => {
        const { h, task, start } = await setup();
        const { runs } = h.daemon.services;
        const runId = start(task('A').id);

        await waitFor(() => h.run(runId).status === 'running', 'the run to start');
        const firstStart = h.run(runId).startedAt;
        expect(firstStart).toBeNumber();
        expect(h.run(runId).activeSince).toBe(firstStart);
        expect(h.run(runId).finishedAt).toBeUndefined();

        expect(() => runs.setStatus(runId, 'queued')).toThrow(/Illegal run transition running -> queued/);
        expect(() => runs.setStatus(runId, 'waiting_user')).toThrow(/needs a status reason/);

        const waiting = runs.setStatus(runId, 'waiting_user', { reason: 'Waiting for your answer' });

        expect(waiting).toMatchObject({ status: 'waiting_user', statusReason: 'Waiting for your answer' });
        expect(waiting.activeSince).toBe(firstStart);
        expect(runs.setStatus(runId, 'failed', { error: 'broke' })).toMatchObject({ status: 'failed', error: 'broke' });
        expect(h.run(runId).finishedAt).toBeNumber();
        expect(h.run(runId).activeSince).toBe(firstStart);
        expect(() => runs.setStatus(runId, 'running')).toThrow(/Illegal/);

        await Bun.sleep(5);
        const resumed = runs.setStatus(runId, 'queued');

        expect(resumed.finishedAt).toBeUndefined();
        expect(resumed.error).toBeUndefined();
        expect(resumed.startedAt).toBe(firstStart);
        expect(resumed.activeSince).toBeUndefined();
        const restarted = runs.setStatus(runId, 'running');
        expect(restarted.startedAt).toBe(firstStart);
        expect(restarted.activeSince).toBeGreaterThan(firstStart!);
        expect(h.run(runId).activeSince).toBe(restarted.activeSince);
    });

    test('every status change is one run.upserted event carrying the whole run', async () => {
        const { h, gate, task, start } = await setup();
        const runId = start(task('A').id);

        await waitFor(() => gate.isStarted('REP-1'), 'the engine');
        gate.release('REP-1');
        await waitFor(() => h.run(runId).status === 'succeeded', 'the run to finish');

        const statuses = h
            .events()
            .flatMap(event =>
                event.data.type === 'run.upserted' && event.data.run.id === runId ? [event.data.run.status] : []
            );

        expect(statuses.filter((status, index) => status !== statuses[index - 1])).toEqual([
            'queued',
            'running',
            'succeeded',
        ]);
        expect(h.run(runId)).toMatchObject({
            result: expect.stringContaining('Complete task REP-1: A'),
            sessionId: expect.stringContaining(
                'gate-<clowdy-instruction>Follow clowdy:orchestrate.</clowdy-instruction>'
            ),
        });
    });
});

describe('waiting for background work', () => {
    /** A chat-less orchestrator that holds a slot, made by hand: no engine session is behind it, so the test is the one who moves its status. */
    async function runningRun() {
        const { h, project } = await setup();
        const { runs } = h.daemon.services;
        const create = () => {
            const run = runs.createRun({
                project: getProject(h.store.db, project.id)!,
                role: 'orchestrator',
                summary: 'Plan',
            });

            runs.setStatus(run.id, 'running');

            return run.id;
        };

        return { h, project, runs, create };
    }

    test('is entered from running (or from a run parked for the person, whose turn ends with a request open), and leaves by queued or an end, never straight to running', () => {
        for (const from of Object.keys(TRANSITIONS) as RunStatus[]) {
            expect(canTransition(from, 'waiting_background')).toBe(
                from === 'running' || from === 'waiting_user' || from === 'waiting_background'
            );
        }

        // It repeats to refresh its reason, and a session that fails for a moment is retried through `blocked`.
        expect(TRANSITIONS.waiting_background).toEqual([
            'waiting_background',
            'queued',
            'blocked',
            'succeeded',
            'failed',
            'cancelled',
            'interrupted',
        ]);
        expect(NEEDS_REASON).toContain('waiting_background');
    });

    test('is active, not terminal and not busy: a message to such a run is delivered, not queued', () => {
        expect(ACTIVE_RUN_STATUSES).toContain('waiting_background');
        expect(isTerminalRunStatus('waiting_background')).toBe(false);
        expect(isBusyRunStatus('waiting_background')).toBe(false);

        // The statuses around it keep their meaning.
        expect(isBusyRunStatus('running')).toBe(true);
        expect(isBusyRunStatus('queued')).toBe(true);
        expect(isBusyRunStatus('succeeded')).toBe(false);
    });

    test('moves running to waiting_background to queued to running again, holding no slot while it waits, and ends from there', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();
        const activeSince = h.run(runId).activeSince;
        expect(activeSince).toBeNumber();

        expect(() => runs.setStatus(runId, 'waiting_background')).toThrow(/needs a status reason/);
        expect(runningCounts(h.store.db)).toEqual([{ engine: 'fake', projectId: h.run(runId).projectId, count: 1 }]);

        expect(runs.setStatus(runId, 'waiting_background', { reason: BACKGROUND_REASON })).toMatchObject({
            status: 'waiting_background',
            statusReason: 'Waiting for background work',
        });
        expect(runningCounts(h.store.db)).toEqual([]);
        expect(h.run(runId).finishedAt).toBeUndefined();
        expect(h.run(runId).activeSince).toBe(activeSince);

        // A repeat refreshes the reason; the same reason again changes nothing.
        expect(runs.setStatus(runId, 'waiting_background', { reason: 'Waiting for 2 background tasks' })).toMatchObject(
            { statusReason: 'Waiting for 2 background tasks' }
        );

        const upserts = () =>
            h.events().filter(event => event.data.type === 'run.upserted' && event.data.run.id === runId).length;
        const before = upserts();

        runs.setStatus(runId, 'waiting_background', { reason: 'Waiting for 2 background tasks' });
        expect(upserts()).toBe(before);

        expect(() => runs.setStatus(runId, 'running')).toThrow(/Illegal run transition waiting_background -> running/);
        expect(runs.setStatus(runId, 'queued')).toMatchObject({ status: 'queued', statusReason: QUEUE_REASON });
        expect(runs.setStatus(runId, 'running').status).toBe('running');
        expect(h.run(runId).activeSince).toBe(activeSince);
        expect(runs.setStatus(runId, 'waiting_background', { reason: BACKGROUND_REASON }).status).toBe(
            'waiting_background'
        );
        expect(runs.setStatus(runId, 'succeeded', { result: 'All done' })).toMatchObject({
            status: 'succeeded',
            result: 'All done',
        });
        expect(h.run(runId).statusReason).toBeUndefined();
        expect(h.run(runId).finishedAt).toBeNumber();
        expect(h.run(runId).activeSince).toBe(activeSince);
    });

    test('ends as failed, cancelled or interrupted, and refuses every move that is not listed', async () => {
        const { h, runs, create } = await runningRun();

        for (const to of ['failed', 'cancelled', 'interrupted'] as const) {
            const runId = create();

            runs.setStatus(runId, 'waiting_background', { reason: BACKGROUND_REASON });
            expect(runs.setStatus(runId, to, { reason: 'Stopped' }).status).toBe(to);
        }

        const runId = create();

        runs.setStatus(runId, 'waiting_background', { reason: BACKGROUND_REASON });

        for (const to of ['running', 'waiting_user'] as const) {
            expect(() => runs.setStatus(runId, to, { reason: 'Nope' })).toThrow(
                `Illegal run transition waiting_background -> ${to}`
            );
        }

        expect(runs.require(runId).status).toBe('waiting_background');

        // Only a running run waits for background work.
        const queued = runs.createRun({
            project: getProject(h.store.db, runs.require(runId).projectId)!,
            role: 'orchestrator',
            summary: 'Queued',
        });

        expect(() => runs.setStatus(queued.id, 'waiting_background', { reason: BACKGROUND_REASON })).toThrow(
            /Illegal run transition queued -> waiting_background/
        );
    });

    test('refuses a question of a run that waits, in words a person can read, and keeps the run as it was', async () => {
        const { runs, create } = await runningRun();
        const runId = create();

        runs.setStatus(runId, 'waiting_background', { reason: 'Waiting' });
        await expect(
            runs.ask(runId, { title: 'Which one?', options: [{ id: 'a', label: 'A' }] }, new AbortController().signal)
        ).rejects.toThrow("Can't ask a question while the run waits for background work");
        expect(runs.require(runId).status).toBe('waiting_background');
    });

    describe('the open items', () => {
        const command: BackgroundItem = { id: 'bg-1', kind: 'command', title: 'sleep 60' };
        const subagent: BackgroundItem = { id: 'bg-2', kind: 'subagent', title: 'Researcher' };

        test('are stored with the run, read back from the database and published in its run.upserted event', async () => {
            const { h, project, runs, create } = await runningRun();
            const runId = create();

            expect(h.run(runId).background).toBeUndefined();

            runs.setBackground(runId, [command, subagent]);

            expect(h.run(runId).background).toEqual([command, subagent]);
            expect(listRuns(h.store.db, project.id).find(run => run.id === runId)?.background).toEqual([
                command,
                subagent,
            ]);
            expect(
                JSON.parse(
                    (h.store.db.query('SELECT background FROM runs WHERE id = ?').get(runId) as { background: string })
                        .background
                )
            ).toEqual([command, subagent]);

            const published = h
                .events()
                .filter(event => event.data.type === 'run.upserted' && event.data.run.id === runId)
                .at(-1)?.data;

            expect(published).toMatchObject({
                type: 'run.upserted',
                run: { id: runId, background: [command, subagent] },
            });
        });

        test('are written only when the list changed, and an empty list clears them', async () => {
            const { h, runs, create } = await runningRun();
            const runId = create();
            const upserts = () =>
                h.events().filter(event => event.data.type === 'run.upserted' && event.data.run.id === runId).length;
            const start = upserts();

            runs.setBackground(runId, []);
            expect(upserts()).toBe(start);

            runs.setBackground(runId, [command, subagent]);
            expect(upserts()).toBe(start + 1);

            runs.setBackground(runId, [{ ...command }, { ...subagent }]);
            expect(upserts()).toBe(start + 1);

            runs.setBackground(runId, [subagent, command]);
            expect(h.run(runId).background).toEqual([subagent, command]);
            expect(upserts()).toBe(start + 2);

            runs.setBackground(runId, [command]);
            expect(h.run(runId).background).toEqual([command]);
            expect(upserts()).toBe(start + 3);

            runs.setBackground(runId, []);
            expect(upserts()).toBe(start + 4);
            expect('background' in h.run(runId)).toBe(false);
            expect(
                (
                    h.store.db.query('SELECT background FROM runs WHERE id = ?').get(runId) as {
                        background: string | null;
                    }
                ).background
            ).toBeNull();

            runs.setBackground(runId, []);
            expect(upserts()).toBe(start + 4);
        });

        test('keep only the fields of the protocol, and a status change that leaves the session alive leaves them as they are', async () => {
            const { h, runs, create } = await runningRun();
            const runId = create();

            runs.setBackground(runId, [{ ...command, pid: 4242 } as BackgroundItem]);
            expect(h.run(runId).background).toEqual([command]);

            runs.setStatus(runId, 'waiting_background', { reason: BACKGROUND_REASON });
            runs.setStatus(runId, 'queued');
            expect(h.run(runId).background).toEqual([command]);
        });

        test('keep whether an item can be stopped alone, and a change of that is a change of the list; only the value true is kept', async () => {
            const { h, runs, create } = await runningRun();
            const runId = create();
            const upserts = () =>
                h.events().filter(event => event.data.type === 'run.upserted' && event.data.run.id === runId).length;

            runs.setBackground(runId, [command]);

            const start = upserts();

            runs.setBackground(runId, [{ ...command, canStopAlone: true }]);
            expect(h.run(runId).background).toEqual([{ ...command, canStopAlone: true }]);
            expect(upserts()).toBe(start + 1);
            expect(
                JSON.parse(
                    (h.store.db.query('SELECT background FROM runs WHERE id = ?').get(runId) as { background: string })
                        .background
                )
            ).toEqual([{ ...command, canStopAlone: true }]);

            runs.setBackground(runId, [{ ...command, canStopAlone: true }]);
            expect(upserts()).toBe(start + 1);

            // The agent took the permission away (the command ended): the item is the same, without it.
            runs.setBackground(runId, [command]);
            expect(h.run(runId).background).toEqual([command]);
            expect(upserts()).toBe(start + 2);

            runs.setBackground(runId, [{ ...command, canStopAlone: false }]);
            expect(h.run(runId).background).toEqual([command]);
            expect(upserts()).toBe(start + 2);
        });

        test('a run that ended has nothing open, whichever terminal status it reached', async () => {
            const { h, runs, create } = await runningRun();
            const runId = create();

            runs.setBackground(runId, [command]);
            runs.setStatus(runId, 'waiting_background', { reason: BACKGROUND_REASON });
            runs.setStatus(runId, 'cancelled', { reason: 'Stopped' });

            expect(h.run(runId).background).toBeUndefined();
        });

        test('bound the list and the titles that an engine reports', async () => {
            const { h, runs, create } = await runningRun();
            const runId = create();
            const many = Array.from({ length: 80 }, (_, index) => ({
                id: `task-${index}`,
                kind: 'command' as const,
                title: 'x'.repeat(500),
            }));

            runs.setBackground(runId, many);

            const kept = h.run(runId).background ?? [];

            expect(kept).toHaveLength(50);
            expect(kept[0].title).toHaveLength(200);
            expect(kept[0].id).toBe('task-0');
        });
    });
});

describe('approvals of the agent', () => {
    async function runningRun() {
        const { h, project } = await setup();
        const { runs } = h.daemon.services;
        const create = () => {
            const run = runs.createRun({
                project: getProject(h.store.db, project.id)!,
                role: 'orchestrator',
                summary: 'Plan',
            });

            runs.setStatus(run.id, 'running');

            return run.id;
        };

        return { h, runs, create };
    }

    const request = (key: string, overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
        toolCallId: `call-${key}`,
        title: `Run ${key}`,
        subject: { kind: 'command', command: key },
        decisions: ['allow_once', 'allow_always', 'reject'],
        key: `command:${key}`,
        ...overrides,
    });
    const approvalsOf = (h: Harness, runId: string) =>
        listItems(h.store.db, runId, 0).flatMap(item => (item.body.kind === 'approval' ? [item.body] : []));
    const live = () => new AbortController();

    test('a request is put to the person as an item, the run waits for them, and their decision is the answer', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();
        const asked = runs.askApproval(runId, request('ls'), live().signal);

        expect(h.run(runId)).toMatchObject({ status: 'waiting_user', statusReason: 'Waiting for your approval' });

        const [item] = approvalsOf(h, runId);

        expect(item).toMatchObject({
            kind: 'approval',
            state: 'open',
            toolCallId: 'call-ls',
            title: 'Run ls',
            subject: { kind: 'command', command: 'ls' },
            decisions: ['allow_once', 'allow_always', 'reject'],
        });
        expect(item).not.toHaveProperty('key');
        expect(h.ok('run.decide', { runId, approvalId: item!.approvalId, decision: 'allow_once' })).toEqual({ runId });
        expect(await asked).toBe('allow_once');
        expect(approvalsOf(h, runId)[0]).toMatchObject({ state: 'decided', decision: 'allow_once' });
        await waitFor(() => h.run(runId).status === 'running', 'the run to go back to work');
    });

    test('several can wait at once: the run goes on only when the last is decided', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();
        const first = runs.askApproval(runId, request('first'), live().signal);
        const firstSeq = h.run(runId).attentionSeq!;
        const second = runs.askApproval(runId, request('second'), live().signal);
        const secondSeq = h.run(runId).attentionSeq!;
        const [one, two] = approvalsOf(h, runId);

        expect(approvalsOf(h, runId)).toHaveLength(2);
        expect(secondSeq).toBeGreaterThan(firstSeq);
        h.ok('run.decide', { runId, approvalId: two!.approvalId, decision: 'allow_once' });
        expect(await second).toBe('allow_once');
        expect(h.run(runId).status).toBe('waiting_user');
        expect(h.run(runId).attentionSeq).toBe(secondSeq);
        h.ok('run.decide', { runId, approvalId: one!.approvalId, decision: 'reject' });
        expect(await first).toBe('reject');
        await waitFor(() => h.run(runId).status === 'running', 'the run to go back to work');
    });

    test('a prepared question publishes a new generation beside an existing approval', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();
        const controller = live();
        const approved = runs.askApproval(runId, request('existing'), controller.signal);
        const previous = h.run(runId).attentionSeq!;
        const questionId = runs.prepareDurableQuestion(runId, {
            title: 'Target?',
            options: [{ id: 'one', label: 'One' }],
        });
        expect(h.run(runId).attentionSeq).toBe(previous);
        const updates: ClowdyEvent[] = [];
        const stop = h.store.subscribe(events => updates.push(...events));
        runs.activateDurableQuestion(runId, questionId);
        stop();
        const next = h.run(runId).attentionSeq!;
        expect(next).toBeGreaterThan(previous);
        expect(
            updates.flatMap(event => (event.data.type === 'run.upserted' ? [event.data.run.attentionSeq] : []))
        ).toContain(next);
        const snapshot = rootSnapshot(h.store);
        expect(snapshot.activity?.questionReads).toBe(true);
        expect(projectSnapshot(h.store, h.run(runId).projectId).runs.find(run => run.id === runId)?.attentionSeq).toBe(
            next
        );
        controller.abort();
        await approved;
    });

    test('a question and an approval open together keep the run waiting until both are answered', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();
        const asked = runs.ask(runId, { title: 'Which one?', options: [{ id: 'a', label: 'A' }] }, live().signal);
        const approved = runs.askApproval(runId, request('ls'), live().signal);
        const question = listItems(h.store.db, runId, 0).flatMap(item =>
            item.body.kind === 'question' ? [item.body] : []
        )[0]!;

        expect(h.run(runId).status).toBe('waiting_user');
        h.ok('run.answer', { runId, questionId: question.questionId, answer: 'A' });
        expect(await asked).toEqual({ words: 'A', files: [] });
        expect(h.run(runId).status).toBe('waiting_user');
        h.ok('run.decide', { runId, approvalId: approvalsOf(h, runId)[0]!.approvalId, decision: 'allow_once' });
        expect(await approved).toBe('allow_once');
        await waitFor(() => h.run(runId).status === 'running', 'the run to go back to work');
    });

    test('allowing for the rest of the run answers the same request at once, with no item, and only that request', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();
        const other = create();
        const first = runs.askApproval(runId, request('ls'), live().signal);

        h.ok('run.decide', { runId, approvalId: approvalsOf(h, runId)[0]!.approvalId, decision: 'allow_always' });
        expect(await first).toBe('allow_always');
        await waitFor(() => h.run(runId).status === 'running', 'the run to go back to work');

        expect(await runs.askApproval(runId, request('ls', { toolCallId: 'another-call' }), live().signal)).toBe(
            'allow_once'
        );
        expect(approvalsOf(h, runId)).toHaveLength(1);
        expect(h.run(runId).status).toBe('running');

        // Another command is asked, and so is the same one of another run (a thread's grants are its own).
        void runs.askApproval(runId, request('rm'), live().signal);
        void runs.askApproval(other, request('ls'), live().signal);
        expect(approvalsOf(h, runId)).toHaveLength(2);
        expect(approvalsOf(h, other)).toHaveLength(1);
    });

    test('a deny is not remembered, and nor is a one-time allow', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();

        for (const decision of ['reject', 'allow_once'] as const) {
            const asked = runs.askApproval(runId, request('ls'), live().signal);

            await waitFor(() => h.run(runId).status === 'waiting_user', 'the card');
            h.ok('run.decide', { runId, approvalId: approvalsOf(h, runId).at(-1)!.approvalId, decision });
            expect(await asked).toBe(decision);
            await waitFor(() => h.run(runId).status === 'running', 'the run to go back to work');
        }

        expect(approvalsOf(h, runId)).toHaveLength(2);
    });

    test('a Stop withdraws the request: the answer is nothing, the item says cancelled, and it can no longer be decided', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();
        const stop = live();
        const asked = runs.askApproval(runId, request('ls'), stop.signal);
        const approvalId = approvalsOf(h, runId)[0]!.approvalId;

        stop.abort();
        expect(await asked).toBeUndefined();
        expect(approvalsOf(h, runId)[0]).toMatchObject({ state: 'cancelled' });
        expect(approvalsOf(h, runId)[0]).not.toHaveProperty('decision');
        expect(h.send('run.decide', { runId, approvalId, decision: 'allow_once' })).toMatchObject({
            ok: false,
            error: { code: 'conflict' },
        });
    });

    test('a request whose options the person could not answer is not put to anyone, and the agent is told it was withdrawn', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();

        expect(await runs.askApproval(runId, request('ls', { decisions: [] }), live().signal)).toBeUndefined();
        expect(approvalsOf(h, runId)).toHaveLength(0);
        expect(h.run(runId).status).toBe('running');
    });

    test('a turn that ends while a request is open ends the run, and the card is withdrawn with the session', async () => {
        const engine = new ScriptEngine(async function* ({ options, signal }) {
            yield { type: 'session', sessionId: 's-1' };
            // A request for work in the background, still open when the agent's turn ends; the session's own signal ends with the session.
            void options.approve!(request('ls'), signal);
            yield { type: 'done', result: 'ok' };
        });
        const h = await startHarness({}, { engines: scriptEngines(engine) });

        harnesses.push(h);

        const { id: projectId } = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });

        await waitFor(() => h.run(runId).status === 'succeeded', 'the run to end');
        await waitFor(() => approvalsOf(h, runId)[0]?.state === 'cancelled', 'the card to be withdrawn');
    });

    test('a turn that ends with background work open, while a request is open, waits for it, and the card can still be decided without the run taking a slot', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();
        const asked = runs.askApproval(runId, request('ls'), live().signal);

        expect(runs.setStatus(runId, 'waiting_background', { reason: BACKGROUND_REASON }).status).toBe(
            'waiting_background'
        );
        h.ok('run.decide', { runId, approvalId: approvalsOf(h, runId)[0]!.approvalId, decision: 'allow_once' });
        expect(await asked).toBe('allow_once');
        expect(h.run(runId).status).toBe('waiting_background');
    });

    test('a request that comes after the stop is not put to anyone', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();
        const stop = live();

        stop.abort();
        expect(await runs.askApproval(runId, request('ls'), stop.signal)).toBeUndefined();
        expect(approvalsOf(h, runId)).toHaveLength(0);
        expect(h.run(runId).status).toBe('running');
    });

    test('refuses a decision that cannot be taken, in words a person can read', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();
        const asked = runs.askApproval(runId, request('ls', { decisions: ['allow_once', 'reject'] }), live().signal);
        const approvalId = approvalsOf(h, runId)[0]!.approvalId;

        expect(h.send('run.decide', { runId, approvalId: 'apv_missing', decision: 'allow_once' })).toMatchObject({
            ok: false,
            error: { code: 'not_found' },
        });
        expect(h.send('run.decide', { runId: 'run_missing', approvalId, decision: 'allow_once' })).toMatchObject({
            ok: false,
            error: { code: 'not_found' },
        });
        expect(h.send('run.decide', { runId, approvalId, decision: 'allow_always' })).toMatchObject({
            ok: false,
            error: { code: 'invalid', message: 'The agent did not offer that answer' },
        });
        expect(approvalsOf(h, runId)[0]!.state).toBe('open');

        h.ok('run.decide', { runId, approvalId, decision: 'reject' });
        await asked;

        expect(h.send('run.decide', { runId, approvalId, decision: 'reject' })).toMatchObject({
            ok: false,
            error: { code: 'conflict' },
        });
    });

    test('a run that waits for background work keeps its state while its agent asks, and the card can still be decided', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();

        runs.setStatus(runId, 'waiting_background', { reason: BACKGROUND_REASON });

        const asked = runs.askApproval(runId, request('ls'), live().signal);

        expect(h.run(runId).status).toBe('waiting_background');
        expect(approvalsOf(h, runId)[0]).toMatchObject({ state: 'open' });
        h.ok('run.decide', { runId, approvalId: approvalsOf(h, runId)[0]!.approvalId, decision: 'allow_once' });
        expect(await asked).toBe('allow_once');
        expect(h.run(runId).status).toBe('waiting_background');
    });

    test('a run that keeps waiting_background while its agent asks is marked as waiting for the person until the card is decided, and a client reads it as waiting_user', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();

        runs.setStatus(runId, 'waiting_background', { reason: BACKGROUND_REASON });
        expect(h.run(runId).awaitingUser).toBeUndefined();

        const asked = runs.askApproval(runId, request('ls'), live().signal);

        expect(h.run(runId)).toMatchObject({
            status: 'waiting_background',
            statusReason: BACKGROUND_REASON,
            awaitingUser: true,
        });
        expect(shownRunStatus(h.run(runId))).toBe('waiting_user');
        expect(threadState(h.run(runId))).toBe('asking');
        expect(
            h
                .events()
                .filter(event => event.data.type === 'run.upserted' && event.data.run.id === runId)
                .at(-1)?.data
        ).toMatchObject({ run: { awaitingUser: true } });

        h.ok('run.decide', { runId, approvalId: approvalsOf(h, runId)[0]!.approvalId, decision: 'allow_once' });
        await asked;

        expect(h.run(runId)).toMatchObject({ status: 'waiting_background' });
        expect(h.run(runId).awaitingUser).toBeUndefined();
        expect(shownRunStatus(h.run(runId))).toBe('waiting_background');
        expect(threadState(h.run(runId))).toBe('idle');
        expect(
            h
                .events()
                .filter(event => event.data.type === 'run.upserted' && event.data.run.id === runId)
                .at(-1)?.data
        ).not.toMatchObject({ run: { awaitingUser: true } });
    });

    test('the mark holds while any card is open, covers a parked run too, and a request that is withdrawn clears it', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();
        const stop = live();
        const first = runs.askApproval(runId, request('first'), live().signal);
        const second = runs.askApproval(runId, request('second'), stop.signal);

        expect(h.run(runId)).toMatchObject({ status: 'waiting_user', awaitingUser: true });
        h.ok('run.decide', { runId, approvalId: approvalsOf(h, runId)[0]!.approvalId, decision: 'allow_once' });
        await first;
        expect(h.run(runId)).toMatchObject({ status: 'waiting_user', awaitingUser: true });

        // A withdrawn request is a Stop or a closing session: the run is not handed its slot back, whoever ends it settles the status.
        stop.abort();
        expect(await second).toBeUndefined();
        expect(approvalsOf(h, runId).map(approval => approval.state)).toEqual(['decided', 'cancelled']);
        expect(h.run(runId).awaitingUser).toBeUndefined();
    });

    test('a turn that ends while a request is open leaves the mark on, so the run that rests for its background work still reads as waiting for the person', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();
        const asked = runs.askApproval(runId, request('ls'), live().signal);

        runs.setStatus(runId, 'waiting_background', { reason: BACKGROUND_REASON });
        expect(h.run(runId)).toMatchObject({ status: 'waiting_background', awaitingUser: true });
        expect(shownRunStatus(h.run(runId))).toBe('waiting_user');

        h.ok('run.decide', { runId, approvalId: approvalsOf(h, runId)[0]!.approvalId, decision: 'reject' });
        await asked;
        expect(h.run(runId).awaitingUser).toBeUndefined();
    });

    test('a question and an approval share the mark: it stays until the last of them ends, and a run parked for both is marked from the first', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();
        const asked = runs.ask(runId, { title: 'Which one?', options: [{ id: 'a', label: 'A' }] }, live().signal);

        expect(h.run(runId)).toMatchObject({ status: 'waiting_user', awaitingUser: true });

        const approved = runs.askApproval(runId, request('ls'), live().signal);
        const question = listItems(h.store.db, runId, 0).flatMap(item =>
            item.body.kind === 'question' ? [item.body] : []
        )[0]!;

        h.ok('run.answer', { runId, questionId: question.questionId, answer: 'A' });
        expect(await asked).toEqual({ words: 'A', files: [] });
        expect(h.run(runId)).toMatchObject({ status: 'waiting_user', awaitingUser: true });
        h.ok('run.decide', { runId, approvalId: approvalsOf(h, runId)[0]!.approvalId, decision: 'allow_once' });
        expect(await approved).toBe('allow_once');
        await waitFor(() => h.run(runId).status === 'running', 'the run to go back to work');
        expect(h.run(runId).awaitingUser).toBeUndefined();
    });

    test('a question that is withdrawn clears the mark of a run that was parked for it', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();
        const stop = live();
        const asked = runs.ask(runId, { title: 'Which one?', options: [{ id: 'a', label: 'A' }] }, stop.signal);

        expect(h.run(runId).awaitingUser).toBe(true);
        stop.abort(new Error('Stopped'));
        await expect(asked).rejects.toThrow('Stopped');
        expect(h.run(runId).awaitingUser).toBeUndefined();
    });

    test('a request that ends after its run was deleted ends quietly and brings no mark back', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();
        const stop = live();
        const asked = runs.askApproval(runId, request('ls'), stop.signal);

        h.store.db.run('DELETE FROM runs WHERE id = ?', [runId]);
        stop.abort();
        expect(await asked).toBeUndefined();
        expect(h.store.db.query('SELECT COUNT(*) AS count FROM runs WHERE id = ?').get(runId)).toEqual({ count: 0 });
    });

    test('a run that ends while a request is open keeps no mark, and the request that ends after it does not bring it back', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();
        const stop = live();

        runs.setStatus(runId, 'waiting_background', { reason: BACKGROUND_REASON });

        const asked = runs.askApproval(runId, request('ls'), stop.signal);

        expect(h.run(runId).awaitingUser).toBe(true);
        runs.setStatus(runId, 'cancelled', { reason: 'Stopped' });
        expect(h.run(runId).awaitingUser).toBeUndefined();
        stop.abort();
        expect(await asked).toBeUndefined();
        expect(h.run(runId)).toMatchObject({ status: 'cancelled' });
        expect(h.run(runId).awaitingUser).toBeUndefined();
    });

    test('a thread whose agent waits on an approval reads asking to its parent, and the log line says what it is', async () => {
        const { h, runs, create } = await runningRun();
        const runId = create();

        void runs.askApproval(runId, request('ls'), live().signal);

        expect(threadState(h.run(runId))).toBe('asking');
        expect(describeItem(listItems(h.store.db, runId, 0)[0]!)).toBe('approval: Run ls (open)');
    });
});

describe('scheduler', () => {
    test('never runs more than the global cap, queues the rest with a reason, and drains in order', async () => {
        const { h, gate, task, start } = await setup({ maxRuns: 2 });
        const runs = [1, 2, 3, 4, 5].map(index => start(task(`T${index}`).id));

        await waitFor(() => gate.isStarted('REP-2'), 'two engines');
        expect(runs.map(id => h.run(id).status)).toEqual(['running', 'running', 'queued', 'queued', 'queued']);
        expect(h.run(runs[2]).statusReason).toBe('Waiting for a free slot');
        expect(gate.isStarted('REP-3')).toBe(false);

        gate.release('REP-1');
        await waitFor(() => h.run(runs[2]).status === 'running', 'the third run to take the free slot');
        expect(h.run(runs[3]).status).toBe('queued');
        expect(h.run(runs[0]).status).toBe('succeeded');

        gate.release('REP-2');
        await waitFor(() => h.run(runs[3]).status === 'running', 'the fourth run');
        gate.release('REP-3');
        await waitFor(() => h.run(runs[4]).status === 'running', 'the fifth run');
        gate.release('REP-4');
        gate.release('REP-5');
        await waitFor(() => h.run(runs[4]).status === 'succeeded', 'all runs to finish');

        expect(peakRunning(h.events())).toBe(2);
        expect(gate.started.map(prompt => /Complete task (REP-\d+)/.exec(prompt)?.[1])).toEqual([
            'REP-1',
            'REP-2',
            'REP-3',
            'REP-4',
            'REP-5',
        ]);
    });

    test('a project limit holds that project back without blocking others', async () => {
        const { h, gate, project, task, start } = await setup({ maxRuns: 8 });
        const other = h.openRepo('other');
        const otherTask = h.fixtureTask({ projectId: other.id, title: 'Other' }).task;

        h.ok('project.update', { projectId: project.id, settings: { maxParallelRuns: 1 } });

        const first = start(task('A').id);
        const second = start(task('B').id);
        const foreign = start(otherTask.id);

        await waitFor(() => gate.isStarted('OTH-1'), 'the other project to run');
        expect([first, second, foreign].map(id => h.run(id).status)).toEqual(['running', 'queued', 'running']);

        h.ok('project.update', { projectId: project.id, settings: { maxParallelRuns: 2 } });
        await waitFor(() => h.run(second).status === 'running', 'the raised limit to start the queued run');
        expect(peakRunning(h.events(), project.id)).toBe(2);
    });

    test('a queued run can be cancelled and then never starts', async () => {
        const { h, gate, task, start } = await setup({ maxRuns: 1 });
        const first = start(task('A').id);
        const second = start(task('B').id);
        const third = start(task('C').id);

        await waitFor(() => gate.isStarted('REP-1'), 'the first engine');
        h.ok('run.cancel', { runId: second });
        gate.release('REP-1');
        await waitFor(() => h.run(third).status === 'running', 'the third run');

        expect(h.run(first).status).toBe('succeeded');
        expect(h.run(second).status).toBe('cancelled');
        expect(gate.isStarted('REP-2')).toBe(false);
    });
});

describe('cancellation', () => {
    test('cancels the whole active subtree, children first, aborts the engine, and keeps the history', async () => {
        const { h, gate, task, start } = await setup();
        const { runs } = h.daemon.services;
        const root = h.run(start(task('Root').id));

        await waitFor(() => gate.isStarted('REP-1') && h.run(root.id).status === 'running', 'the engine');

        // Sub-agents inside the root's session, one of them started by another, and one that has finished.
        const child = runs.createNative(h.run(root.id), { name: 'Explore', summary: 'Child' });
        const grandchild = runs.createNative(child, { name: 'Explore', summary: 'Grandchild' });
        const finished = runs.createNative(h.run(root.id), { name: 'Review', summary: 'Finished' });

        runs.setStatus(finished.id, 'succeeded');

        const cursor = h.store.headCursor();
        const result = h.ok('run.cancel', { runId: root.id });

        expect(result.cancelled).toEqual([grandchild.id, child.id, root.id]);
        expect([root, child, grandchild].map(run => h.run(run.id).status)).toEqual([
            'cancelled',
            'cancelled',
            'cancelled',
        ]);
        expect(h.run(finished.id).status).toBe('succeeded');

        const order = h
            .events(cursor)
            .flatMap(event =>
                event.data.type === 'run.upserted' && event.data.run.status === 'cancelled' ? [event.data.run.id] : []
            );

        expect(order).toEqual([grandchild.id, child.id, root.id]);
        await waitFor(() => gate.aborted.length === 1, 'the engine to be aborted');
        expect(h.run(grandchild.id).statusReason).toBe('Cancelled by user');

        // Cancelling again finds nothing active.
        expect(h.ok('run.cancel', { runId: root.id }).cancelled).toEqual([]);
        expect(h.send('run.cancel', { runId: 'run_missing' })).toMatchObject({
            ok: false,
            error: { code: 'not_found' },
        });
    });
});

describe('restart recovery', () => {
    test('an approval the agent was waiting on comes back expired, with its run interrupted, so the card offers no button that does nothing', async () => {
        const gate = new GateEngine();
        const first = await startHarness({}, { engines: gateEngines(gate) });
        const project = first.openRepo();
        const task = first.fixtureTask({ projectId: project.id, title: 'Asking' }).task;
        const runId = first.startFixture({ taskId: task.id }).runId as string;
        const body: Omit<Extract<StreamItemBody, { kind: 'approval' }>, 'approvalId' | 'state'> = {
            kind: 'approval',
            title: 'Run ls',
            subject: { kind: 'command', command: 'ls' },
            decisions: ['allow_once', 'reject'],
        };

        await waitFor(() => first.run(runId).status === 'running', 'the run to start');
        appendItem(first.store, runId, { ...body, approvalId: 'apv_open', state: 'open' });
        appendItem(first.store, runId, { ...body, approvalId: 'apv_done', state: 'decided', decision: 'allow_once' });
        await first.stop();

        const second = await restartHarness(first, { engines: gateEngines(new GateEngine()) });

        harnesses.push(second);

        const approvals = listItems(second.store.db, runId, 0).flatMap(item =>
            item.body.kind === 'approval' ? [item.body] : []
        );

        expect(second.run(runId).status).toBe('interrupted');
        expect(approvals.map(approval => [approval.approvalId, approval.state])).toEqual([
            ['apv_open', 'expired'],
            ['apv_done', 'decided'],
        ]);
    });

    test('what a run had open to the person does not survive a restart, wherever the run rests', async () => {
        const gate = new GateEngine();
        const first = await startHarness({ maxRuns: 1 }, { engines: gateEngines(gate) });
        const project = first.openRepo();
        const running = first.fixtureTask({ projectId: project.id, title: 'Asking' }).task;
        const queued = first.fixtureTask({ projectId: project.id, title: 'Queued' }).task;
        const runningRun = first.startFixture({ taskId: running.id }).runId as string;
        const queuedRun = first.startFixture({ taskId: queued.id }).runId as string;

        await waitFor(() => first.run(runningRun).status === 'running', 'the first run to start');
        expect(first.run(queuedRun).status).toBe('queued');

        for (const id of [runningRun, queuedRun]) {
            upsertRun(first.store.db, { ...first.run(id), awaitingUser: true });
        }

        await first.stop();

        const second = await restartHarness(first, { engines: gateEngines(new GateEngine()) });

        harnesses.push(second);
        expect(second.run(runningRun)).toMatchObject({ status: 'interrupted' });
        expect(second.run(runningRun).awaitingUser).toBeUndefined();
        expect(second.run(queuedRun).awaitingUser).toBeUndefined();
    });

    test('a thought the crash cut short comes back done, so the app does not show it as going on', async () => {
        const gate = new GateEngine();
        const first = await startHarness({}, { engines: gateEngines(gate) });
        const project = first.openRepo();
        const task = first.fixtureTask({ projectId: project.id, title: 'Thinking' }).task;
        const runId = first.startFixture({ taskId: task.id }).runId as string;

        await waitFor(() => first.run(runId).status === 'running', 'the run to start');
        appendItem(first.store, runId, { kind: 'reasoning', text: 'Let me see', done: false });
        appendItem(first.store, runId, { kind: 'reasoning', text: 'Already over', done: true, durationMs: 1200 });
        await first.stop();

        const second = await restartHarness(first, { engines: gateEngines(new GateEngine()) });

        harnesses.push(second);

        const thoughts = listItems(second.store.db, runId, 0).flatMap(item =>
            item.body.kind === 'reasoning' ? [item.body] : []
        );

        expect(thoughts).toEqual([
            { kind: 'reasoning', text: 'Let me see', done: true },
            { kind: 'reasoning', text: 'Already over', done: true, durationMs: 1200 },
        ]);
    });

    test('runs that were mid-turn come back interrupted with a notice; runs that only waited keep waiting', async () => {
        const gate = new GateEngine();
        const first = await startHarness({ maxRuns: 1 }, { engines: gateEngines(gate) });
        const project = first.openRepo();
        const task = (title: string, dependsOn: string[] = []) =>
            first.fixtureTask({ projectId: project.id, title, dependsOn }).task;
        const done = task('Done');
        const running = task('Running');
        const blockedTask = task('Blocked', [done.id]);
        const queuedTask = task('Queued');
        const startedDone = first.startFixture({ taskId: done.id });
        first.ok('chat.setMode', { chatId: startedDone.chatId, mode: 'default' });
        const doneRun = startedDone.runId as string;
        const runningRun = first.startFixture({ taskId: running.id }).runId as string;
        const blockedRun = first.startFixture({ taskId: blockedTask.id }).runId as string;
        const queuedRun = first.startFixture({ taskId: queuedTask.id }).runId as string;

        await waitFor(() => gate.isStarted('REP-1'), 'the first engine');
        gate.release('REP-1');
        await waitFor(() => first.run(doneRun).status === 'succeeded', 'the first run');
        await waitFor(() => first.run(runningRun).status === 'running', 'the second run to take the slot');
        expect([blockedRun, queuedRun].map(id => first.run(id).status)).toEqual(['queued', 'queued']);
        // Simulate a dependency-blocked run persisted by an older daemon.
        upsertRun(first.store.db, { ...first.run(blockedRun), status: 'blocked', statusReason: 'Waiting for REP-1' });

        await first.stop();

        const next = new GateEngine();
        const second = await restartHarness(first, { engines: gateEngines(next) });

        harnesses.push(second);
        expect(second.run(doneRun).status).toBe('succeeded');
        expect(second.run(runningRun)).toMatchObject({ status: 'interrupted', statusReason: 'Daemon restarted' });
        expect(second.run(runningRun).finishedAt).toBeNumber();
        expect(isTerminalRunStatus(second.run(runningRun).status)).toBe(true);

        // The old dependency-blocked run also returns to the queue after restart.
        await waitFor(() => next.isStarted('REP-3'), 'the previously blocked run to start');
        expect(second.run(blockedRun).status).toBe('running');
        expect(second.run(queuedRun).status).toBe('queued');
        next.release('REP-3');
        await waitFor(() => next.isStarted('REP-4'), 'the queued run to start after the restart');
        expect(next.isStarted('REP-2')).toBe(false);

        const notice = second.events().find(event => event.data.type === 'notice');

        expect(notice?.data).toMatchObject({ level: 'warn', text: expect.stringContaining('1 run was interrupted') });

        // Prompt fixtures do not create a second task board in the daemon database.
        expect(second.store.db.query('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({ count: 0 });
    });

    test('a run that waited for background work comes back interrupted even with no process recorded, since no restart keeps its session', async () => {
        const first = await startHarness();
        const project = first.openRepo();
        const { runs } = first.daemon.services;
        const { id } = runs.createRun({
            project: getProject(first.store.db, project.id)!,
            role: 'orchestrator',
            summary: 'Plan',
        });

        runs.setStatus(id, 'running');
        runs.setStatus(id, 'waiting_background', { reason: BACKGROUND_REASON });
        await first.stop();

        const second = await restartHarness(first);

        harnesses.push(second);
        expect(second.run(id)).toMatchObject({ status: 'interrupted', statusReason: 'Daemon restarted' });
        expect(second.run(id).finishedAt).toBeNumber();
        expect(second.events().find(event => event.data.type === 'notice')?.data).toMatchObject({
            level: 'warn',
            text: expect.stringContaining('1 run was interrupted'),
        });
    });
});

describe('daemon shutdown', () => {
    test('stop aborts live engines and leaves their runs for the next start to mark', async () => {
        const gate = new GateEngine();
        const h = await startHarness({}, { engines: gateEngines(gate) });
        const project = h.openRepo();
        const runId = h.startFixture({ taskId: h.fixtureTask({ projectId: project.id, title: 'A' }).task.id })
            .runId as string;

        await waitFor(() => gate.isStarted('REP-1'), 'the engine');
        await h.stop();
        expect(gate.aborted).toHaveLength(1);

        const again = await restartHarness(h);

        harnesses.push(again);
        expect(again.run(runId)).toMatchObject({ status: 'interrupted', statusReason: 'Daemon restarted' });
    });
});

describe('ask_user auto-answer timeout', () => {
    test('auto-answers live multi-question and multi-select cards with recommended options and falls back when none is marked', async () => {
        const { h, project } = await setup({ timings: { ...SHORT_TIMINGS, questionTimeoutMinuteMs: 10 } });
        const { runs } = h.daemon.services;
        h.ok('settings.setAutopilotProfiles', {
            profiles: {
                safe: {
                    ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')),
                    grill: true,
                    grillTimeoutMinutes: 3,
                },
            },
        });
        const chat = createChat(h.store, {
            projectId: project.id,
            mode: 'autopilot',
            autopilotPolicy: defaultAutopilotPolicy('safe'),
        });
        const run = runs.createRun({
            project: getProject(h.store.db, project.id)!,
            role: 'orchestrator',
            chatId: chat.id,
            summary: 'Auto-answer test',
        });
        runs.setStatus(run.id, 'running');

        const live = new AbortController();
        const asked = runs.ask(
            run.id,
            {
                title: 'Storage?',
                options: [
                    { id: 'sqlite', label: 'SQLite', recommended: true },
                    { id: 'pg', label: 'Postgres' },
                ],
                recommended: 'sqlite',
                questions: [
                    {
                        id: 'storage',
                        prompt: 'Storage?',
                        options: [
                            { id: 'sqlite', label: 'SQLite', recommended: true },
                            { id: 'pg', label: 'Postgres' },
                        ],
                    },
                    {
                        id: 'providers',
                        prompt: 'Providers?',
                        multiSelect: true,
                        options: [
                            { id: 'gh', label: 'GitHub', recommended: true },
                            { id: 'gl', label: 'GitLab', recommended: true },
                            { id: 'bb', label: 'Bitbucket' },
                        ],
                    },
                    {
                        id: 'style',
                        prompt: 'Style?',
                        options: [
                            { id: 'a', label: 'Option A' },
                            { id: 'b', label: 'Option B' },
                        ],
                    },
                ],
            },
            live.signal
        );

        const openItem = listItems(h.store.db, run.id, 0).find(item => item.body.kind === 'question');
        expect(openItem?.body.kind === 'question' && typeof openItem.body.autoAnswerAt).toBe('number');

        const answer = await asked;
        expect(answer).toMatchObject({
            autoAnsweredAfterMinutes: 3,
            byQuestion: {
                storage: { words: 'SQLite', files: [] },
                providers: { words: 'GitHub, GitLab', files: [] },
                style: { words: 'No option was marked recommended — decide on your own', files: [] },
            },
        });

        const settled = listItems(h.store.db, run.id, 0).find(item => item.body.kind === 'question');
        expect(settled?.body).toMatchObject({
            kind: 'question',
            autoAnswered: true,
            autoAnsweredAfterMinutes: 3,
            answers: {
                storage: { answer: 'SQLite' },
                providers: { answer: 'GitHub, GitLab' },
                style: { answer: 'No option was marked recommended — decide on your own' },
            },
        });
        expect((settled?.body as { autoAnswerAt?: number }).autoAnswerAt).toBeUndefined();
    });

    test('cancelling timeout stops auto-answer and manual answer still resumes', async () => {
        const { h, project } = await setup({ timings: { ...SHORT_TIMINGS, questionTimeoutMinuteMs: 12 } });
        const { runs } = h.daemon.services;
        const chat = createChat(h.store, {
            projectId: project.id,
            mode: 'autopilot',
            autopilotPolicy: { ...defaultAutopilotPolicy('safe'), grill: true, grillTimeoutMinutes: 2 },
        });
        const run = runs.createRun({
            project: getProject(h.store.db, project.id)!,
            role: 'orchestrator',
            chatId: chat.id,
            summary: 'Cancel timeout test',
        });
        runs.setStatus(run.id, 'running');

        const live = new AbortController();
        const asked = runs.ask(
            run.id,
            {
                title: 'Pick one?',
                options: [
                    { id: 'a', label: 'A', recommended: true },
                    { id: 'b', label: 'B' },
                ],
                recommended: 'a',
            },
            live.signal
        );

        const openItem = listItems(h.store.db, run.id, 0).find(item => item.body.kind === 'question');
        const questionId = openItem!.body.kind === 'question' ? openItem!.body.questionId : '';
        const deadline = openItem?.body.kind === 'question' ? openItem.body.autoAnswerAt : undefined;
        expect(deadline).toBeNumber();
        // The lists read the countdown from the run: it is the card's own, and goes with it.
        expect(h.run(run.id).autoAnswer).toEqual({ from: expect.any(Number), at: deadline! });

        const approved = runs.askApproval(
            run.id,
            {
                toolCallId: 'alongside-question',
                title: 'Inspect files',
                subject: { kind: 'command', command: 'ls' },
                decisions: ['allow_once', 'reject'],
                key: 'command:ls',
            },
            live.signal
        );
        expect(h.run(run.id).autoAnswer?.at).toBe(deadline);
        const approval = listItems(h.store.db, run.id, 0).find(item => item.body.kind === 'approval')!;
        if (approval.body.kind !== 'approval') throw new Error('Expected approval');
        h.ok('run.decide', { runId: run.id, approvalId: approval.body.approvalId, decision: 'allow_once' });
        expect(h.run(run.id).autoAnswer?.at).toBe(deadline);

        h.ok('run.cancelQuestionTimeout', { runId: run.id, questionId });
        const afterCancel = listItems(h.store.db, run.id, 0).find(item => item.body.kind === 'question');
        expect((afterCancel?.body as { autoAnswerAt?: number }).autoAnswerAt).toBeUndefined();
        expect(h.run(run.id)).toMatchObject({ awaitingUser: true });
        expect(h.run(run.id).autoAnswer).toBeUndefined();

        await Bun.sleep(50);
        expect(h.run(run.id).status).toBe('waiting_user');

        h.ok('run.answer', { runId: run.id, questionId, answer: 'B' });
        expect(await asked).toEqual({ words: 'B', files: [] });
        expect(await approved).toBe('allow_once');
        const settled = listItems(h.store.db, run.id, 0).find(item => item.body.kind === 'question');
        expect((settled?.body as { autoAnswered?: boolean }).autoAnswered).toBeUndefined();
    });

    test('auto-answers durable questions and resumes the run with timeout attribution', async () => {
        const { h, project } = await setup({ timings: { ...SHORT_TIMINGS, questionTimeoutMinuteMs: 10 } });
        const { runs } = h.daemon.services;
        const durableAnswers: string[] = [];
        runs.onDurableAnswer = id => durableAnswers.push(id);
        h.ok('settings.setAutopilotProfiles', {
            profiles: {
                safe: {
                    ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')),
                    grill: true,
                    grillTimeoutMinutes: 4,
                },
            },
        });
        const chat = createChat(h.store, {
            projectId: project.id,
            mode: 'autopilot',
            autopilotPolicy: defaultAutopilotPolicy('safe'),
        });
        const run = runs.createRun({
            project: getProject(h.store.db, project.id)!,
            role: 'orchestrator',
            chatId: chat.id,
            summary: 'Durable timeout test',
        });
        runs.setStatus(run.id, 'running');

        const questionId = runs.prepareDurableQuestion(run.id, {
            title: 'Deploy target?',
            options: [
                { id: 'staging', label: 'Staging', recommended: true },
                { id: 'prod', label: 'Production' },
            ],
            recommended: 'staging',
        });
        // While preparing, no autoAnswerAt or timer is active yet.
        const preparing = listItems(h.store.db, run.id, 0).find(item => item.body.kind === 'question');
        expect((preparing?.body as { autoAnswerAt?: number }).autoAnswerAt).toBeUndefined();

        runs.activateDurableQuestion(run.id, questionId);
        const activated = listItems(h.store.db, run.id, 0).find(item => item.body.kind === 'question');
        expect((activated?.body as { autoAnswerAt?: number }).autoAnswerAt).toBeNumber();

        await waitFor(() => durableAnswers.includes(run.id), 'durable question to auto-answer');
        const settled = listItems(h.store.db, run.id, 0).find(item => item.body.kind === 'question');
        expect(settled?.body).toMatchObject({
            kind: 'question',
            answer: 'Staging',
            autoAnswered: true,
            autoAnsweredAfterMinutes: 4,
        });
    });

    test('strips stale autoAnswerAt across live-to-durable preparation and daemon restart recovery', async () => {
        const first = await startHarness({ timings: { ...SHORT_TIMINGS, questionTimeoutMinuteMs: 1000 } });
        const project = first.openRepo();
        first.ok('settings.setAutopilotProfiles', {
            profiles: {
                safe: {
                    ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')),
                    grill: true,
                    grillTimeoutMinutes: 5,
                },
            },
        });
        const chat = createChat(first.store, {
            projectId: project.id,
            mode: 'autopilot',
            autopilotPolicy: defaultAutopilotPolicy('safe'),
        });
        const run = first.daemon.services.runs.createRun({
            project: getProject(first.store.db, project.id)!,
            role: 'orchestrator',
            chatId: chat.id,
            summary: 'Live-to-durable timeout cleanup',
        });
        first.daemon.services.runs.setStatus(run.id, 'running');

        const live = new AbortController();
        const asked = first.daemon.services.runs.ask(
            run.id,
            {
                title: 'Which branch?',
                options: [{ id: 'main', label: 'main', recommended: true }],
                recommended: 'main',
            },
            live.signal
        );
        const preparedId = first.daemon.services.runs.prepareLiveQuestion(run.id);
        expect(preparedId).toBeDefined();
        await expect(asked).rejects.toThrow();
        const preparing = listItems(first.store.db, run.id, 0).find(item => item.body.kind === 'question');
        expect(preparing?.body).toMatchObject({ kind: 'question', durable: true, state: 'preparing' });
        expect((preparing?.body as { autoAnswerAt?: number }).autoAnswerAt).toBeUndefined();
        expect(first.run(run.id).autoAnswer).toBeUndefined();

        first.daemon.services.runs.activateDurableQuestion(run.id, preparedId!);
        const activated = listItems(first.store.db, run.id, 0).find(item => item.body.kind === 'question');
        expect((activated?.body as { autoAnswerAt?: number }).autoAnswerAt).toBeNumber();
        expect(first.run(run.id).autoAnswer).toBeDefined();

        await first.stop();
        const second = await restartHarness(first);
        harnesses.push(second);
        const recovered = listItems(second.store.db, run.id, 0).find(item => item.body.kind === 'question');
        expect(recovered?.body).toMatchObject({ kind: 'question', durable: true });
        expect((recovered?.body as { autoAnswerAt?: number }).autoAnswerAt).toBeUndefined();
        expect(second.run(run.id)).toMatchObject({ awaitingUser: true });
        expect(second.run(run.id).autoAnswer).toBeUndefined();
    });
});
