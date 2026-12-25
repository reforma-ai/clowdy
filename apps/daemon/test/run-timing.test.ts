import { afterAll, afterEach, describe, expect, test } from 'bun:test';

import { getChat } from '../src/db/chats';
import { listItems } from '../src/db/items';
import {
    cleanTempDirs,
    latch,
    restartHarness,
    ScriptEngine,
    SHORT_TIMINGS,
    scriptEngines,
    startHarness,
    waitFor,
} from './helpers';

import type { Chat, RootSnapshot, Run } from '@clowdy/protocol';
import type { Harness, Script } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

async function setup(overrides: Parameters<typeof startHarness>[0] = {}) {
    const routes: [(prompt: string) => boolean, Script][] = [];
    const engine = new ScriptEngine(async function* (turn) {
        const route = routes.find(([matches]) => matches(turn.options.prompt));
        if (route) {
            yield* route[1](turn);
            return;
        }
        yield { type: 'session', sessionId: `s-${turn.number}` };
        yield { type: 'text', delta: 'Done', done: true };
        yield { type: 'done', result: 'Done' };
    });
    const h = await startHarness(
        {
            timings: SHORT_TIMINGS,
            ...overrides,
        },
        { engines: scriptEngines(engine) }
    );
    harnesses.push(h);
    const { project } = h.ok('project.add', { name: 'Timing', folders: [] }) as { project: { id: string } };

    return {
        h,
        engine,
        project,
        on(phrase: string, script: Script) {
            routes.push([prompt => prompt.includes(phrase), script]);
        },
        chatOf(chatId: string): Chat {
            return getChat(h.store.db, chatId)!;
        },
    };
}

