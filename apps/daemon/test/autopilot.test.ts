import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { defaultAutopilotPolicy, normalizeAutopilotPolicy, preferencesFromAutopilotPolicy } from '@clowdy/protocol';

import { workerStoreFor } from '../src/backend/client';
import { getChat } from '../src/db/chats';
import { listItems } from '../src/db/items';
import { getProject } from '../src/db/projects';
import { insertWorkflowRun, updateWorkflowRun } from '../src/db/workflowRuns';
import { createChat, setChatAutopilot } from '../src/domain/chats';
import { rootSnapshot } from '../src/domain/snapshots';
import {
    continueText,
    decideContinue,
    MANUAL_MAX_CONTINUES,
    MAX_CONTINUES,
    SAFE_MAX_CONTINUES,
} from '../src/runs/autopilot';
import { autopilotPolicyKey, systemPrompt } from '../src/runs/prompts';
import {
    cleanTempDirs,
    latch,
    restartHarness,
    ScriptEngine,
    scriptEngines,
    startHarness,
    untilAborted,
    waitFor,
} from './helpers';

import type { Chat, TaskStatusCategory, WorkflowRun, WorkflowRunState } from '@clowdy/protocol';
import type { EngineEvent } from '../src/engine/types';
import type { ContinueInput } from '../src/runs/autopilot';
import type { Harness, Turn } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

const todo = { key: 'CLO-1', category: 'todo', blocked: false } as const;

/** An Autopilot orchestrator that ended a turn with one task to do. */
const stopped = (overrides: Partial<ContinueInput> = {}): ContinueInput => ({
    mode: 'autopilot',
    thread: false,
    archived: false,
    status: 'succeeded',
    threadsWorking: false,
    queued: false,
    tasks: [todo],
    sent: 0,
    ...overrides,
});

describe('decideContinue', () => {
    test('nudges with the keys of the tasks that are open', () => {
        const tasks = [
            todo,
            { key: 'CLO-2', category: 'active', blocked: false },
            { key: 'CLO-3', category: 'review', blocked: false },
            { key: 'CLO-4', category: 'done', blocked: false },
            { key: 'CLO-5', category: 'canceled', blocked: false },
            { key: 'CLO-6', category: 'backlog', blocked: false },
            { key: 'CLO-7', category: 'todo', blocked: true },
        ] as const;

        expect(decideContinue(stopped({ tasks }))).toEqual({ send: true, keys: ['CLO-1', 'CLO-2'] });
        expect(continueText(['CLO-1', 'CLO-2'])).toBe(
            'Your tasks CLO-1, CLO-2 are still open. Read them and follow any plan references before resuming. Continue ready work and keep assigned stages with their threads. Mark a task Blocked with a comment if it waits on the user.'
        );
    });

    test.each<[string, Partial<ContinueInput>]>([
        ['the chat is in the default mode', { mode: 'default' }],
        ['the chat is a thread', { thread: true }],
        ['the chat is archived', { archived: true }],
        ['it waits for an answer or an approval', { status: 'waiting_user' }],
        ['a usage limit holds it', { status: 'blocked' }],
        ['it waits for background work', { status: 'waiting_background' }],
        ['it failed', { status: 'failed' }],
        ['the person stopped it', { status: 'cancelled' }],
        ['the daemon restarted under it', { status: 'interrupted' }],
        ['a thread of the chat still works', { threadsWorking: true }],
        ['a message waits in the chat', { queued: true }],
        ['the cap is reached', { sent: MAX_CONTINUES }],
        ['no task is linked', { tasks: [] }],
        ['every open task is blocked', { tasks: [{ ...todo, blocked: true }] }],
        ['every task is in review', { tasks: [{ ...todo, category: 'review' as TaskStatusCategory }] }],
    ])('sends nothing when %s', (_, overrides) => {
        expect(decideContinue(stopped(overrides))).toEqual({ send: false });
    });

    test('nudges until the cap (1 in safe, 3 in full) and honors explicit continueTasks overrides', () => {
        expect(decideContinue(stopped({ sent: MAX_CONTINUES - 1 })).send).toBe(true);
        expect(decideContinue(stopped({ level: 'full', sent: MAX_CONTINUES - 1 })).send).toBe(true);
        expect(decideContinue(stopped({ level: 'full', sent: MAX_CONTINUES })).send).toBe(false);
        expect(decideContinue(stopped({ level: 'safe', sent: SAFE_MAX_CONTINUES - 1 })).send).toBe(true);
        expect(decideContinue(stopped({ level: 'safe', sent: SAFE_MAX_CONTINUES })).send).toBe(false);
        expect(decideContinue(stopped({ level: 'safe', continueTasks: false, sent: 0 })).send).toBe(false);
        expect(decideContinue(stopped({ level: 'full', continueTasks: false, sent: 0 })).send).toBe(false);
        expect(
            decideContinue(
                stopped({ mode: 'default', level: 'off', continueTasks: true, sent: MANUAL_MAX_CONTINUES - 1 })
            ).send
        ).toBe(true);
        expect(
            decideContinue(stopped({ mode: 'default', level: 'off', continueTasks: true, sent: MANUAL_MAX_CONTINUES }))
                .send
        ).toBe(false);
    });
});

type TaskInput = { title: string; status?: string; labels?: string[] };

/**
 * An orchestrator whose first turn creates `tasks` (linked to its chat, as the tasks an agent makes are), then says it stopped and ends; `during` runs
 * inside every turn, once the tasks exist.
 */
function stopsWith(tasks: TaskInput[], during?: (turn: Turn) => AsyncGenerator<EngineEvent>) {
    return async function* (turn: Turn): AsyncGenerator<EngineEvent> {
        yield { type: 'session', sessionId: `s-${turn.number}` };

        if (turn.number === 1) {
            for (const task of tasks) {
                yield* turn.call('task_create', task);
            }
        }

        if (during) {
            yield* during(turn);
        }

        yield { type: 'text', delta: 'Stopping here', done: true };
        yield { type: 'done', result: 'Stopping here' };
    };
}

async function setup(script: (turn: Turn) => AsyncGenerator<EngineEvent>) {
    const engine = new ScriptEngine(script);
    const h = await startHarness({}, { engines: scriptEngines(engine) });

    harnesses.push(h);

    const project = h.openRepo();
    const backend = await h.useTaskBackend(project.id);
    const chat = (fields: Record<string, unknown> = {}) =>
        h.ok('chat.create', {
            projectId: project.id,
            ...(fields.mode === undefined &&
                fields.autopilotPolicy === undefined && { autopilotPolicy: defaultAutopilotPolicy('full') }),
            mode: 'autopilot',
            ...fields,
        }).chat as Chat;
    const send = (chatId: string, text: string) => h.ok('chat.send', { chatId, text }) as { runId: string };
    const nudges = (chatId: string) =>
        listItems(h.store.db, getChat(h.store.db, chatId)!.orchestratorRunId!, 0).flatMap(item =>
            item.body.kind === 'user' && item.body.from?.kind === 'autopilot' ? [item.body.text] : []
        );
    /** Gives the daemon time to nudge, were it going to. */
    const settle = () => Bun.sleep(150);

    return { h, engine, project, backend, chat, send, nudges, settle };
}

const FIRST = 'REP-1';

/** A run of a workflow that the chat `originChatId` started, in `state`. */
function workflowRun(projectId: string, originChatId: string, state: WorkflowRunState): WorkflowRun {
    return {
        id: `wfr_${originChatId}`,
        projectId,
        originChatId,
        name: 'review-change',
        description: 'Review a change',
        phases: [],
        sourceHash: 'ab'.repeat(32),
        state,
        limits: {
            maxConcurrentAgents: 8,
            maxAgentCalls: 100,
            runTimeoutMs: 1000,
            callTimeoutMs: 1000,
            maxRecoveries: 3,
        },
        folder: '/work',
        recoveries: 0,
        notice: 'pending',
        createdAt: Date.now(),
    };
}