describe('whole-tree runTiming and workPending', () => {
    test('keeps runTiming continuous across steer and resets on the next user message after settling', async () => {
        const { h, engine, project, on, chatOf } = await setup();
        engine.steerAnswer = () => true;
        const gate = latch();
        on('Start work', async function* ({ number, signal }) {
            yield { type: 'session', sessionId: `s-${number}` };
            yield { type: 'text', delta: 'working', done: false };
            await gate.wait(signal);
            yield { type: 'text', delta: 'Finished', done: true };
            yield { type: 'done', result: 'Finished' };
        });

        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' }) as { chat: Chat };
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Start work' }) as { runId: string };
        await waitFor(() => listItems(h.store.db, runId, 0).length >= 2, 'first turn streaming');

        const firstStart = chatOf(chat.id).runTiming?.startedAt;
        expect(firstStart).toBeNumber();
        expect(chatOf(chat.id).runTiming?.endedAt).toBeUndefined();

        h.ok('chat.send', { chatId: chat.id, text: 'Steer now', mode: 'steer' });
        await waitFor(() => engine.steered.length === 1, 'steer delivered');
        expect(chatOf(chat.id).runTiming?.startedAt).toBe(firstStart);
        expect(chatOf(chat.id).runTiming?.endedAt).toBeUndefined();

        gate.release();
        await waitFor(() => chatOf(chat.id).runTiming?.endedAt !== undefined, 'first cycle settles');
        const firstEnded = chatOf(chat.id).runTiming!.endedAt!;
        expect(firstEnded).toBeGreaterThanOrEqual(firstStart!);

        const secondGate = latch();
        on('Second task', async function* ({ number, signal }) {
            yield { type: 'session', sessionId: `s-${number}` };
            await secondGate.wait(signal);
            yield { type: 'text', delta: 'Second done', done: true };
            yield { type: 'done', result: 'Second done' };
        });

        h.ok('chat.send', { chatId: chat.id, text: 'Second task' });
        const secondStart = chatOf(chat.id).runTiming?.startedAt;
        expect(secondStart).toBeGreaterThanOrEqual(firstEnded);
        expect(chatOf(chat.id).runTiming?.endedAt).toBeUndefined();

        secondGate.release();
        await waitFor(() => chatOf(chat.id).runTiming?.endedAt !== undefined, 'second cycle settles');
    });

    test('preserves runTiming and sets workPending during the thread-notice window', async () => {
        const { h, project, on, chatOf } = await setup({
            timings: { ...SHORT_TIMINGS, noticeWindowMs: 250 },
        });
        const parentGate = latch();
        const childGate = latch();
        const reportGate = latch();

        on('Orchestrate', async function* ({ number, signal }) {
            yield { type: 'session', sessionId: `s-${number}` };
            await parentGate.wait(signal);
            yield { type: 'text', delta: 'Spawned child', done: true };
            yield { type: 'done', result: 'Spawned child' };
        });
        on('Child job', async function* ({ number, signal }) {
            yield { type: 'session', sessionId: `s-${number}` };
            await childGate.wait(signal);
            yield { type: 'text', delta: 'Child output', done: true };
            yield { type: 'done', result: 'Child output' };
        });
        on('[Thread "Worker"', async function* ({ number, signal }) {
            yield { type: 'session', sessionId: `s-${number}` };
            await reportGate.wait(signal);
            yield { type: 'text', delta: 'All wrapped up', done: true };
            yield { type: 'done', result: 'All wrapped up' };
        });

        const { chat: parent } = h.ok('chat.create', { projectId: project.id, mode: 'default' }) as { chat: Chat };
        const { runId: parentRunId } = h.ok('chat.send', { chatId: parent.id, text: 'Orchestrate' }) as {
            runId: string;
        };
        await waitFor(() => h.run(parentRunId).status === 'running', 'parent running');
        const originalStart = chatOf(parent.id).runTiming!.startedAt;

        const spawned = await h.daemon.services.threads.spawn(h.run(parentRunId), {
            title: 'Worker',
            prompt: 'Child job',
        });
        const childRunId = chatOf(spawned.threadId).orchestratorRunId!;
        await waitFor(() => h.run(childRunId).status === 'running', 'child running');

        parentGate.release();
        await waitFor(() => h.run(parentRunId).status === 'succeeded', 'parent turn ends while child works');
        expect(chatOf(parent.id).runTiming?.startedAt).toBe(originalStart);
        expect(chatOf(parent.id).runTiming?.endedAt).toBeUndefined();

        childGate.release();
        await waitFor(() => h.run(childRunId).status === 'succeeded', 'child finishes');

        // During noticeWindowMs, parent run is succeeded and child run is succeeded, yet workPending keeps it alive.
        expect(chatOf(parent.id).workPending).toBe(true);
        expect(chatOf(parent.id).runTiming?.startedAt).toBe(originalStart);
        expect(chatOf(parent.id).runTiming?.endedAt).toBeUndefined();

        const snapshot = (await (await h.fetch('/v1/snapshot')).json()) as RootSnapshot;
        expect(snapshot.activity?.chats.find(entry => entry.id === parent.id)?.workPending).toBe(true);

        await waitFor(() => h.run(parentRunId).status === 'running', 'parent wakes from thread notice');
        expect(chatOf(parent.id).runTiming?.startedAt).toBe(originalStart);
        expect(chatOf(parent.id).runTiming?.endedAt).toBeUndefined();

        reportGate.release();
        await waitFor(() => chatOf(parent.id).runTiming?.endedAt !== undefined, 'tree settles after report');
        expect(chatOf(parent.id).workPending).toBeUndefined();
        expect(chatOf(parent.id).runTiming!.startedAt).toBe(originalStart);
        expect(chatOf(parent.id).runTiming!.endedAt).toBeGreaterThanOrEqual(originalStart);
    });

    test('stamps endedAt on cancel and preserves completed runTiming across standalone compact', async () => {
        const { h, project, on, chatOf } = await setup();
        const gate = latch();
        on('Long turn', async function* ({ number, signal }) {
            yield { type: 'session', sessionId: `s-${number}` };
            await gate.wait(signal);
            yield { type: 'done' };
        });

        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' }) as { chat: Chat };
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Long turn' }) as { runId: string };
        await waitFor(() => h.run(runId).status === 'running', 'turn running');
        const startedAt = chatOf(chat.id).runTiming!.startedAt;

        h.ok('run.cancel', { runId });
        await waitFor(() => chatOf(chat.id).runTiming?.endedAt !== undefined, 'cancelled run settles timing');
        const savedTiming = chatOf(chat.id).runTiming!;
        expect(savedTiming.startedAt).toBe(startedAt);

        // Standalone compact from rest preserves the completed runTiming.
        h.ok('chat.compact', { chatId: chat.id });
        await waitFor(
            () => (h.run(runId) as Run).status === 'succeeded' || h.run(runId).status === 'cancelled',
            'compact settles'
        );
        expect(chatOf(chat.id).runTiming).toEqual(savedTiming);
    });

    test('settles interrupted active chat timing on daemon restart recovery', async () => {
        const { h, engine, project, on, chatOf } = await setup();
        const gate = latch();
        on('Interrupted work', async function* ({ number, signal }) {
            yield { type: 'session', sessionId: `s-${number}` };
            await gate.wait(signal);
            yield { type: 'done' };
        });

        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' }) as { chat: Chat };
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Interrupted work' }) as { runId: string };
        await waitFor(() => h.run(runId).status === 'running', 'turn running');
        const startedAt = chatOf(chat.id).runTiming!.startedAt;

        await h.stop();
        const restarted = await restartHarness(h, { engines: scriptEngines(engine) });
        harnesses.push(restarted);

        expect(restarted.run(runId).status).toBe('interrupted');
        const recovered = getChat(restarted.store.db, chat.id)?.runTiming;
        expect(recovered?.startedAt).toBe(startedAt);
        expect(recovered?.endedAt).toBeGreaterThanOrEqual(startedAt);
        // Recovery must end at last recorded activity, not include arbitrary downtime.
        expect(recovered!.endedAt!).toBeLessThanOrEqual(restarted.run(runId).finishedAt!);
    });

    test('keeps runTiming continuous across waiting_user (ask_user / approval)', async () => {
        const { h, project, on, chatOf } = await setup();
        const gate = latch();
        on('Ask first', async function* ({ number, signal }) {
            yield { type: 'session', sessionId: `s-${number}` };
            yield { type: 'text', delta: 'Checking', done: false };
            await gate.wait(signal);
            yield { type: 'text', delta: 'Answered', done: true };
            yield { type: 'done', result: 'Answered' };
        });

        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' }) as { chat: Chat };
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Ask first' }) as { runId: string };
        await waitFor(() => listItems(h.store.db, runId, 0).length >= 2, 'turn streaming');
        const startedAt = chatOf(chat.id).runTiming!.startedAt;

        const controller = new AbortController();
        const asking = h.daemon.services.runs.ask(
            runId,
            {
                title: 'Pick one',
                options: [{ id: 'a', label: 'A' }],
            },
            controller.signal
        );
        await waitFor(() => h.run(runId).status === 'waiting_user', 'run waiting_user');
        expect(chatOf(chat.id).runTiming?.startedAt).toBe(startedAt);
        expect(chatOf(chat.id).runTiming?.endedAt).toBeUndefined();

        const questionItem = listItems(h.store.db, runId, 0).find(item => item.body.kind === 'question');
        expect(questionItem?.body.kind).toBe('question');
        if (questionItem?.body.kind !== 'question') throw new Error('Expected question item');

        h.daemon.services.runs.answerQuestion(runId, questionItem.body.questionId, { answer: 'a' });
        await asking;
        await waitFor(() => h.run(runId).status === 'running', 'run resumed');
        expect(chatOf(chat.id).runTiming?.startedAt).toBe(startedAt);
        expect(chatOf(chat.id).runTiming?.endedAt).toBeUndefined();

        gate.release();
        await waitFor(() => chatOf(chat.id).runTiming?.endedAt !== undefined, 'cycle settles after wait');
        expect(chatOf(chat.id).runTiming!.startedAt).toBe(startedAt);
    });

    test('keeps runTiming continuous across autopilot nudges', async () => {
        const { h, on, chatOf } = await setup();
        const repoProject = h.openRepo();
        const backend = await h.useTaskBackend(repoProject.id);
        let turns = 0;
        let createdKey = '';
        const secondGate = latch();
        on('Initial autopilot', async function* (turn) {
            turns += 1;
            yield { type: 'session', sessionId: `s-${turn.number}` };
            const created = (await (async () => {
                for await (const _ of turn.call('task_create', { title: 'Open work' })) {
                    // Drain tool call generator.
                }
                const board = await backend.board();
                return board.tasks[0]?.key ?? '';
            })()) as string;
            createdKey = created;
            yield { type: 'text', delta: 'Turn 1', done: true };
            yield { type: 'done', result: 'Turn 1' };
        });
        on('are still open', async function* (turn) {
            turns += 1;
            yield { type: 'session', sessionId: `s-${turn.number}` };
            await secondGate.wait(turn.signal);
            for await (const _ of turn.call('task_update', { task: createdKey, status: 'Done' })) {
                // Close the task so Autopilot settles after this turn.
            }
            yield { type: 'text', delta: 'Turn 2', done: true };
            yield { type: 'done', result: 'Turn 2' };
        });

        const { chat } = h.ok('chat.create', { projectId: repoProject.id, mode: 'autopilot' }) as { chat: Chat };
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Initial autopilot' }) as { runId: string };
        await waitFor(() => turns >= 2 && h.run(runId).status === 'running', 'autopilot nudged turn 2 running');
        const startedAt = chatOf(chat.id).runTiming!.startedAt;
        expect(chatOf(chat.id).runTiming?.endedAt).toBeUndefined();

        secondGate.release();
        await waitFor(() => chatOf(chat.id).runTiming?.endedAt !== undefined, 'autopilot cycle settles');
        expect(turns).toBe(2);
        expect(chatOf(chat.id).runTiming!.startedAt).toBe(startedAt);
    });
});