describe('a stopped Autopilot orchestrator', () => {
    test('is continued again and again, up to the cap, and the stream shows who wrote the message', async () => {
        const { engine, chat, send, nudges, settle } = await setup(stopsWith([{ title: 'Build it' }]));
        const made = chat();

        send(made.id, 'Go');
        await waitFor(() => engine.turns.length === 1 + MAX_CONTINUES, 'the nudges');
        await settle();

        expect(engine.turns).toHaveLength(1 + MAX_CONTINUES);
        expect(engine.turns[1].prompt).toContain(continueText([FIRST]));
        expect(nudges(made.id)).toEqual(Array(MAX_CONTINUES).fill(continueText([FIRST])));
    });

    test('caps Copilot (safe) auto-continuations at 1 while Full Autopilot allows 3', async () => {
        const { engine, chat, send, nudges, settle } = await setup(stopsWith([{ title: 'Build it' }]));
        const safeChat = chat({ autopilotPolicy: defaultAutopilotPolicy('safe') });

        send(safeChat.id, 'Go');
        await waitFor(() => engine.turns.length === 1 + SAFE_MAX_CONTINUES, 'the safe nudge');
        await settle();

        expect(engine.turns).toHaveLength(1 + SAFE_MAX_CONTINUES);
        expect(nudges(safeChat.id)).toEqual([continueText([FIRST])]);
    });

    test('recovers the continuation decision before publishing completion', async () => {
        const gate = latch();
        const { h, engine, chat, send } = await setup(
            stopsWith([{ title: 'Build it' }], async function* (turn) {
                if (turn.number > 1) await gate.wait(turn.signal);
                yield* [];
            })
        );
        const made = chat();
        // Simulate a process lost after committing the terminal status and before its post-commit callback.
        h.daemon.services.runs.onOrchestratorStatus = () => undefined;
        const { runId } = send(made.id, 'Go');
        await waitFor(() => h.run(runId).status === 'succeeded', 'the first turn to finish');
        expect(getChat(h.store.db, made.id)?.completion).toBeUndefined();
        await h.stop();
        const restarted = await restartHarness(h, { engines: scriptEngines(engine) });
        harnesses.push(restarted);
        await waitFor(() => engine.turns.length >= 2, 'the recovered continuation');
        expect(getChat(restarted.store.db, made.id)?.completion).toBeUndefined();
        expect(
            listItems(restarted.store.db, runId, 0).some(
                item => item.body.kind === 'user' && item.body.from?.kind === 'autopilot'
            )
        ).toBe(true);
        gate.release();
        await waitFor(
            () => engine.turns.length === 1 + MAX_CONTINUES && restarted.run(runId).status === 'succeeded',
            'continuations to settle'
        );
    });

    test('holds a continuation when preparing its message fails', async () => {
        const gate = latch();
        const { h, project, backend, chat, send } = await setup(
            stopsWith([{ title: 'Build it' }], async function* (turn) {
                await gate.wait(turn.signal);
                yield* [];
            })
        );
        const made = chat();
        const { runId } = send(made.id, 'Go');
        await waitFor(async () => (await backend.board()).tasks.length > 0, 'the task to be created');
        const attachments = h.daemon.services.attachments;
        const claim = attachments.claim;
        attachments.claim = () => {
            throw new Error('attachment setup failed');
        };
        gate.release();
        const held = await waitFor(() => {
            const current = getChat(h.store.db, made.id);
            return current?.queuePaused === 'failed' && current.queue?.[0];
        }, 'the continuation to be held');
        expect(held.from).toEqual({ kind: 'autopilot', reason: { kind: 'tasks', keys: [FIRST] } });
        expect(h.run(runId).status).toBe('succeeded');
        expect(getChat(h.store.db, made.id)?.completion).toBeUndefined();
        attachments.claim = claim;
        h.ok('chat.sendQueued', { chatId: made.id, itemId: held.id });
        await waitFor(
            () => h.run(runId).status === 'succeeded' && !getChat(h.store.db, made.id)?.queue,
            'the held continuation to run'
        );
    });

    test('holds a continuation when the provider is disabled before the decision', async () => {
        const gate = latch();
        const { h, chat, send } = await setup(
            stopsWith([{ title: 'Build it' }], async function* (turn) {
                await gate.wait(turn.signal);
                yield* [];
            })
        );
        const made = chat();
        const { runId } = send(made.id, 'Go');
        await waitFor(() => h.run(runId).status === 'running', 'the turn to start');
        h.daemon.services.agents.isEnabled = () => false;
        gate.release();
        const held = await waitFor(() => {
            const current = getChat(h.store.db, made.id);
            return current?.queuePaused === 'failed' && current.queue?.[0];
        }, 'the continuation to be held');
        expect(held.from).toEqual({ kind: 'autopilot', reason: { kind: 'tasks', keys: [FIRST] } });
        expect(getChat(h.store.db, made.id)?.completion).toBeUndefined();
    });

    test('keeps the continuation cap when the daemon restarts before the decision', async () => {
        const gate = latch();
        const { h, engine, chat, send } = await setup(
            stopsWith([{ title: 'Build it' }], async function* (turn) {
                if (turn.number === 1 + MAX_CONTINUES) await gate.wait(turn.signal);
                yield* [];
            })
        );
        const made = chat();
        const { runId } = send(made.id, 'Go');
        await waitFor(() => engine.turns.length === 1 + MAX_CONTINUES, 'the final allowed continuation');
        h.daemon.services.runs.onOrchestratorStatus = () => undefined;
        gate.release();
        await waitFor(() => h.run(runId).status === 'succeeded', 'the capped turn to finish');
        await h.stop();
        const restarted = await restartHarness(h, { engines: scriptEngines(engine) });
        harnesses.push(restarted);
        await waitFor(() => getChat(restarted.store.db, made.id)?.completion, 'the recovered decision');
        const continuations = listItems(restarted.store.db, runId, 0).filter(
            item => item.body.kind === 'user' && item.body.from?.kind === 'autopilot'
        );
        expect({ turns: engine.turns.length, continuations: continuations.length }).toEqual({
            turns: 1 + MAX_CONTINUES,
            continuations: MAX_CONTINUES,
        });
    });

    test('task progress before recovery resets the persisted continuation cap', async () => {
        const gate = latch();
        const { h, engine, project, backend, chat, send } = await setup(
            stopsWith([{ title: 'Build it' }], async function* (turn) {
                if (turn.number === 1 + MAX_CONTINUES) await gate.wait(turn.signal);
                yield* [];
            })
        );
        const made = chat();
        const { runId } = send(made.id, 'Go');
        await waitFor(() => engine.turns.length === 1 + MAX_CONTINUES, 'the final allowed continuation');
        h.daemon.services.runs.onOrchestratorStatus = () => undefined;
        gate.release();
        await waitFor(() => h.run(runId).status === 'succeeded', 'the capped turn to finish');
        const task = (await backend.board()).tasks[0];
        const active = h.statuses(project.id).find(status => status.category === 'active')!;
        await backend.request('PATCH', `/tasks/${task.id}`, { status: active.id });
        await h.stop();
        const restarted = await restartHarness(h, { engines: scriptEngines(engine) });
        harnesses.push(restarted);
        await waitFor(() => engine.turns.length === 1 + 2 * MAX_CONTINUES, 'continuations after task progress');
        await waitFor(() => getChat(restarted.store.db, made.id)?.completion, 'the new capped turn to complete');
        const continuations = listItems(restarted.store.db, runId, 0).filter(
            item => item.body.kind === 'user' && item.body.from?.kind === 'autopilot'
        );
        expect(continuations).toHaveLength(2 * MAX_CONTINUES);
    });

    test('a person writing after a restart resets the persisted continuation cap', async () => {
        const { h, engine, chat, send } = await setup(stopsWith([{ title: 'Build it' }]));
        const made = chat();
        const { runId } = send(made.id, 'Go');
        await waitFor(() => getChat(h.store.db, made.id)?.completion, 'the capped turn to complete');
        await h.stop();
        const restarted = await restartHarness(h, { engines: scriptEngines(engine) });
        harnesses.push(restarted);
        restarted.ok('chat.send', { chatId: made.id, text: 'Keep going' });
        await waitFor(() => engine.turns.length === 2 * (1 + MAX_CONTINUES), 'the new continuations');
        await waitFor(() => getChat(restarted.store.db, made.id)?.completion, 'the new capped turn to complete');
        const continuations = listItems(restarted.store.db, runId, 0).filter(
            item => item.body.kind === 'user' && item.body.from?.kind === 'autopilot'
        );
        expect(continuations).toHaveLength(2 * MAX_CONTINUES);
    });

    test('is continued again after the person writes', async () => {
        const { engine, chat, send, nudges, settle } = await setup(stopsWith([{ title: 'Build it' }]));
        const made = chat();

        send(made.id, 'Go');
        await waitFor(() => engine.turns.length === 1 + MAX_CONTINUES, 'the first nudges');
        await settle();
        send(made.id, 'Keep going');
        await waitFor(() => engine.turns.length === 2 * (1 + MAX_CONTINUES), 'the nudges after the message');
        await settle();

        expect(engine.turns).toHaveLength(2 * (1 + MAX_CONTINUES));
        expect(nudges(made.id)).toHaveLength(2 * MAX_CONTINUES);
    });

    test('is continued again after a linked task moved', async () => {
        const { engine, chat, send, settle } = await setup(
            stopsWith([{ title: 'Build it' }], async function* (turn) {
                // The second turn makes progress on the task.
                if (turn.number === 2) {
                    yield* turn.call('task_update', { taskId: FIRST, status: 'active' });
                }
            })
        );

        send(chat().id, 'Go');
        await waitFor(() => engine.turns.length === 2 + MAX_CONTINUES, 'the nudges');
        await settle();

        expect(engine.turns).toHaveLength(2 + MAX_CONTINUES);
    });

    test.each(['review', 'done', 'canceled'])('is not continued when its task is in %s', async status => {
        const { engine, chat, send, settle } = await setup(stopsWith([{ title: 'Build it', status }]));

        send(chat().id, 'Go');
        await settle();

        expect(engine.turns).toHaveLength(1);
    });

    test('is not continued when its task is Blocked, and is when the label comes off', async () => {
        const { engine, chat, send, settle } = await setup(
            stopsWith([{ title: 'Build it', labels: ['Blocked'] }], async function* (turn) {
                if (turn.number === 2) {
                    yield* turn.call('task_update', { taskId: FIRST, removeLabels: ['Blocked'] });
                }
            })
        );
        const made = chat();

        send(made.id, 'Go');
        await settle();
        expect(engine.turns).toHaveLength(1);

        send(made.id, 'Look again');
        await waitFor(() => engine.turns.length === 2 + MAX_CONTINUES, 'the nudges');
        await settle();
    });

    test('is never continued in the default mode by default', async () => {
        const { engine, chat, send, settle } = await setup(stopsWith([{ title: 'Build it' }]));

        send(chat({ mode: 'default' }).id, 'Go');
        await settle();

        expect(engine.turns).toHaveLength(1);
    });

    test('continues once in Manual mode when continueTasks is enabled', async () => {
        const { h, engine, chat, send, settle } = await setup(stopsWith([{ title: 'Build it' }]));
        const manualPolicy = { ...defaultAutopilotPolicy('off'), continueTasks: true };
        h.ok('settings.setAutopilotProfiles', {
            profiles: { off: preferencesFromAutopilotPolicy(manualPolicy) },
        });
        const manualContinue = chat({ mode: 'default' });
        setChatAutopilot(h.store, manualContinue.id, manualPolicy);

        send(manualContinue.id, 'Go');
        await waitFor(() => engine.turns.length === 1 + MANUAL_MAX_CONTINUES, 'manual continuation');
        await settle();

        expect(engine.turns).toHaveLength(1 + MANUAL_MAX_CONTINUES);
    });

    test('does not continue in Copilot or Autopilot when continueTasks is turned off', async () => {
        for (const level of ['safe', 'full'] as const) {
            const { h, engine, chat, send, settle } = await setup(stopsWith([{ title: 'Build it' }]));
            const disabledPolicy = { ...defaultAutopilotPolicy(level), continueTasks: false };
            h.ok('settings.setAutopilotProfiles', {
                profiles: { [level]: preferencesFromAutopilotPolicy(disabledPolicy) },
            });
            const made = chat({ mode: 'autopilot' });
            setChatAutopilot(h.store, made.id, disabledPolicy);

            send(made.id, 'Go');
            await settle();

            expect(engine.turns).toHaveLength(1);
        }
    });

    test('is never continued in a thread', async () => {
        const { h, engine, project, send, settle } = await setup(stopsWith([{ title: 'Build it' }]));
        const parent = createChat(h.store, { projectId: project.id });
        const thread = createChat(h.store, { projectId: project.id, parentChatId: parent.id });

        send(thread.id, 'Go');
        await settle();

        expect(engine.turns).toHaveLength(1);
    });

    test('is not continued after a failure', async () => {
        const { h, engine, chat, send, settle } = await setup(
            stopsWith([{ title: 'Build it' }], async function* () {
                yield { type: 'text', delta: 'Working', done: true };
                throw new Error('The agent crashed');
            })
        );
        const { runId } = send(chat().id, 'Go');

        await waitFor(() => h.run(runId).status === 'failed', 'the failure');
        await settle();

        expect(engine.turns).toHaveLength(1);
    });

    test('is not continued after the person stops it', async () => {
        const { h, engine, chat, send, settle } = await setup(
            stopsWith([{ title: 'Build it' }], async function* (turn) {
                yield { type: 'text', delta: 'Working', done: true };
                await untilAborted(turn.signal);
            })
        );
        const { runId } = send(chat().id, 'Go');

        await waitFor(() => h.run(runId).status === 'running' && engine.turns.length === 1, 'the turn');
        await Bun.sleep(50);
        h.ok('run.cancel', { runId });
        await settle();

        expect(engine.turns).toHaveLength(1);
    });

    test('waits for the answer to its question, then is continued', async () => {
        const { h, engine, chat, send, settle } = await setup(
            stopsWith([{ title: 'Build it' }], async function* (turn) {
                if (turn.number === 1) {
                    yield* turn.call('ask_user', {
                        questions: [
                            { id: 'colour', prompt: 'Which colour?', options: [{ id: 'blue', label: 'Blue' }] },
                        ],
                    });
                }
            })
        );
        // The question tool is the default mode's: the chat changes to Autopilot while the question waits.
        const made = chat({ mode: 'default' });
        const { runId } = send(made.id, 'Go');

        await waitFor(() => h.run(runId).status === 'waiting_user', 'the question');
        h.ok('chat.setMode', { chatId: made.id, mode: 'autopilot' });
        await settle();
        expect(engine.turns).toHaveLength(1);

        const question = listItems(h.store.db, runId, 0).find(item => item.body.kind === 'question')!.body as {
            questionId: string;
        };

        h.ok('run.answer', { runId, questionId: question.questionId, answer: 'blue' });
        await waitFor(() => engine.turns.length >= 2, 'the nudge after the answer');
        await settle();
    });

    test('waits while a thread of the chat works, then is continued', async () => {
        const gate = latch();
        const { engine, chat, send, settle } = await setup(
            stopsWith([{ title: 'Build it' }], async function* (turn) {
                if (turn.number === 1) {
                    yield* turn.call('thread_spawn', { prompt: 'Do the side work' });
                } else if (turn.options.prompt.includes('Do the side work')) {
                    await gate.wait(turn.signal);
                }
            })
        );

        send(chat().id, 'Go');
        await waitFor(() => engine.turns.length === 2, 'the thread to start');
        await settle();
        expect(engine.turns).toHaveLength(2);

        gate.release();
        await waitFor(() => engine.turns.length > 2, 'the turns after the thread finished');
        await settle();
    });

    test.each<WorkflowRunState>(['queued', 'running'])(
        'waits while a workflow run it started is %s, with no worker started yet, as it waits for a thread',
        async state => {
            const { h, engine, project, chat, send, nudges, settle } = await setup(stopsWith([{ title: 'Build it' }]));
            const made = chat();

            insertWorkflowRun(h.store.db, workflowRun(project.id, made.id, state), 'return 1;');
            send(made.id, 'Go');
            await waitFor(() => engine.turns.length === 1, 'the first turn');
            await settle();

            expect(engine.turns).toHaveLength(1);
            expect(nudges(made.id)).toEqual([]);
        }
    );

    test.each<WorkflowRunState>(['succeeded', 'failed', 'cancelled', 'interrupted'])(
        'is continued as usual when its workflow run is %s',
        async state => {
            const { h, engine, project, chat, send, nudges, settle } = await setup(stopsWith([{ title: 'Build it' }]));
            const made = chat();

            insertWorkflowRun(h.store.db, workflowRun(project.id, made.id, 'running'), 'return 1;');
            updateWorkflowRun(h.store.db, { ...workflowRun(project.id, made.id, state), finishedAt: Date.now() });
            send(made.id, 'Go');
            await waitFor(() => engine.turns.length === 1 + MAX_CONTINUES, 'the nudges');
            await settle();

            expect(nudges(made.id)).toHaveLength(MAX_CONTINUES);
        }
    );

    test('nudges and stops on linked backend Space tasks', async () => {
        const { BackendStore } = await import('../src/backend/store');
        const { startBackend } = await import('../src/backend/server');
        const { BackendMachines } = await import('../src/backend/machines');
        const { mkdtempSync, rmSync } = await import('node:fs');
        const { tmpdir } = await import('node:os');
        const { join } = await import('node:path');
        const backendDir = mkdtempSync(join(tmpdir(), 'clowdy-autopilot-backend-'));
        const store = await BackendStore.openSqlite(backendDir);
        const { client, team } = (await store.db.write(async tx => store.bootstrap(tx)))!;
        const space = await store.db.write(async tx => store.createSpace(tx, client.principal, team.id, 'Autopilot'));
        const server = startBackend(store);
        const url = `http://127.0.0.1:${server.port}`;
        const { h, engine, project, chat, send, settle } = await setup(
            stopsWith([{ title: 'Remote work' }], async function* (turn) {
                if (turn.number === 2) {
                    yield* turn.call('task_update', { taskId: 'AUT-1', status: 'Done' });
                }
            })
        );
        try {
            const machines = new BackendMachines(store);
            const { code } = await store.db.write(async tx => machines.createPairing(tx, client.principal));
            const { status } = await h.fetch('/v1/backend-worker/pair', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ url, code }),
            });
            expect(status).toBe(200);
            const ws = workerStoreFor(h.config.dataDir);
            ws.link(project.id, store.backendId, space.id);
            const made = chat();
            send(made.id, 'Go');
            await waitFor(() => engine.turns.length === 2, 'backend autopilot nudge');
            await settle();
            expect(engine.turns).toHaveLength(2);
        } finally {
            server.stop(true);
            await store.close();
            rmSync(backendDir, { recursive: true, force: true });
        }
    });

    test.each([
        ['autopilot', 1],
        ['default', 0],
    ] as const)(
        'publishes completion in %s mode when the linked task backend is unavailable',
        async (mode, taskReads) => {
            const { h, engine, project, chat, send } = await setup(stopsWith([]));
            const requests: string[] = [];
            const backend = Bun.serve({
                hostname: '127.0.0.1',
                port: 0,
                fetch: request => {
                    requests.push(new URL(request.url).pathname);
                    return Response.json({ error: 'unavailable' }, { status: 503 });
                },
            });
            try {
                const worker = workerStoreFor(h.config.dataDir);
                worker.saveMembership({
                    backendId: 'test-backend',
                    machineId: 'test-machine',
                    url: backend.url.origin,
                    token: 'test-token',
                    ca: null,
                });
                worker.link(project.id, 'test-backend', 'test-space');

                const made = chat({ mode });
                const { runId } = send(made.id, 'Go');
                const completion = await waitFor(() => getChat(h.store.db, made.id)?.completion, 'the chat completion');

                expect({
                    runId: completion.runId,
                    status: h.run(runId).status,
                    turns: engine.turns.length,
                }).toEqual({
                    runId,
                    status: 'succeeded',
                    turns: 1,
                });
                // A settings failure may have already marked this backend unavailable before the task read
                expect(requests.filter(path => path === '/v1/spaces/test-space/tasks').length).toBeLessThanOrEqual(
                    taskReads
                );
            } finally {
                backend.stop(true);
            }
        }
    );
});

describe('granular Autopilot policies', () => {
    test('persists chat.setAutopilot policy and synchronizes legacy ChatMode across restarts', async () => {
        const { h, engine, chat } = await setup(stopsWith([]));
        const made = chat({ autopilotPolicy: defaultAutopilotPolicy('safe') });

        expect(made.mode).toBe('autopilot');
        expect(made.autopilotPolicy).toEqual(defaultAutopilotPolicy('safe'));

        // Global profiles define mode settings for all chats; existing chats inherit changes immediately.
        const customSafePrefs = {
            ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')),
            review: { code: true, visual: true },
            delivery: {
                mode: 'merge-checkout' as const,
                triage: { enabled: false, comments: 'bots' as const, autoReply: false, mergeWhenReady: false },
            },
        };
        h.ok('settings.setAutopilotProfiles', { profiles: { safe: customSafePrefs } });
        const existingRun = h.daemon.services.runs.createRun({
            project: getProject(h.store.db, made.projectId)!,
            role: 'orchestrator',
            chatId: made.id,
            summary: 'Check live global profile',
            nextPrompt: 'Check',
        });
        expect(h.daemon.services.runs.policyOf(existingRun)).toMatchObject({
            level: 'safe',
            review: customSafePrefs.review,
            delivery: { mode: 'merge-checkout', triage: { enabled: false } },
        });

        const { chat: updated } = h.ok('chat.setAutopilot', {
            chatId: made.id,
            policy: defaultAutopilotPolicy('safe'),
        }) as { chat: Chat };
        expect(updated.autopilotPolicy).toMatchObject({
            level: 'safe',
            lastActiveLevel: 'safe',
            review: customSafePrefs.review,
            delivery: { mode: customSafePrefs.delivery.mode, triage: { enabled: false } },
        });

        // Switching to Off via setMode applies the global Off profile while preserving lastActiveLevel.
        const { chat: off } = h.ok('chat.setMode', { chatId: made.id, mode: 'default' }) as { chat: Chat };
        expect(off.mode).toBe('default');
        expect(off.autopilotPolicy).toMatchObject({
            level: 'off',
            lastActiveLevel: 'safe',
            review: defaultAutopilotPolicy('off').review,
            delivery: { mode: 'keep', triage: { enabled: false } },
        });

        // Turning off via chat.setAutopilot without lastActiveLevel preserves a previous Full active level.
        h.ok('chat.setAutopilot', { chatId: made.id, policy: defaultAutopilotPolicy('full') });
        const { lastActiveLevel: _, ...offWithoutLast } = defaultAutopilotPolicy('off');
        const { chat: fullOff } = h.ok('chat.setAutopilot', { chatId: made.id, policy: offWithoutLast }) as {
            chat: Chat;
        };
        expect(fullOff.autopilotPolicy?.lastActiveLevel).toBe('full');
        const { chat: restored } = h.ok('chat.setMode', { chatId: made.id, mode: 'autopilot' }) as { chat: Chat };
        expect(restored.autopilotPolicy?.level).toBe('full');

        await h.stop();
        const restarted = await restartHarness(h, { engines: scriptEngines(engine) });
        harnesses.push(restarted);
        const reloaded = getChat(restarted.store.db, made.id);
        expect(reloaded?.autopilotPolicy).toEqual(restored.autopilotPolicy);
    });

    test('tells the agent once when the settings of its chat changed since its last turn', async () => {
        const { h, engine, chat, send, settle } = await setup(stopsWith([]));
        const made = chat({ autopilotPolicy: defaultAutopilotPolicy('off') });
        const turn = async (text: string) => {
            const before = engine.turns.length;
            send(made.id, text);
            await waitFor(() => engine.turns.length === before + 1, `the turn of "${text}"`);
            await settle();
            return engine.turns[before]!.prompt;
        };
        const notice = 'These are the current settings of this chat';

        expect(await turn('One')).not.toContain(notice);
        expect(await turn('Two')).not.toContain(notice);

        const full = defaultAutopilotPolicy('full');
        const merging = {
            ...full,
            delivery: { mode: 'pr' as const, triage: { ...full.delivery.triage, mergeWhenReady: true } },
        };
        h.ok('settings.setAutopilotProfiles', { profiles: { full: preferencesFromAutopilotPolicy(merging) } });
        h.ok('chat.setAutopilot', { chatId: made.id, policy: merging });

        const told = await turn('Three');
        expect(told.startsWith('Three')).toBe(true);
        expect(told).toContain(notice);
        expect(told).toContain('Autopilot Full mode');
        expect(told).toContain('Clowdy never merges the PR itself');
        expect(await turn('Four')).not.toContain(notice);
    });

    test('tells changed settings again when the agent failed before it said anything', async () => {
        const { h, engine, chat, send } = await setup(async function* ({ number }) {
            yield { type: 'session', sessionId: 's1' };
            if (number === 2) throw new Error('Not signed in');
            yield { type: 'text', delta: 'Done', done: true };
            yield { type: 'done', result: 'Done' };
        });
        const made = chat({ autopilotPolicy: defaultAutopilotPolicy('off') });
        const turn = async (text: string, status: string) => {
            const before = engine.turns.length;
            const { runId } = send(made.id, text);
            await waitFor(() => engine.turns.length > before && h.run(runId).status === status, `"${text}" to end`);
            return engine.turns[before]!.prompt;
        };
        const notice = 'These are the current settings of this chat';

        await turn('One', 'succeeded');
        h.ok('chat.setAutopilot', { chatId: made.id, policy: defaultAutopilotPolicy('safe') });
        expect(await turn('Two', 'failed')).toContain(notice);
        expect(await turn('Three', 'succeeded')).toContain(notice);
        expect(await turn('Four', 'succeeded')).not.toContain(notice);
    });

    test('gates browser site approvals on visual review or full level', async () => {
        const gate = latch();
        const { h, chat, send } = await setup(
            stopsWith([], async function* (turn) {
                await gate.wait(turn.signal);
                yield* [];
            })
        );
        const safeChat = chat({ autopilotPolicy: defaultAutopilotPolicy('safe') });
        const offChat = chat({ autopilotPolicy: defaultAutopilotPolicy('off') });
        const childOfOff = createChat(h.store, {
            projectId: offChat.projectId,
            parentChatId: offChat.id,
            mode: 'autopilot',
        });
        const fullChat = chat({ autopilotPolicy: defaultAutopilotPolicy('full') });

        const runs = h.daemon.services.runs;
        const rSafe = h.run(send(safeChat.id, 'Go').runId);
        const rOff = h.run(send(offChat.id, 'Go').runId);
        const rChildOfOff = h.run(send(childOfOff.id, 'Go').runId);
        const rFull = h.run(send(fullChat.id, 'Go').runId);
        await waitFor(() => h.run(rSafe.id).status === 'running', 'runs to enter running state');

        expect(await runs.approveSite(rFull, 'https://example.com', AbortSignal.timeout(500))).toBe(true);
        // Safe (Copilot) enables visual review by default, so site approval is granted immediately.
        expect(await runs.approveSite(rSafe, 'https://example.com', AbortSignal.timeout(500))).toBe(true);

        // Disabling visual review in global Safe profile requires site approval confirmation.
        h.ok('settings.setAutopilotProfiles', {
            profiles: {
                safe: {
                    ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')),
                    review: { code: true, visual: false },
                },
            },
        });
        const controller = new AbortController();
        const pending = runs.approveSite(rSafe, 'https://example.com', controller.signal);
        await waitFor(
            () => listItems(h.store.db, rSafe.id, 0).some(item => item.body.kind === 'approval'),
            'site approval'
        );
        controller.abort();
        expect(await pending).toBe(false);

        // Enabling visual review in global Safe and Off profiles allows approvals immediately across existing chats.
        h.ok('settings.setAutopilotProfiles', {
            profiles: {
                safe: {
                    ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')),
                    review: { code: true, visual: true },
                },
                off: {
                    ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('off')),
                    review: { code: false, visual: true },
                },
            },
        });
        expect(await runs.approveSite(rSafe, 'https://example.com', AbortSignal.timeout(500))).toBe(true);
        expect(await runs.approveSite(rOff, 'https://example.com', AbortSignal.timeout(500))).toBe(true);
        expect(await runs.approveSite(rChildOfOff, 'https://example.com', AbortSignal.timeout(500))).toBe(true);
        gate.release();
    });

    test('renders Off, Safe, and Full review/delivery rules in systemPrompt', () => {
        const project = {
            id: 'prj_1',
            name: 'Demo',
            folders: [{ id: 'fld_1', path: '/tmp/demo' }],
            taskPrefix: 'DEM',
            settings: {},
            createdAt: 0,
            position: 0,
        };

        const offPrompt = systemPrompt(
            'default',
            project,
            '/tmp/demo',
            undefined,
            undefined,
            undefined,
            defaultAutopilotPolicy('off')
        );
        expect(offPrompt).toContain('Autopilot is Off');
        expect(offPrompt).toContain('one-time action');
        expect(offPrompt).toContain('Unsolicited CI wakes are off');
        expect(offPrompt).toContain('Code review disabled');
        expect(offPrompt).toContain('Visual review disabled');
        expect(offPrompt).toContain('recommended to skip autonomous browser or live-app UI review');
        expect(offPrompt).toContain(
            'still allowed if genuinely needed or when the user asks you to inspect a UI, app, or URL'
        );
        expect(offPrompt).not.toContain('asks you to open a URL');

        const manualEnabled = systemPrompt('default', project, '/tmp/demo', undefined, undefined, undefined, {
            ...defaultAutopilotPolicy('off'),
            continueTasks: true,
            ciWake: 'failures',
        });
        expect(manualEnabled).toContain('open-task continuation enabled');
        expect(manualEnabled).toContain('messages you automatically when checks fail');

        const safePrFailures = systemPrompt('autopilot', project, '/tmp/demo', undefined, undefined, undefined, {
            ...defaultAutopilotPolicy('safe'),
            continueTasks: false,
            ciWake: 'failures',
        });
        expect(safePrFailures).toContain('Open-task continuation is off');
        expect(safePrFailures).toContain('messages you automatically when checks fail');

        const safePrOff = systemPrompt('autopilot', project, '/tmp/demo', undefined, undefined, undefined, {
            ...defaultAutopilotPolicy('safe'),
            ciWake: 'off',
        });
        expect(safePrOff).toContain('Unsolicited CI wakes are off');

        expect(
            autopilotPolicyKey('autopilot', { ...defaultAutopilotPolicy('safe'), continueTasks: true }, true)
        ).not.toBe(autopilotPolicyKey('autopilot', { ...defaultAutopilotPolicy('safe'), continueTasks: false }, true));
        expect(autopilotPolicyKey('autopilot', { ...defaultAutopilotPolicy('safe'), ciWake: 'all' }, true)).not.toBe(
            autopilotPolicyKey('autopilot', { ...defaultAutopilotPolicy('safe'), ciWake: 'failures' }, true)
        );

        const offWithCustomLocalDelivery = systemPrompt(
            'default',
            project,
            '/tmp/demo',
            undefined,
            undefined,
            undefined,
            {
                ...defaultAutopilotPolicy('off'),
                review: { code: true, visual: true },
                delivery: {
                    mode: 'merge-checkout',
                    triage: defaultAutopilotPolicy('off').delivery.triage,
                },
            }
        );
        expect(offWithCustomLocalDelivery).toContain('Autopilot is Off');
        expect(offWithCustomLocalDelivery).toContain('do not open pull requests on your own');
        expect(offWithCustomLocalDelivery).toContain('Code review enabled');
        expect(offWithCustomLocalDelivery).toContain('Visual review enabled');
        expect(offWithCustomLocalDelivery).toContain('Delivery policy — Merge into target branch');

        const offClampedFromPr = systemPrompt('default', project, '/tmp/demo', undefined, undefined, undefined, {
            ...defaultAutopilotPolicy('off'),
            delivery: {
                mode: 'pr',
                triage: {
                    enabled: true,
                    conflicts: true,
                    bots: true,
                    humans: true,
                    autoReply: true,
                    mergeWhenReady: true,
                },
            },
        });
        expect(offClampedFromPr).toContain('Delivery policy — Keep here');
        expect(offClampedFromPr).not.toContain('Delivery policy — Open PR');

        const safePrompt = systemPrompt(
            'autopilot',
            project,
            '/tmp/demo',
            undefined,
            undefined,
            undefined,
            defaultAutopilotPolicy('safe')
        );
        expect(safePrompt).toContain('Autopilot Safe mode');
        expect(safePrompt).toContain('one child task per planned stage');
        expect(safePrompt).toContain('Code review enabled');
        expect(safePrompt).toContain('Visual review enabled');
        expect(safePrompt).toContain('Open PR');
        expect(safePrompt).toContain('merge when ready: disabled');

        const safePrNoTriagePrompt = systemPrompt('autopilot', project, '/tmp/demo', undefined, undefined, undefined, {
            ...defaultAutopilotPolicy('safe'),
            delivery: {
                mode: 'pr',
                triage: defaultAutopilotPolicy('off').delivery.triage,
            },
        });
        expect(safePrNoTriagePrompt).toContain(
            'do not merge pull requests on your own unless the user explicitly asks'
        );

        const childVisualDisabledPrompt = systemPrompt(
            'autopilot',
            project,
            '/tmp/demo',
            { parent: { id: 'cht_parent', title: 'Parent' } },
            undefined,
            undefined,
            { ...defaultAutopilotPolicy('safe'), review: { code: true, visual: false } }
        );
        expect(childVisualDisabledPrompt).toContain(
            'Parent visual review is disabled: recommended to skip autonomous browser or live-app UI review unless needed for your brief or explicitly requested.'
        );

        const childVisualEnabledPrompt = systemPrompt(
            'autopilot',
            project,
            '/tmp/demo',
            { parent: { id: 'cht_parent', title: 'Parent' } },
            undefined,
            undefined,
            defaultAutopilotPolicy('safe')
        );
        expect(childVisualEnabledPrompt).toContain(
            'Parent visual review is enabled: browser/UI verification is permitted and recommended within your brief when layout or UI behavior meaningfully changes.'
        );

        const fullPrompt = systemPrompt(
            'autopilot',
            project,
            '/tmp/demo',
            undefined,
            undefined,
            undefined,
            defaultAutopilotPolicy('full')
        );
        expect(fullPrompt).toContain('Autopilot Full mode');
        expect(fullPrompt).toContain('one child task per planned stage');
        expect(fullPrompt).toContain('Visual review enabled');
        expect(fullPrompt).toContain('Open PR');
        expect(fullPrompt).toContain('merge when ready: disabled');

        const fullAutoMergePrompt = systemPrompt('autopilot', project, '/tmp/demo', undefined, undefined, undefined, {
            ...defaultAutopilotPolicy('full'),
            delivery: {
                mode: 'pr',
                triage: { ...defaultAutopilotPolicy('full').delivery.triage, mergeWhenReady: true },
            },
        });
        expect(fullAutoMergePrompt).toContain('merge when ready: enabled');
        expect(fullAutoMergePrompt).toContain('merge it yourself and follow what the merge starts');
        expect(fullPrompt).not.toContain('merge it yourself');

        const localOnlyPrompt = systemPrompt(
            'autopilot',
            project,
            '/tmp/demo',
            undefined,
            undefined,
            undefined,
            {
                ...defaultAutopilotPolicy('safe'),
                delivery: { ...defaultAutopilotPolicy('safe').delivery, mode: 'keep' },
            },
            false
        );
        expect(localOnlyPrompt).toContain('do not push');

        const legacyPolicy = {
            ...defaultAutopilotPolicy('safe'),
            delivery: {
                ...defaultAutopilotPolicy('safe').delivery,
                mode: 'push' as unknown as 'keep',
            },
        };
        expect(normalizeAutopilotPolicy(legacyPolicy)?.delivery.mode).toBe('keep');

        expect(offPrompt).not.toContain('Treat actionable suggestions');
        expect(
            systemPrompt(
                'autopilot',
                project,
                '/tmp/demo',
                undefined,
                undefined,
                undefined,
                defaultAutopilotPolicy('off')
            )
        ).not.toContain('Treat actionable suggestions');

        const safeWithGrill = systemPrompt('autopilot', project, '/tmp/demo', undefined, undefined, undefined, {
            ...defaultAutopilotPolicy('safe'),
            grill: true,
        });
        expect(safeWithGrill).toContain('Autopilot Safe mode with Grill');
        expect(safeWithGrill).toContain('ask_user');
        expect(safeWithGrill).toContain('instead of deciding internally');
        expect(safeWithGrill).toContain('once settled, proceed');
        expect(safeWithGrill).toContain('Treat actionable suggestions');
        expect(safeWithGrill).toContain('Start substantial work with research');
        expect(safeWithGrill).not.toContain('settle open decisions internally');

        const fullWithGrill = systemPrompt('autopilot', project, '/tmp/demo', undefined, undefined, undefined, {
            ...defaultAutopilotPolicy('full'),
            grill: true,
        });
        expect(fullWithGrill).toContain('Autopilot Full mode with Grill');
        expect(fullWithGrill).toContain('instead of deciding internally');
        expect(fullWithGrill).toContain('full tool and delivery authority');
        expect(fullWithGrill).toContain('Treat actionable suggestions');

        const safeNoGrillPrompt = systemPrompt('autopilot', project, '/tmp/demo', undefined, undefined, undefined, {
            ...defaultAutopilotPolicy('safe'),
            grill: false,
        });
        expect(safeNoGrillPrompt).toContain('Start substantial work with research');
        expect(safeNoGrillPrompt).toContain('settle open decisions internally');
        expect(safePrompt).toContain('Autopilot Safe mode with Grill');
        expect(fullPrompt).toContain('settle open decisions internally');
        expect(safeNoGrillPrompt).toContain('to challenge choices');
        expect(safePrompt).toContain('Treat actionable suggestions');
        expect(safeNoGrillPrompt).not.toContain('for a grill');

        const offWithoutGrill = systemPrompt('default', project, '/tmp/demo', undefined, undefined, undefined, {
            ...defaultAutopilotPolicy('off'),
            grill: false,
        });
        expect(offWithoutGrill).toContain('Autopilot is Off');
        expect(offWithoutGrill).toContain('Grill is disabled: settle open decisions internally within the request');
        expect(offWithoutGrill).not.toContain('Use clowdy MCP ask_user');

        const noCommitPrompt = systemPrompt('default', project, '/tmp/demo', undefined, undefined, undefined, {
            ...defaultAutopilotPolicy('off'),
            delivery: { ...defaultAutopilotPolicy('off').delivery, mode: 'none' },
        });
        expect(noCommitPrompt).toContain('Delivery policy — Do not commit:');
        expect(noCommitPrompt).toContain('do not commit');
        expect(noCommitPrompt).toContain(
            'Testing policy — Run tests enabled: allowed and recommended — verify meaningful changes with focused tests and direct checks before finishing (skip heavy suites for trivial edits unless needed or requested).'
        );

        const skipTestsPrompt = systemPrompt('autopilot', project, '/tmp/demo', undefined, undefined, undefined, {
            ...defaultAutopilotPolicy('safe'),
            tests: false,
            review: { code: false, visual: false },
        });
        expect(skipTestsPrompt).toContain('Testing policy — Run tests disabled:');
        expect(skipTestsPrompt).toContain('targeted tests are still allowed');
        expect(skipTestsPrompt).toContain(
            'Review policy — Code review disabled: recommended to skip separate review rounds'
        );
        expect(skipTestsPrompt).not.toContain('rely on tests and direct checks');

        expect(fullPrompt).toContain(
            'Review policy — Code review enabled: allowed and recommended — run an independent review (`review` role) for meaningful or risky changes and fix valid findings (skip for trivial edits unless needed or requested).'
        );
        expect(fullPrompt).toContain(
            'Review policy — Visual review enabled: allowed and recommended — when UI layout, styling, or interactive behavior meaningfully changes'
        );
        expect(fullPrompt).toContain(
            'skip booting the app or browser for trivial copy or one-value edits unless needed or requested.'
        );

        expect(safePrompt).toContain('push to or bypass protection on protected remote branches');
        expect(safePrompt).not.toContain('merge into protected release branches');

        const manualMergePrompt = systemPrompt('default', project, '/tmp/demo', undefined, undefined, undefined, {
            ...defaultAutopilotPolicy('off'),
            delivery: { ...defaultAutopilotPolicy('off').delivery, mode: 'merge-checkout' },
        });
        expect(manualMergePrompt).toContain('Delivery policy — Merge into target branch:');
        expect(manualMergePrompt).toContain('keep the commit on your branch');
        expect(manualMergePrompt).not.toContain('chat_pr_link');

        const safeMergePrompt = systemPrompt('autopilot', project, '/tmp/demo', undefined, undefined, undefined, {
            ...defaultAutopilotPolicy('safe'),
            delivery: { ...defaultAutopilotPolicy('safe').delivery, mode: 'merge-checkout' },
        });
        expect(safeMergePrompt).toContain('open a pull request targeting it (do not merge the PR yourself)');
        expect(safeMergePrompt).toContain('link it with `chat_pr_link`');

        const prPrompt = systemPrompt('autopilot', project, '/tmp/demo', undefined, undefined, undefined, {
            ...defaultAutopilotPolicy('safe'),
            delivery: { ...defaultAutopilotPolicy('safe').delivery, mode: 'pr' },
        });
        expect(prPrompt).toContain('link it with `chat_pr_link`');

        const fullMergePrompt = systemPrompt('autopilot', project, '/tmp/demo', undefined, undefined, undefined, {
            ...defaultAutopilotPolicy('full'),
            delivery: { ...defaultAutopilotPolicy('full').delivery, mode: 'merge-checkout' },
        });
        expect(fullMergePrompt).toContain('link it with `chat_pr_link`');

        // Defense-in-depth: default chat mode clamps delivery ceiling even if policy carries a higher level.
        const defaultModeHighPolicyPrompt = systemPrompt(
            'default',
            project,
            '/tmp/demo',
            undefined,
            undefined,
            undefined,
            {
                ...defaultAutopilotPolicy('full'),
                delivery: { ...defaultAutopilotPolicy('full').delivery, mode: 'merge-checkout' },
            }
        );
        expect(defaultModeHighPolicyPrompt).toContain('keep the commit on your branch');
        expect(defaultModeHighPolicyPrompt).not.toContain('open a pull request targeting it');
    });

    test('Safe runs without askApproval while Full and Off pass expected permission options', async () => {
        const seen: Array<{
            level: string;
            permissionOverride?: string;
            permissionPreset?: string;
            hasApprove: boolean;
        }> = [];
        const { h, chat, send } = await setup(
            stopsWith([], async function* (turn) {
                seen.push({
                    level: turn.options.permissionOverride ?? 'off',
                    permissionOverride: turn.options.permissionOverride,
                    permissionPreset: turn.options.permissionPreset,
                    hasApprove: typeof turn.options.approve === 'function',
                });
                yield* [];
            })
        );

        const safeChat = chat({ autopilotPolicy: defaultAutopilotPolicy('safe') });
        const customizedSafeChat = chat({
            autopilotPolicy: {
                ...defaultAutopilotPolicy('safe'),
                delivery: {
                    mode: 'pr',
                    triage: { ...defaultAutopilotPolicy('safe').delivery.triage, enabled: true, mergeWhenReady: true },
                },
            },
        });
        const customizedFullChat = chat({
            autopilotPolicy: {
                ...defaultAutopilotPolicy('full'),
                delivery: {
                    mode: 'keep',
                    triage: defaultAutopilotPolicy('safe').delivery.triage,
                },
            },
        });
        const fullChat = chat({ autopilotPolicy: defaultAutopilotPolicy('full') });
        const offChat = chat({ autopilotPolicy: defaultAutopilotPolicy('off') });

        const rSafe = send(safeChat.id, 'Go').runId;
        const rCustomizedSafe = send(customizedSafeChat.id, 'Go').runId;
        const rCustomizedFull = send(customizedFullChat.id, 'Go').runId;
        const rFull = send(fullChat.id, 'Go').runId;
        const rOff = send(offChat.id, 'Go').runId;

        await waitFor(
            () =>
                h.run(rSafe).status === 'succeeded' &&
                h.run(rCustomizedSafe).status === 'succeeded' &&
                h.run(rCustomizedFull).status === 'succeeded' &&
                h.run(rFull).status === 'succeeded' &&
                h.run(rOff).status === 'succeeded',
            'all policy turns to finish'
        );

        expect(seen).toEqual([
            { level: 'safe', permissionOverride: 'safe', permissionPreset: 'full', hasApprove: false },
            { level: 'safe', permissionOverride: 'safe', permissionPreset: 'full', hasApprove: false },
            { level: 'full', permissionOverride: 'full', permissionPreset: 'full', hasApprove: true },
            { level: 'full', permissionOverride: 'full', permissionPreset: 'full', hasApprove: true },
            { level: 'off', permissionOverride: undefined, permissionPreset: 'auto', hasApprove: true },
        ]);
    });

    test("takes the person's profiles and roles, and keeps its own permissions and restrictions", async () => {
        const { h } = await setup(stopsWith([]));
        const safe = preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe'));
        const review = { id: 'review', label: 'Review', description: 'Reads' };
        h.ok('settings.setAutopilotProfiles', { profiles: { safe: { ...safe, grill: true, permissions: 'ask' } } });
        h.ok('settings.setDelegation', { settings: { profiles: [{ ...review, deny: { claude: ['shell'] } }] } });

        h.ok('settings.takePreferences', {
            autopilotProfiles: { safe: { ...safe, grill: false, permissions: 'full' } },
            delegation: { reduceUsageAt: 70, profiles: [review] },
        });
        const snapshot = rootSnapshot(h.daemon.services.store);
        expect(snapshot.autopilotProfiles?.safe).toMatchObject({ grill: false, permissions: 'ask' });
        expect(snapshot.delegation).toEqual({
            reduceUsageAt: 70,
            profiles: [{ ...review, deny: { claude: ['shell'] } }],
        });
        // One of the two leaves the other as it is.
        h.ok('settings.takePreferences', { delegation: {} });
        expect(rootSnapshot(h.daemon.services.store).autopilotProfiles?.safe).toMatchObject({
            grill: false,
            permissions: 'ask',
        });
    });

    test('persists settings.setAutopilotProfiles in daemon snapshot and applies them to new chat runs', async () => {
        const seen: Array<{ permissionPreset?: string; hasApprove: boolean }> = [];
        const { h, project } = await setup(
            stopsWith([], async function* (turn) {
                seen.push({
                    permissionPreset: turn.options.permissionPreset,
                    hasApprove: typeof turn.options.approve === 'function',
                });
                yield* [];
            })
        );

        const saved = h.ok('settings.setAutopilotProfiles', {
            profiles: {
                off: {
                    ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('off')),
                    permissions: 'full',
                    review: { code: true, visual: false },
                },
                safe: {
                    ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')),
                    permissions: 'full',
                    grill: true,
                    grillTimeoutMinutes: 12,
                    delivery: {
                        mode: 'pr',
                        triage: {
                            enabled: true,
                            conflicts: true,
                            bots: true,
                            humans: false,
                            autoReply: true,
                            mergeWhenReady: true,
                        },
                    },
                },
            },
        }) as { profiles: Record<string, unknown> };

        expect(saved.profiles.safe).toMatchObject({
            permissions: 'full',
            grill: true,
            grillTimeoutMinutes: 12,
            delivery: { mode: 'pr', triage: { autoReply: true, mergeWhenReady: false } },
        });
        expect(rootSnapshot(h.daemon.services.store).autopilotProfiles).toMatchObject({
            off: { permissions: 'full', review: { code: true, visual: false } },
            safe: { permissions: 'full', grill: true, grillTimeoutMinutes: 12, delivery: { mode: 'pr' } },
        });

        const { task: t } = h.fixtureTask({ projectId: project.id, title: 'Inherit safe profile' }) as {
            task: { id: string };
        };
        const started = h.startFixture({ taskId: t.id }) as { chatId: string; runId: string };
        await waitFor(() => h.run(started.runId).status === 'succeeded', 'chat run to succeed');

        const createdChat = getChat(h.daemon.services.store.db, started.chatId);
        expect(createdChat?.autopilotPolicy).toMatchObject({
            level: 'safe',
            permissions: 'full',
            grill: true,
            delivery: { mode: 'pr' },
        });
        expect(seen.length).toBeGreaterThanOrEqual(1);
        expect(seen.every(entry => entry.permissionPreset === 'full' && !entry.hasApprove)).toBe(true);

        // Threads spawned under a Manual + Full access root chat inherit Full access permissions under Safe level.
        const manualFullChat = createChat(h.daemon.services.store, {
            projectId: project.id,
            mode: 'default',
            autopilotPolicy: {
                ...defaultAutopilotPolicy('off'),
                permissions: 'full',
            },
        });
        const childThread = createChat(h.daemon.services.store, {
            projectId: project.id,
            parentChatId: manualFullChat.id,
            mode: 'autopilot',
        });
        const childRun = h.daemon.services.runs.createRun({
            project: getProject(h.daemon.services.store.db, project.id)!,
            role: 'orchestrator',
            chatId: childThread.id,
            summary: 'Thread ceiling check',
            nextPrompt: 'Check ceiling',
        });
        expect(h.daemon.services.runs.policyOf(childRun)).toMatchObject({
            level: 'safe',
            permissions: 'full',
            grill: false,
        });
    });

    test('setChatAutopilot and settings.setAutopilotProfiles enforce Safe ceiling on mergeWhenReady and autoReply', async () => {
        const { h, chat } = await setup(stopsWith([]));
        const safePrChat = chat({ autopilotPolicy: defaultAutopilotPolicy('safe') });

        h.ok('settings.setAutopilotProfiles', {
            profiles: {
                safe: {
                    ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')),
                    delivery: {
                        mode: 'pr',
                        triage: {
                            enabled: true,
                            conflicts: true,
                            bots: true,
                            humans: true,
                            autoReply: true,
                            mergeWhenReady: true,
                        },
                    },
                },
            },
        });
        const updated = setChatAutopilot(h.daemon.services.store, safePrChat.id, {
            ...defaultAutopilotPolicy('safe'),
            delivery: {
                mode: 'pr',
                triage: {
                    enabled: true,
                    conflicts: true,
                    bots: true,
                    humans: true,
                    autoReply: true,
                    mergeWhenReady: true,
                },
            },
        });
        expect(updated.autopilotPolicy?.level).toBe('safe');
        expect(updated.autopilotPolicy?.lastActiveLevel).toBe('safe');
        expect(updated.autopilotPolicy?.delivery.triage.humans).toBe(true);
        expect(updated.autopilotPolicy?.delivery.triage.autoReply).toBe(false);
        expect(updated.autopilotPolicy?.delivery.triage.mergeWhenReady).toBe(false);
    });

    test('layers per-space project.settings.autopilotProfiles over global profiles and falls back for unedited tabs', async () => {
        const seen: Array<{ permissionPreset?: string; hasApprove: boolean }> = [];
        const { h, project } = await setup(
            stopsWith([], async function* (turn) {
                seen.push({
                    permissionPreset: turn.options.permissionPreset,
                    hasApprove: typeof turn.options.approve === 'function',
                });
                yield* [];
            })
        );
        const otherProject = h.openRepo('other');

        h.ok('settings.setAutopilotProfiles', {
            profiles: {
                off: { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('off')), permissions: 'full' },
                safe: { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')), grill: false },
            },
        });

        const updatedProject = h.ok('project.update', {
            projectId: project.id,
            settings: {
                autopilotProfiles: {
                    safe: {
                        ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')),
                        permissions: 'accept-edits',
                        delivery: {
                            mode: 'pr',
                            triage: {
                                ...defaultAutopilotPolicy('safe').delivery.triage,
                                autoReply: true,
                                mergeWhenReady: true,
                            },
                        },
                    },
                },
            },
        }) as { project: { settings: { autopilotProfiles?: Record<string, unknown> } } };

        // Safe allows autoReply on bots-only triage while clamping mergeWhenReady and autoReply-with-humans.
        expect(updatedProject.project.settings.autopilotProfiles).toMatchObject({
            safe: {
                permissions: 'accept-edits',
                delivery: { mode: 'pr', triage: { autoReply: true, mergeWhenReady: false } },
            },
        });
        expect(updatedProject.project.settings.autopilotProfiles?.off).toBeUndefined();

        const spaceSafe = createChat(h.daemon.services.store, {
            projectId: project.id,
            mode: 'autopilot',
            autopilotPolicy: defaultAutopilotPolicy('safe'),
        });
        const spaceOff = createChat(h.daemon.services.store, {
            projectId: project.id,
            mode: 'default',
            autopilotPolicy: defaultAutopilotPolicy('off'),
        });
        const otherSafe = createChat(h.daemon.services.store, {
            projectId: otherProject.id,
            mode: 'autopilot',
            autopilotPolicy: defaultAutopilotPolicy('safe'),
        });

        expect(spaceSafe.autopilotPolicy?.permissions).toBe('accept-edits');
        expect(spaceOff.autopilotPolicy?.permissions).toBe('full');
        expect(otherSafe.autopilotPolicy?.permissions).toBe('full');
        expect(otherSafe.autopilotPolicy?.grill).toBe(false);

        const rSpaceSafe = (h.ok('chat.send', { chatId: spaceSafe.id, text: 'Go' }) as { runId: string }).runId;
        await waitFor(() => h.run(rSpaceSafe).status === 'succeeded', 'space run to succeed');
        const rOtherSafe = (h.ok('chat.send', { chatId: otherSafe.id, text: 'Go' }) as { runId: string }).runId;
        await waitFor(() => h.run(rOtherSafe).status === 'succeeded', 'fallback run to succeed');

        expect(seen).toEqual([
            { permissionPreset: 'accept-edits', hasApprove: false },
            { permissionPreset: 'full', hasApprove: false },
        ]);

        // Clearing space overrides falls back to global profiles again.
        const cleared = h.ok('project.update', {
            projectId: project.id,
            settings: { autopilotProfiles: null },
        }) as { project: { settings: { autopilotProfiles?: unknown } } };
        expect(cleared.project.settings.autopilotProfiles).toBeUndefined();
        const resetRun = h.daemon.services.runs.createRun({
            project: getProject(h.daemon.services.store.db, project.id)!,
            role: 'orchestrator',
            chatId: spaceSafe.id,
            summary: 'Fallback after clear',
            nextPrompt: 'Check fallback',
        });
        expect(h.daemon.services.runs.policyOf(resetRun)).toMatchObject({
            level: 'safe',
            permissions: 'full',
            grill: false,
        });
    });
});
