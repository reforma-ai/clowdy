import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { commandSchema } from '@clowdy/protocol';

import { getChat } from '../src/db/chats';
import { openDatabase } from '../src/db/connection';
import { MIGRATIONS } from '../src/db/migrations';
import { getRun, getRunWork } from '../src/db/runs';
import { CONTINUE_MESSAGE } from '../src/runs/prompts';
import {
    cleanTempDirs,
    latch,
    restartHarness,
    ScriptEngine,
    startHarness,
    tempDir,
    untilAborted,
    waitFor,
    withAttribution,
} from './helpers';

import type { BackgroundItem, Chat } from '@clowdy/protocol';
import type { Config } from '../src/config';
import type { EngineEvent } from '../src/engine/types';
import type { Harness, Script } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

type Reading = [used: number, size: number];

const context = (used: number, size: number): EngineEvent => ({ type: 'context', used, size });

/** The session of a turn: a resumed one keeps its id, as the real agents do. */
const session = ({ number, options }: Parameters<Script>[0]): EngineEvent => ({
    type: 'session',
    sessionId: options.resumeSessionId ?? `s${number}`,
});

/** Turns that report the readings of their number (the first turn the first list, and so on; the last list repeats), then end. */
const perTurn = (...lists: Reading[][]): Script =>
    async function* (turn) {
        yield session(turn);

        for (const [used, size] of lists[Math.min(turn.number, lists.length) - 1] ?? []) {
            yield context(used, size);
        }

        yield { type: 'done', result: 'ok' };
    };

/** A turn that reports the readings it is given, then ends. */
const reporting = (...readings: Reading[]): Script => perTurn(readings);

/** A turn that ends at once. */
const finishing = reporting();

/** Claude's script stands in for its program, which is not on this machine; `other` is an agent with no compact command. */
async function setup(script: Script, other: Script = finishing, config: Partial<Config> = {}) {
    const claude = new ScriptEngine(script);
    const otherEngine = new ScriptEngine(other);
    const h = await startHarness(config, {
        engines: new Map([
            ['fake', new ScriptEngine(finishing)],
            ['claude', claude],
            ['other', otherEngine],
        ]),
    });

    harnesses.push(h);

    return { h, claude, other: otherEngine, project: h.openRepo() };
}

const start = async (h: Harness, projectId: string, engine = 'claude') => {
    const { chat } = h.ok('chat.create', { projectId, engine });
    const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'hello' });

    return { chat, runId };
};

const failure = (result: ReturnType<Harness['send']>) => {
    if (result.ok) {
        throw new Error('expected a failure');
    }

    return result.error;
};

/** Waits for the turn that is number `count` of the engine to end (a message or a compact makes the run `queued` at once, so `succeeded` is the end of the last one). */
const turnEnded = (h: Harness, engine: ScriptEngine, runId: string, count: number) =>
    waitFor(() => engine.turns.length === count && h.run(runId).status === 'succeeded', `turn ${count} to end`);

/** What the run's fill was over its life, as the event feed announced it (a status change repeats the fill it holds). */
const shown = (h: Harness, runId: string) =>
    h
        .events()
        .flatMap(event =>
            event.data.type === 'run.upserted' && event.data.run.id === runId && event.data.run.context
                ? [event.data.run.context.used]
                : []
        )
        .filter((used, index, all) => used !== all[index - 1]);

const chatOf = (h: Harness, chatId: string) => getChat(h.store.db, chatId) as Chat;

const storedStream = (h: Harness, runId: string) =>
    h.store.db
        .query('SELECT body FROM stream_items WHERE run_id = ? ORDER BY seq')
        .all(runId)
        .map(row => JSON.parse((row as { body: string }).body));

describe('automatic context refresh on send', () => {
    const hour = 3_600_000;
    const usage: Reading = [250_000, 1_000_000];

    test('a large cold chat starts one fresh session and the next prompt resumes that session', async () => {
        const { h, claude, project } = await setup(reporting(usage));
        const { chat, runId } = await start(h, project.id);
        await turnEnded(h, claude, runId, 1);
        const realNow = Date.now.bind(Date);
        const clock = spyOn(Date, 'now').mockImplementation(() => realNow() + hour + 60_000);

        try {
            const send = (text: string) => h.ok('chat.send', { chatId: chat.id, text, idleContextThreshold: 200_000 });
            expect(send('continue after inactivity')).toEqual({ chatId: chat.id, runId });
            await turnEnded(h, claude, runId, 2);
            expect(send('and keep going')).toEqual({ chatId: chat.id, runId });
            await turnEnded(h, claude, runId, 3);

            expect(claude.turns.map(turn => turn.resumeSessionId)).toEqual([undefined, undefined, 's2']);
            expect(claude.turns[1]?.prompt).toContain('clowdy chat read');
            expect(storedStream(h, runId).filter(item => item.kind === 'session-handoff')).toMatchObject([
                { reason: 'idle', engine: 'claude' },
            ]);
        } finally {
            clock.mockRestore();
        }
    });

    test.each([
        ['a warm cache', 0, 200_000],
        ['Claude’s cache after 31 minutes', 31 * 60_000, 200_000],
        ['the option off', hour + 60_000, undefined],
        ['the context equal to the threshold', hour + 60_000, usage[0]],
    ])('resumes the existing native session with %s', async (_scenario, idle, threshold) => {
        const { h, claude, project } = await setup(reporting(usage));
        const { chat, runId } = await start(h, project.id);
        await turnEnded(h, claude, runId, 1);
        const realNow = Date.now.bind(Date);
        const clock = spyOn(Date, 'now').mockImplementation(() => realNow() + idle);

        try {
            h.ok('chat.send', { chatId: chat.id, text: 'continue', idleContextThreshold: threshold });
            await turnEnded(h, claude, runId, 2);
            expect(claude.turns[1]?.resumeSessionId).toBe('s1');
            expect(storedStream(h, runId).map(item => item.kind)).toEqual(['user', 'user']);
        } finally {
            clock.mockRestore();
        }
    });

    test.each([
        ['before', 29, 's1', ['user', 'user']],
        ['after', 31, undefined, ['user', 'session-handoff', 'user']],
    ] as const)('handles an Antigravity send %s the default idle limit', async (_when, minutes, sessionId, kinds) => {
        const antigravity = new ScriptEngine(reporting(usage));
        const h = await startHarness({ engine: 'antigravity' }, { engines: new Map([['antigravity', antigravity]]) });
        harnesses.push(h);
        const { chat, runId } = await start(h, h.openRepo().id, 'antigravity');
        await turnEnded(h, antigravity, runId, 1);
        const realNow = Date.now.bind(Date);
        const clock = spyOn(Date, 'now').mockImplementation(() => realNow() + minutes * 60_000);

        try {
            h.ok('chat.send', { chatId: chat.id, text: 'continue', idleContextThreshold: 200_000 });
            await turnEnded(h, antigravity, runId, 2);
            expect([antigravity.turns[1]?.resumeSessionId, storedStream(h, runId).map(item => item.kind)]).toEqual([
                sessionId,
                [...kinds],
            ]);
        } finally {
            clock.mockRestore();
        }
    });
});

describe('Claude idle sessions', () => {
    test('retains one idle session at a process limit of one and evicts it for new work', async () => {
        const { h, claude, project } = await setup(
            async function* (turn) {
                yield session(turn);
                yield { type: 'done', result: 'answer' };
                await turn.hold(latch());
            },
            finishing,
            { maxProcesses: 1 }
        );
        const original = claude.start.bind(claude);
        claude.start = options => Object.assign(original(options), { retainIdle: () => true });
        const first = await start(h, project.id);
        await turnEnded(h, claude, first.runId, 1);
        expect(claude.closed).toBe(0);
        const second = await start(h, project.id);
        await turnEnded(h, claude, second.runId, 2);
        expect(claude.closedAt[0]).toBeLessThanOrEqual(claude.startedAt[1]);
    });

    test('cancelling a capacity waiter releases its claim on an already closing session', async () => {
        const releaseClose = latch();
        const { h, claude, project } = await setup(
            async function* (turn) {
                yield session(turn);
                yield { type: 'done', result: 'answer' };
                await turn.hold(latch());
            },
            finishing,
            { maxProcesses: 2 }
        );
        const original = claude.start.bind(claude);
        let closing = false;
        claude.start = options => {
            const number = claude.turns.length + 1;
            const current = original(options);
            const close = current.close.bind(current);
            return Object.assign(current, {
                retainIdle: () => true,
                close: async () => {
                    if (number === 1) {
                        closing = true;
                        await releaseClose.wait();
                    }
                    await close();
                },
            });
        };
        try {
            const first = await start(h, project.id);
            await turnEnded(h, claude, first.runId, 1);
            const second = await start(h, project.id);
            await turnEnded(h, claude, second.runId, 2);
            h.ok('chat.setArchived', { chatId: first.chat.id, archived: true });
            await waitFor(() => closing, 'first lease closing');
            const waiting = await start(h, project.id);
            await waitFor(() => h.run(waiting.runId).status === 'running', 'capacity waiter');
            await Bun.sleep(50);
            h.ok('run.cancel', { runId: waiting.runId });
            const next = await start(h, project.id);
            await Bun.sleep(100);
            expect(claude.turns).toHaveLength(2);
            expect(claude.closedAt[1]).toBeUndefined();
            releaseClose.release();
            await turnEnded(h, claude, next.runId, 3);
            expect(claude.closedAt[0]).toBeLessThanOrEqual(claude.startedAt[2]);
        } finally {
            releaseClose.release();
        }
    });

    test('an unconfirmed eviction still counts while another idle session closes for capacity', async () => {
        const releaseClose = latch();
        const { h, claude, project } = await setup(
            async function* (turn) {
                yield session(turn);
                yield { type: 'done', result: 'answer' };
                await turn.hold(latch());
            },
            finishing,
            { maxProcesses: 2 }
        );
        const original = claude.start.bind(claude);
        let secondClosing = false;
        claude.start = options => {
            const number = claude.turns.length + 1;
            const current = original(options);
            const close = current.close.bind(current);
            return Object.assign(current, {
                retainIdle: () => true,
                close: async () => {
                    if (number === 1) throw new Error('close failed');
                    if (number === 2) {
                        secondClosing = true;
                        await releaseClose.wait();
                    }
                    await close();
                },
            });
        };
        try {
            const first = await start(h, project.id);
            await turnEnded(h, claude, first.runId, 1);
            const second = await start(h, project.id);
            await turnEnded(h, claude, second.runId, 2);
            const third = await start(h, project.id);
            await waitFor(() => secondClosing, 'second lease closing');
            expect(claude.turns).toHaveLength(2);
            releaseClose.release();
            await turnEnded(h, claude, third.runId, 3);
            expect(claude.closedAt[1]).toBeLessThanOrEqual(claude.startedAt[2]);
            expect(claude.closedAt[0]).toBeUndefined();
        } finally {
            releaseClose.release();
        }
    });

    test('more than two idle sessions can all compact while capacity permits', async () => {
        const compact = latch();
        const { h, claude, project } = await setup(async function* (turn) {
            yield session(turn);
            yield context(250_000, 1_000_000);
            yield { type: 'done', result: 'answer' };
            if (await turn.hold(compact)) {
                yield { type: 'tool', toolCallId: `idle-${turn.number}`, name: 'compact', input: {}, state: 'done' };
                yield context(90_000, 1_000_000);
            }
            await turn.hold(latch());
        });
        const original = claude.start.bind(claude);
        claude.start = options => Object.assign(original(options), { retainIdle: () => true });
        const first = await start(h, project.id);
        await turnEnded(h, claude, first.runId, 1);
        const second = await start(h, project.id);
        await turnEnded(h, claude, second.runId, 2);
        const third = await start(h, project.id);
        await turnEnded(h, claude, third.runId, 3);
        expect(claude.closed).toBe(0);
        compact.release();
        for (const runId of [first.runId, second.runId, third.runId]) {
            await waitFor(() => h.run(runId).context?.used === 90_000, 'idle compaction');
            expect(storedStream(h, runId).some(item => item.kind === 'tool' && item.name === 'compact')).toBe(true);
        }
    });

    test('one new run waits for one slow eviction without closing other idle sessions', async () => {
        const releaseClose = latch();
        const { h, claude, project } = await setup(
            async function* (turn) {
                yield session(turn);
                yield { type: 'done', result: 'answer' };
                await turn.hold(latch());
            },
            finishing,
            { maxProcesses: 3 }
        );
        const original = claude.start.bind(claude);
        let closing = false;
        claude.start = options => {
            const number = claude.turns.length + 1;
            const current = original(options);
            const close = current.close.bind(current);
            return Object.assign(current, {
                retainIdle: () => true,
                close: async () => {
                    if (number === 1) {
                        closing = true;
                        await releaseClose.wait();
                    }
                    await close();
                },
            });
        };
        try {
            for (let n = 1; n <= 3; n++) {
                const chat = await start(h, project.id);
                await turnEnded(h, claude, chat.runId, n);
            }
            const fourth = await start(h, project.id);
            await waitFor(() => closing, 'first lease closing');
            await Bun.sleep(150);
            expect(claude.turns).toHaveLength(3);
            expect(claude.closedAt[1]).toBeUndefined();
            expect(claude.closedAt[2]).toBeUndefined();
            releaseClose.release();
            await waitFor(() => claude.turns.length === 4, 'fourth session');
            expect(claude.closedAt[0]).toBeLessThanOrEqual(claude.startedAt[3]);
            await waitFor(() => h.run(fourth.runId).status === 'succeeded', 'fourth turn');
        } finally {
            releaseClose.release();
        }
    });

    test('concurrent starts each wait for a different idle session at capacity', async () => {
        const releaseClose = latch();
        const { h, claude, project } = await setup(
            async function* (turn) {
                yield session(turn);
                yield { type: 'done', result: 'answer' };
                await turn.hold(latch());
            },
            finishing,
            { maxProcesses: 3 }
        );
        const original = claude.start.bind(claude);
        let closing = false;
        claude.start = options => {
            const number = claude.turns.length + 1;
            const current = original(options);
            const close = current.close.bind(current);
            return Object.assign(current, {
                retainIdle: () => true,
                close: async () => {
                    if (number === 1) {
                        closing = true;
                        await releaseClose.wait();
                    }
                    await close();
                },
            });
        };
        try {
            for (let n = 1; n <= 3; n++) {
                const chat = await start(h, project.id);
                await turnEnded(h, claude, chat.runId, n);
            }
            await start(h, project.id);
            await start(h, project.id);
            await waitFor(() => closing && claude.turns.length === 4, 'one available slot');
            await Bun.sleep(150);
            expect(claude.turns).toHaveLength(4);
            expect(claude.closedAt[1]).toBeLessThanOrEqual(claude.startedAt[3]);
            expect(claude.closedAt[2]).toBeUndefined();
            releaseClose.release();
            await waitFor(() => claude.turns.length === 5, 'second available slot');
            expect(claude.closedAt[0]).toBeLessThanOrEqual(claude.startedAt[4]);
        } finally {
            releaseClose.release();
        }
    });

    test('a stalled eviction does not prevent another idle session from freeing capacity', async () => {
        const releaseClose = latch();
        const { h, claude, project } = await setup(
            async function* (turn) {
                yield session(turn);
                yield { type: 'done', result: 'answer' };
                await turn.hold(latch());
            },
            finishing,
            { maxProcesses: 2 }
        );
        const original = claude.start.bind(claude);
        claude.start = options => {
            const number = claude.turns.length + 1;
            const current = original(options);
            const close = current.close.bind(current);
            return Object.assign(current, {
                retainIdle: () => true,
                close: async () => {
                    if (number === 1) await releaseClose.wait();
                    await close();
                },
            });
        };
        try {
            const first = await start(h, project.id);
            await turnEnded(h, claude, first.runId, 1);
            const second = await start(h, project.id);
            await turnEnded(h, claude, second.runId, 2);
            const third = await start(h, project.id);
            await turnEnded(h, claude, third.runId, 3);
            expect(claude.closedAt[0]).toBeUndefined();
            expect(claude.closedAt[1]).toBeLessThanOrEqual(claude.startedAt[2]);
        } finally {
            releaseClose.release();
        }
    });

    test('simultaneous messages wait for their own idle sessions to close', async () => {
        const releaseClose = latch();
        const { h, claude, project } = await setup(async function* (turn) {
            yield session(turn);
            yield { type: 'done', result: 'answer' };
            await turn.hold(latch());
        });
        const original = claude.start.bind(claude);
        let closing = false;
        claude.start = options => {
            const number = claude.turns.length + 1;
            const current = original(options);
            const close = current.close.bind(current);
            return Object.assign(current, {
                retainIdle: () => true,
                close: async () => {
                    if (number === 1) {
                        closing = true;
                        await releaseClose.wait();
                    }
                    await close();
                },
            });
        };
        try {
            const first = await start(h, project.id);
            await turnEnded(h, claude, first.runId, 1);
            const second = await start(h, project.id);
            await turnEnded(h, claude, second.runId, 2);
            h.ok('chat.send', { chatId: first.chat.id, text: 'first next' });
            h.ok('chat.send', { chatId: second.chat.id, text: 'second next' });
            await waitFor(() => closing, 'first lease closing');
            await waitFor(() => claude.turns.some(turn => turn.prompt.startsWith('second next')), 'second message');
            expect(claude.turns.some(turn => turn.prompt.startsWith('first next'))).toBe(false);
            releaseClose.release();
            await waitFor(() => claude.turns.some(turn => turn.prompt.startsWith('first next')), 'first message');
            expect(claude.turns.filter(turn => turn.prompt.startsWith('first next'))).toHaveLength(1);
            expect(claude.turns.filter(turn => turn.prompt.startsWith('second next'))).toHaveLength(1);
            const index = claude.turns.findIndex(turn => turn.prompt.startsWith('first next'));
            expect(claude.closedAt[0]).toBeLessThanOrEqual(claude.startedAt[index]);
        } finally {
            releaseClose.release();
        }
    });

    test('evicts an idle session before starting work when process capacity is full', async () => {
        const secondTurn = latch();
        const { h, claude, project } = await setup(
            async function* (turn) {
                yield session(turn);
                if (turn.number === 2 && !(await turn.hold(secondTurn))) return;
                yield { type: 'done', result: 'answer' };
                await turn.hold(latch());
            },
            finishing,
            { maxProcesses: 2 }
        );
        const original = claude.start.bind(claude);
        claude.start = options => Object.assign(original(options), { retainIdle: () => true });
        const first = await start(h, project.id);
        await turnEnded(h, claude, first.runId, 1);
        const second = await start(h, project.id);
        await waitFor(() => claude.turns.length === 2, 'second session to start');
        const third = await start(h, project.id);
        await waitFor(() => claude.turns.length === 3, 'third session to start');
        expect(claude.closedAt[0]).toBeLessThanOrEqual(claude.startedAt[2]);
        expect(h.run(second.runId).status).toBe('running');
        await turnEnded(h, claude, third.runId, 3);
        secondTurn.release();
        await waitFor(() => h.run(second.runId).status === 'succeeded', 'second turn to end');
    });

    test('daemon shutdown closes an idle session before returning', async () => {
        const { h, claude, project } = await setup(async function* (turn) {
            yield session(turn);
            yield { type: 'done', result: 'answer' };
            await turn.hold(latch());
        });
        const original = claude.start.bind(claude);
        claude.start = options => Object.assign(original(options), { retainIdle: () => true });
        const { runId } = await start(h, project.id);
        await turnEnded(h, claude, runId, 1);
        expect(claude.closed).toBe(0);
        await h.stop();
        expect(claude.closedAt[0]).toBeDefined();
    });

    test('records idle compaction and keeps the session when its context is now below the refresh threshold', async () => {
        const compact = latch();
        const { h, claude, project } = await setup(async function* (turn) {
            yield session(turn);
            if (turn.number === 1) yield context(250_000, 1_000_000);
            yield { type: 'done', result: 'answer' };
            if (turn.number === 1 && (await turn.hold(compact))) {
                yield { type: 'tool', toolCallId: 'idle-compact', name: 'compact', input: {}, state: 'running' };
                yield { type: 'tool', toolCallId: 'idle-compact', name: 'compact', input: {}, state: 'done' };
                yield context(100_000, 1_000_000);
                await turn.hold(latch());
            }
        });
        const original = claude.start.bind(claude);
        claude.start = options => Object.assign(original(options), { retainIdle: () => true });
        const { chat, runId } = await start(h, project.id);
        await turnEnded(h, claude, runId, 1);
        expect(claude.closed).toBe(0);
        compact.release();
        await waitFor(() => h.run(runId).context?.used === 100_000, 'idle compaction');
        expect(storedStream(h, runId).some(item => item.kind === 'tool' && item.name === 'compact')).toBe(true);
        const realNow = Date.now.bind(Date);
        const clock = spyOn(Date, 'now').mockImplementation(() => realNow() + 61 * 60_000);
        try {
            h.ok('chat.send', { chatId: chat.id, text: 'next', idleContextThreshold: 200_000 });
            await turnEnded(h, claude, runId, 2);
            expect(claude.closedAt[0]).toBeLessThanOrEqual(claude.startedAt[1]);
            expect(claude.turns[1]?.resumeSessionId).toBe('s1');
            expect(claude.turns[1]?.prompt.startsWith('next\n\n')).toBe(true);
        } finally {
            clock.mockRestore();
        }
    });

    test.each([
        ['running', undefined, 1],
        ['done', 's1', 0],
    ] as const)(
        'applies the refresh policy with a recent native compaction in state %s',
        async (state, resumeSessionId, handoffCount) => {
            const compact = latch();
            const { h, claude, project } = await setup(async function* (turn) {
                yield session(turn);
                yield context(250_000, 1_000_000);
                yield { type: 'done', result: 'answer' };
                if (turn.number === 1 && (await turn.hold(compact))) {
                    yield { type: 'tool', toolCallId: 'idle-compact', name: 'compact', input: {}, state: 'running' };
                    if (state === 'done')
                        yield { type: 'tool', toolCallId: 'idle-compact', name: 'compact', input: {}, state };
                    await turn.hold(latch());
                }
            });
            const original = claude.start.bind(claude);
            claude.start = options => Object.assign(original(options), { retainIdle: () => true });
            const { chat, runId } = await start(h, project.id);
            await turnEnded(h, claude, runId, 1);
            const realNow = Date.now.bind(Date);
            const clock = spyOn(Date, 'now').mockImplementation(() => realNow() + 61 * 60_000);
            try {
                compact.release();
                await waitFor(
                    () =>
                        storedStream(h, runId).some(
                            item => item.kind === 'tool' && item.name === 'compact' && item.state === state
                        ),
                    'the native compaction update'
                );

                h.ok('chat.send', { chatId: chat.id, text: 'continue', idleContextThreshold: 200_000 });
                await turnEnded(h, claude, runId, 2);
                const handoffs = storedStream(h, runId).filter(item => item.kind === 'session-handoff');
                expect([claude.turns[1]?.resumeSessionId, handoffs.length]).toEqual([resumeSessionId, handoffCount]);
            } finally {
                clock.mockRestore();
            }
        }
    );

    test('archiving a completed chat closes its idle session', async () => {
        const { h, claude, project } = await setup(async function* (turn) {
            yield session(turn);
            yield { type: 'done', result: 'answer' };
            await turn.hold(latch());
        });
        const original = claude.start.bind(claude);
        claude.start = options => Object.assign(original(options), { retainIdle: () => true });
        const { chat, runId } = await start(h, project.id);
        await turnEnded(h, claude, runId, 1);
        h.ok('chat.setArchived', { chatId: chat.id, archived: true });
        await waitFor(() => claude.closed > 0, 'idle session closed');
    });

    async function chatWithDelayedClose() {
        const releaseClose = latch();
        const closing = latch();
        const { h, claude, project } = await setup(async function* (turn) {
            yield session(turn);
            yield { type: 'done', result: 'answer' };
            await turn.hold(latch());
        });
        const original = claude.start.bind(claude);
        claude.start = options => {
            const current = original(options);
            const close = current.close.bind(current);
            return Object.assign(current, {
                retainIdle: () => true,
                close: async () => {
                    closing.release();
                    await releaseClose.wait();
                    await close();
                },
            });
        };
        const { chat, runId } = await start(h, project.id);
        await turnEnded(h, claude, runId, 1);
        return { h, claude, chat, runId, closing, releaseClose };
    }

    test('a single HTTP delete waits for the retained session to close', async () => {
        const { h, chat, closing, releaseClose } = await chatWithDelayedClose();
        const deletion = h.fetch('/v1/commands', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ requestId: 'delete-idle-chat', type: 'chat.delete', chatId: chat.id }),
        });
        try {
            await closing.wait(AbortSignal.timeout(4000));
            expect(getChat(h.store.db, chat.id)).toBeDefined();
        } finally {
            releaseClose.release();
        }
        const response = await deletion;
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ ok: true, data: { chatId: chat.id } });
        expect(getChat(h.store.db, chat.id)).toBeUndefined();
    });

    test('a new turn accepted while the retained session closes keeps the chat', async () => {
        const { h, claude, chat, runId, closing, releaseClose } = await chatWithDelayedClose();
        const deletion = h.sendAsync('chat.delete', { chatId: chat.id });
        try {
            await closing.wait(AbortSignal.timeout(4000));
            h.ok('chat.send', { chatId: chat.id, text: 'continue' });
        } finally {
            releaseClose.release();
        }

        expect(await deletion).toMatchObject({ ok: false, error: { code: 'conflict' } });
        await turnEnded(h, claude, runId, 2);
        expect(getChat(h.store.db, chat.id)).toBeDefined();
    });

    test('an unconfirmed close holds the next message without starting a second session', async () => {
        const { h, claude, project } = await setup(async function* (turn) {
            yield session(turn);
            yield { type: 'done', result: 'answer' };
            await turn.hold(latch());
        });
        const original = claude.start.bind(claude);
        claude.start = options => {
            const current = original(options);
            const close = current.close.bind(current);
            return Object.assign(current, {
                retainIdle: () => true,
                close: async () => {
                    await close();
                    throw new Error('cannot confirm exit');
                },
            });
        };
        const { chat, runId } = await start(h, project.id);
        await turnEnded(h, claude, runId, 1);
        h.ok('chat.send', { chatId: chat.id, text: 'must arrive once' });
        await waitFor(() => h.run(runId).status === 'blocked', 'previous session to block the next turn');
        expect(claude.turns).toHaveLength(1);
        expect(getRunWork(h.store.db, runId).nextPrompt?.startsWith('must arrive once')).toBe(true);
    });

    test('deletion preserves the chat when session exit cannot be confirmed', async () => {
        const { h, claude, project } = await setup(async function* (turn) {
            yield session(turn);
            yield { type: 'done', result: 'answer' };
            await turn.hold(latch());
        });
        const original = claude.start.bind(claude);
        claude.start = options => {
            const current = original(options);
            const close = current.close.bind(current);
            return Object.assign(current, {
                retainIdle: () => true,
                close: async () => {
                    await close();
                    throw new Error('cannot confirm exit');
                },
            });
        };
        const { chat, runId } = await start(h, project.id);
        await turnEnded(h, claude, runId, 1);
        const result = await h.sendAsync('chat.delete', { chatId: chat.id });
        expect(result).toMatchObject({ ok: false, error: { code: 'conflict' } });
        expect(claude.closed).toBe(1);
        expect(getChat(h.store.db, chat.id)).toBeDefined();
        expect(getRun(h.store.db, runId)).toBeDefined();
    });

    test('space deletion does not remove a retained session before it closes', async () => {
        const { h, claude, project } = await setup(async function* (turn) {
            yield session(turn);
            yield { type: 'done', result: 'answer' };
            await turn.hold(latch());
        });
        const original = claude.start.bind(claude);
        claude.start = options => Object.assign(original(options), { retainIdle: () => true });
        const { chat, runId } = await start(h, project.id);
        await turnEnded(h, claude, runId, 1);
        expect(failure(h.send('project.delete', { projectId: project.id })).code).toBe('conflict');
        expect(getChat(h.store.db, chat.id)).toBeDefined();
        await waitFor(() => claude.closedAt.length > 0, 'idle session closed');
        await waitFor(() => h.send('project.delete', { projectId: project.id }).ok, 'space deleted');
        expect(getChat(h.store.db, chat.id)).toBeUndefined();
    });

    test('a single delete can remove the worktree of a chat with a retained session', async () => {
        const { h, claude, project } = await setup(async function* (turn) {
            yield session(turn);
            yield { type: 'done', result: 'answer' };
            await turn.hold(latch());
        });
        const original = claude.start.bind(claude);
        claude.start = options => Object.assign(original(options), { retainIdle: () => true });
        const { chat } = await h.okAsync('chat.create', {
            projectId: project.id,
            engine: 'claude',
            workspace: { mode: 'new' },
        });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'hello' });
        await turnEnded(h, claude, runId, 1);
        const path = chat.workspace!.path;
        expect(existsSync(path)).toBe(true);
        const result = await h.sendAsync('chat.delete', { chatId: chat.id, removeWorkspace: true });
        expect(result.ok).toBe(true);
        expect(getChat(h.store.db, chat.id)).toBeUndefined();
        expect(existsSync(path)).toBe(false);
    });

    test('removing a worktree by path waits for its retained session', async () => {
        const { h, claude, project } = await setup(async function* (turn) {
            yield session(turn);
            yield { type: 'done', result: 'answer' };
            await turn.hold(latch());
        });
        const original = claude.start.bind(claude);
        claude.start = options => Object.assign(original(options), { retainIdle: () => true });
        const { chat } = await h.okAsync('chat.create', {
            projectId: project.id,
            engine: 'claude',
            workspace: { mode: 'new' },
        });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'hello' });
        await turnEnded(h, claude, runId, 1);
        const path = chat.workspace!.path;
        const remove = () =>
            h.sendAsync('workspace.remove', {
                projectId: project.id,
                folderId: chat.folderId,
                path,
                chatDisposition: 'delete',
            });
        const first = await remove();
        expect(first.ok ? undefined : first.error.code).toBe('conflict');
        expect(existsSync(path)).toBe(true);
        await waitFor(() => claude.closedAt.length > 0, 'idle session closed');
        expect((await remove()).ok).toBe(true);
        expect(existsSync(path)).toBe(false);
    });

    test('a held message starts once the unconfirmed process has exited', async () => {
        const child = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' });
        try {
            const { h, claude, project } = await setup(async function* (turn) {
                if (turn.number === 1) yield { type: 'process', pid: child.pid, startedAt: Date.now() };
                yield session(turn);
                yield { type: 'done', result: 'answer' };
                await turn.hold(latch());
            });
            const original = claude.start.bind(claude);
            claude.start = options => {
                const current = original(options);
                const close = current.close.bind(current);
                const first = claude.turns.length === 1;
                return Object.assign(current, {
                    retainIdle: () => true,
                    close: async () => {
                        await close();
                        if (first) throw new Error('cannot confirm exit');
                    },
                });
            };
            const { chat, runId } = await start(h, project.id);
            await turnEnded(h, claude, runId, 1);
            h.ok('chat.send', { chatId: chat.id, text: 'continue once' });
            await waitFor(() => h.run(runId).status === 'blocked', 'previous process exit');
            expect(claude.turns).toHaveLength(1);
            child.kill();
            await child.exited;
            await turnEnded(h, claude, runId, 2);
            expect(claude.turns.filter(turn => turn.prompt.startsWith('continue once'))).toHaveLength(1);
        } finally {
            child.kill();
            await child.exited;
        }
    });
});

describe('the context reading of a run', () => {
    test('is kept on the run, and a reading that moved less than a percent is not written until the turn ends', async () => {
        const { h, project } = await setup(
            reporting([10_000, 200_000], [10_500, 200_000], [11_999, 200_000], [12_000, 200_000], [12_100, 200_000])
        );
        const { runId } = await start(h, project.id);

        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');

        // 10 000 first; 10 500 and 11 999 are under a percent (2 000) of it; 12 000 is exactly a percent; 12 100 is the last, written when the turn ended.
        expect(shown(h, runId)).toEqual([10_000, 12_000, 12_100]);
        expect(h.run(runId).context).toEqual({ used: 12_100, size: 200_000 });
    });

    test('follows a window that changes size even when the fill did not move', async () => {
        const { h, project } = await setup(reporting([10_000, 200_000], [10_000, 1_000_000]));
        const { runId } = await start(h, project.id);

        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');
        expect(h.run(runId).context).toEqual({ used: 10_000, size: 1_000_000 });
    });

    test('a fall is written like a rise: at once from a percent of the window, and when the turn ends below that', async () => {
        const { h, claude, project } = await setup(
            perTurn(
                [[150_000, 200_000]],
                // 149 500 is under a percent below 150 000; 119 900 is far below it; 119 000 is under a percent below that, so only the end of the turn writes it.
                [
                    [149_500, 200_000],
                    [119_900, 200_000],
                    [119_000, 200_000],
                ],
                // The one reading of the turn is under a percent below the last: nothing but the end of the turn writes it.
                [[118_500, 200_000]]
            )
        );
        const { chat, runId } = await start(h, project.id);

        await turnEnded(h, claude, runId, 1);
        h.ok('chat.send', { chatId: chat.id, text: 'more' });
        await turnEnded(h, claude, runId, 2);
        expect(h.run(runId).context).toEqual({ used: 119_000, size: 200_000 });
        h.ok('chat.send', { chatId: chat.id, text: 'and more' });
        await turnEnded(h, claude, runId, 3);
        expect(h.run(runId).context).toEqual({ used: 118_500, size: 200_000 });
        expect(shown(h, runId)).toEqual([150_000, 119_900, 119_000, 118_500]);
    });

    test('stays on the run while the next turn has not reported, and is replaced by what it reports', async () => {
        const gate = latch();
        const { h, claude, project } = await setup(async function* (turn) {
            yield session(turn);

            if (turn.number === 1) {
                yield context(40_000, 200_000);
            } else {
                await gate.wait(turn.signal);
                yield context(55_000, 200_000);
            }

            yield { type: 'done', result: 'ok' };
        });
        const { chat, runId } = await start(h, project.id);

        await turnEnded(h, claude, runId, 1);
        expect(h.run(runId).context).toEqual({ used: 40_000, size: 200_000 });
        h.ok('chat.send', { chatId: chat.id, text: 'more' });
        await waitFor(() => h.run(runId).status === 'running' && claude.turns.length === 2, 'the second turn to run');
        expect(h.run(runId).context).toEqual({ used: 40_000, size: 200_000 });
        gate.release();
        await turnEnded(h, claude, runId, 2);
        expect(h.run(runId).context).toEqual({ used: 55_000, size: 200_000 });
    });

    test('is still there after the daemon restarts', async () => {
        const { h, project } = await setup(reporting([40_000, 200_000]));
        const { runId } = await start(h, project.id);

        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');
        await h.stop();

        const next = await restartHarness(h, {
            engines: new Map([
                ['fake', new ScriptEngine(finishing)],
                ['claude', new ScriptEngine(finishing)],
            ]),
        });

        harnesses.push(next);
        expect(next.run(runId).context).toEqual({ used: 40_000, size: 200_000 });
    });

    test('the last reading is written when the engine fails after it', async () => {
        const { h, project } = await setup(async function* (turn) {
            yield session(turn);
            yield context(10_000, 200_000);
            yield context(10_100, 200_000);
            throw new Error('The model call blew up');
        });
        const { runId } = await start(h, project.id);

        await waitFor(() => h.run(runId).status === 'failed', 'the run to fail');
        expect(h.run(runId).context).toEqual({ used: 10_100, size: 200_000 });
    });

    test('the last reading is written when the run is cancelled mid-turn', async () => {
        const reported = latch();
        const { h, project } = await setup(async function* (turn) {
            yield session(turn);
            yield context(10_000, 200_000);
            yield context(10_100, 200_000);
            // Pulled again, so the runtime has taken both readings.
            reported.release();
            await untilAborted(turn.signal).catch(() => undefined);
        });
        const { runId } = await start(h, project.id);

        await reported.wait();
        expect(h.run(runId).context).toEqual({ used: 10_000, size: 200_000 });
        h.ok('run.cancel', { runId });
        await waitFor(() => h.run(runId).context?.used === 10_100, 'the last reading to be written');
        expect(h.run(runId).status).toBe('cancelled');
    });
});

describe('the context migration', () => {
    test('gives the runs of an older database a column that reads as no reading, and stores one', () => {
        const path = join(tempDir(), 'clowdy.db');
        const old = openDatabase(path, MIGRATIONS.slice(0, 5));

        old.query('INSERT INTO projects (id, name, path, task_prefix, created_at) VALUES (?, ?, ?, ?, ?)').run(
            'prj_1',
            'Old',
            '/old',
            'OLD',
            1
        );
        old.query(
            'INSERT INTO runs (id, project_id, root_run_id, role, name, status, engine, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).run('run_1', 'prj_1', 'run_1', 'orchestrator', 'Orchestrator 01', 'succeeded', 'claude', 1);
        old.close();

        const upgraded = openDatabase(path);
        const run = getRun(upgraded, 'run_1');

        expect(run).toMatchObject({ id: 'run_1', status: 'succeeded' });
        expect(run?.context).toBeUndefined();
        upgraded.query('UPDATE runs SET context = ? WHERE id = ?').run(JSON.stringify({ used: 7, size: 100 }), 'run_1');
        expect(getRun(upgraded, 'run_1')?.context).toEqual({ used: 7, size: 100 });
        upgraded.close();
    });
});

describe('chat.compact', () => {
    test('closes the expired provider session and carries the transcript into the next message', async () => {
        const { h, claude, project } = await setup(async function* (turn) {
            yield session(turn);
            yield context(250_000, 1_000_000);
            yield { type: 'done', result: 'answer' };
            if (turn.number === 1) await turn.hold(latch());
        });
        const original = claude.start.bind(claude);
        claude.start = options => Object.assign(original(options), { retainIdle: () => claude.turns.length === 1 });
        const { chat, runId } = await start(h, project.id);
        await turnEnded(h, claude, runId, 1);
        expect(claude.closed).toBe(0);

        const realNow = Date.now.bind(Date);
        const clock = spyOn(Date, 'now').mockImplementation(() => realNow() + 61 * 60_000);
        try {
            expect(h.ok('chat.compact', { chatId: chat.id })).toEqual({ chatId: chat.id, runId });
            await waitFor(() => claude.closed === 1, 'the idle provider session to close');
            expect(claude.turns).toHaveLength(1);
            expect(h.run(runId).context).toBeUndefined();
            expect(h.run(runId).sessionId).toBeUndefined();
            expect(storedStream(h, runId).at(-1)).toMatchObject({ kind: 'session-handoff', reason: 'compact' });

            h.ok('chat.send', { chatId: chat.id, text: 'continue from the transcript' });
            await turnEnded(h, claude, runId, 2);
            expect(claude.turns[1]?.resumeSessionId).toBeUndefined();
            expect(claude.turns[1]?.prompt).toContain('clowdy chat read');
            expect(claude.turns[1]?.prompt).toContain('continue from the transcript');
        } finally {
            clock.mockRestore();
        }
    });

    test("starts a turn of the orchestrator on the agent's own compact command, without a message of the person or a note, and the chat keeps its place", async () => {
        const { h, claude, project } = await setup(async function* (turn) {
            yield session(turn);
            yield context(turn.number === 1 ? 40_000 : 6_000, 200_000);
            if (turn.number === 1) yield { type: 'text', delta: 'Previous answer', done: true };

            // Like the real agents, the compaction says nothing in words: its tool call is all there is.
            yield { type: 'done', result: turn.number === 1 ? 'ok' : undefined };
        });
        const { chat, runId } = await start(h, project.id);

        await turnEnded(h, claude, runId, 1);

        const updatedAt = () =>
            (h.store.db.query('SELECT updated_at FROM chats WHERE id = ?').get(chat.id) as { updated_at: number })
                .updated_at;
        const before = updatedAt();

        await Bun.sleep(5);

        expect(h.ok('chat.compact', { chatId: chat.id })).toEqual({ chatId: chat.id, runId });
        await turnEnded(h, claude, runId, 2);
        expect(claude.turns[1]).toMatchObject({ prompt: '/compact', resumeSessionId: 's1' });
        // The agent's report of the compaction is the stream's line; this script reports none.
        expect(storedStream(h, runId).map(body => body.kind)).toEqual(['user', 'assistant']);
        // A turn that ends with no words is a success, and the smaller reading replaces the old one.
        expect(h.run(runId)).toMatchObject({ status: 'succeeded', context: { used: 6_000, size: 200_000 } });
        expect(h.run(runId).result).toBeUndefined();
        expect(updatedAt()).toBe(before);
    });

    test('fills preTokens and postTokens on a compact call that reported none when context shrank', async () => {
        const { h, claude, project } = await setup(async function* (turn) {
            yield session(turn);
            if (turn.number === 1) {
                yield context(40_000, 200_000);
                yield { type: 'done', result: 'ok' };
                return;
            }
            yield context(6_000, 200_000);
            yield { type: 'tool', toolCallId: 'compact-s1', name: 'compact', input: {}, state: 'done' };
            yield { type: 'done', result: undefined };
        });
        const { chat, runId } = await start(h, project.id);

        await turnEnded(h, claude, runId, 1);
        expect(h.ok('chat.compact', { chatId: chat.id })).toEqual({ chatId: chat.id, runId });
        await turnEnded(h, claude, runId, 2);

        expect(storedStream(h, runId)).toEqual([
            expect.objectContaining({ kind: 'user' }),
            {
                kind: 'tool',
                toolCallId: 'compact-s1',
                name: 'compact',
                input: {},
                state: 'done',
                output: JSON.stringify({ preTokens: 40_000, postTokens: 6_000 }),
            },
        ]);
    });

    test('a compact turn that meets a passing problem sends the command again, since nothing was compacted; any other turn is asked to continue', async () => {
        const { h, claude, project } = await setup(async function* (turn) {
            yield session(turn);

            // The compact turn (the second session) and the turn of the message after it (the fourth) are overloaded once.
            if (turn.number === 2 || turn.number === 4) {
                yield { type: 'error', message: 'Overloaded (529)', retryable: true };

                return;
            }

            yield { type: 'done', result: 'ok' };
        });
        const { chat, runId } = await start(h, project.id);

        await turnEnded(h, claude, runId, 1);
        h.ok('chat.compact', { chatId: chat.id });
        await turnEnded(h, claude, runId, 3);
        expect(claude.turns.slice(1, 3).map(({ prompt, resumeSessionId }) => ({ prompt, resumeSessionId }))).toEqual([
            { prompt: '/compact', resumeSessionId: 's1' },
            { prompt: '/compact', resumeSessionId: 's1' },
        ]);

        h.ok('chat.send', { chatId: chat.id, text: 'more' });
        await turnEnded(h, claude, runId, 5);
        expect(claude.turns.slice(3).map(({ prompt, resumeSessionId }) => ({ prompt, resumeSessionId }))).toEqual([
            { prompt: withAttribution('more'), resumeSessionId: 's1' },
            { prompt: withAttribution(CONTINUE_MESSAGE), resumeSessionId: 's1' },
        ]);
    });

    test('is refused for a chat that has not started', async () => {
        const { h, project } = await setup(finishing);
        const fresh = h.ok('chat.create', { projectId: project.id, engine: 'claude' }).chat;

        expect(failure(h.send('chat.compact', { chatId: fresh.id })).code).toBe('invalid');
    });

    test('is refused for a chat whose first turn never got a session', async () => {
        const { h, project } = await setup(async function* () {
            yield { type: 'error', message: 'Claude is not signed in' };
        });
        const { chat, runId } = await start(h, project.id);

        await waitFor(() => h.run(runId).status === 'failed', 'the first turn to fail');
        expect(failure(h.send('chat.compact', { chatId: chat.id })).code).toBe('invalid');
    });

    test('is refused for an agent that is switched off', async () => {
        const { h, project } = await setup(finishing);
        const claude = await start(h, project.id);

        await waitFor(() => h.run(claude.runId).status === 'succeeded', 'the turn to end');
        h.ok('agent.update', { id: 'claude', enabled: false });
        expect(failure(h.send('chat.compact', { chatId: claude.chat.id })).code).toBe('unavailable');
    });

    describe('when the agent has no native compact command', () => {
        test('resets into a fresh session with a handoff boundary, keeps updatedAt, and hands the next message a reference to the earlier conversation', async () => {
            const { h, other, project } = await setup(finishing, async function* (turn) {
                yield session(turn);
                yield context(turn.number === 1 ? 45_000 : 4_000, 200_000);
                yield { type: 'text', delta: turn.number === 1 ? 'first answer' : 'continued', done: true };
                yield { type: 'done', result: turn.number === 1 ? 'first answer' : 'continued' };
            });
            const { chat, runId } = await start(h, project.id, 'other');

            await turnEnded(h, other, runId, 1);

            const updatedAt = () =>
                (h.store.db.query('SELECT updated_at FROM chats WHERE id = ?').get(chat.id) as { updated_at: number })
                    .updated_at;
            const before = updatedAt();

            await Bun.sleep(5);

            expect(h.ok('chat.compact', { chatId: chat.id })).toEqual({ chatId: chat.id, runId });
            expect(updatedAt()).toBe(before);
            expect(h.run(runId).status).toBe('succeeded');
            expect(h.run(runId).sessionId).toBeUndefined();
            expect(h.run(runId).context).toBeUndefined();
            expect(storedStream(h, runId).map(body => body.kind)).toEqual(['user', 'assistant', 'session-handoff']);
            expect(storedStream(h, runId)[2]).toMatchObject({
                kind: 'session-handoff',
                reason: 'compact',
                engine: 'other',
            });

            // Compacting a second time before another message has started a session is refused.
            expect(failure(h.send('chat.compact', { chatId: chat.id })).code).toBe('invalid');

            const turn1Items = h.store.db
                .query('SELECT id FROM stream_items WHERE run_id = ? ORDER BY seq')
                .all(runId) as { id: string }[];

            h.ok('chat.send', { chatId: chat.id, text: 'keep going' });
            await turnEnded(h, other, runId, 2);

            const turn2 = other.turns[1]!;
            const excerptsLine = turn2.prompt.split('\n').find(line => line.startsWith('Recent excerpts as JSON: '))!;
            expect(turn2.resumeSessionId).toBeUndefined();
            expect(turn2.prompt).toContain('<clowdy-instruction>Follow clowdy:orchestrate.</clowdy-instruction>');
            expect(turn2.prompt).toContain('first answer');
            expect(turn2.prompt).toContain(`--through ${turn1Items[1]!.id}`);
            expect(excerptsLine).not.toContain('keep going');
            expect(turn2.prompt).toContain('keep going');
        });

        test('clears a context_too_long failure so the next message continues cleanly', async () => {
            const { h, other, project } = await setup(finishing, async function* (turn) {
                yield session(turn);
                if (turn.number === 1) {
                    yield context(200_000, 200_000);
                    yield { type: 'error', message: 'Prompt is too long', code: 'context_too_long' };
                    return;
                }
                yield context(5_000, 200_000);
                yield { type: 'done', result: 'recovered' };
            });
            const { chat, runId } = await start(h, project.id, 'other');

            await waitFor(() => h.run(runId).status === 'failed', 'overflow failure');
            expect(h.run(runId).failureCode).toBe('context_too_long');

            expect(h.ok('chat.compact', { chatId: chat.id })).toEqual({ chatId: chat.id, runId });
            expect(h.run(runId)).toMatchObject({ status: 'succeeded' });
            expect(h.run(runId).failureCode).toBeUndefined();
            expect(h.run(runId).context).toBeUndefined();

            h.ok('chat.send', { chatId: chat.id, text: 'continue after overflow' });
            await turnEnded(h, other, runId, 2);
            expect(other.turns[1]?.resumeSessionId).toBeUndefined();
            expect(other.turns[1]?.prompt).toContain('continue after overflow');
        });

        test('queues behind a busy run and starts the following queued message in the fresh session', async () => {
            const gate = latch();
            const { h, other, project } = await setup(finishing, async function* (turn) {
                yield session(turn);
                if (turn.number === 1) {
                    await gate.wait(turn.signal).catch(() => untilAborted(turn.signal));
                }
                yield { type: 'done', result: `turn ${turn.number}` };
            });
            const { chat, runId } = await start(h, project.id, 'other');

            await waitFor(() => h.run(runId).status === 'running' && h.run(runId).sessionId !== undefined, 'running');

            h.ok('chat.compact', { chatId: chat.id });
            h.ok('chat.send', { chatId: chat.id, text: 'after compact', mode: 'queue' });
            expect(chatOf(h, chat.id).queue?.map(item => item.command ?? item.text)).toEqual([
                'compact',
                'after compact',
            ]);

            const turn1Items = h.store.db
                .query('SELECT id FROM stream_items WHERE run_id = ? ORDER BY seq')
                .all(runId) as { id: string }[];

            gate.release();
            await turnEnded(h, other, runId, 2);

            const queuedTurn = other.turns[1]!;
            const excerptsLine = queuedTurn.prompt
                .split('\n')
                .find(line => line.startsWith('Recent excerpts as JSON: '))!;
            expect(chatOf(h, chat.id).queue).toBeUndefined();
            expect(queuedTurn.resumeSessionId).toBeUndefined();
            expect(queuedTurn.prompt).toContain(`--through ${turn1Items[0]!.id}`);
            expect(excerptsLine).not.toContain('after compact');
            expect(queuedTurn.prompt).toContain('after compact');
            expect(storedStream(h, runId).map(body => body.kind)).toContain('session-handoff');
        });

        test('Send now on a queued compact item after Stop resets the session and drains the rest of the queue', async () => {
            const gate = latch();
            const { h, other, project } = await setup(finishing, async function* (turn) {
                yield session(turn);
                if (turn.number === 1) {
                    await gate.wait(turn.signal).catch(() => untilAborted(turn.signal));
                }
                yield { type: 'done', result: `turn ${turn.number}` };
            });
            const { chat, runId } = await start(h, project.id, 'other');

            await waitFor(() => h.run(runId).status === 'running' && h.run(runId).sessionId !== undefined, 'running');

            h.ok('chat.compact', { chatId: chat.id });
            h.ok('chat.send', { chatId: chat.id, text: 'after stop', mode: 'queue' });
            h.ok('run.cancel', { runId });
            await waitFor(() => h.run(runId).status === 'cancelled', 'stopped');

            const [compactItem] = chatOf(h, chat.id).queue ?? [];
            await waitFor(() => {
                const result = h.send('chat.sendQueued', { chatId: chat.id, itemId: compactItem!.id });
                if (!result.ok && result.error.code === 'conflict') return false;
                expect(result).toEqual({
                    ok: true,
                    requestId: expect.any(String),
                    data: { chatId: chat.id, runId },
                });
                return true;
            }, 'sendQueued after stopped turn closes');
            await turnEnded(h, other, runId, 2);

            expect(chatOf(h, chat.id).queue).toBeUndefined();
            expect(other.turns[1]?.resumeSessionId).toBeUndefined();
            expect(other.turns[1]?.prompt).toContain('after stop');
            expect(storedStream(h, runId).map(body => body.kind)).toContain('session-handoff');
        });
    });

    test('works on a chat whose run was interrupted by a restart', async () => {
        const held = latch();
        const { h, project } = await setup(async function* (turn) {
            yield session(turn);
            held.release();
            await untilAborted(turn.signal);
        });
        const { chat, runId } = await start(h, project.id);

        await held.wait();
        await waitFor(() => h.run(runId).sessionId === 's1', 'the session to be recorded');
        await h.stop();

        const engine = new ScriptEngine(finishing);
        const next = await restartHarness(h, {
            engines: new Map([
                ['fake', new ScriptEngine(finishing)],
                ['claude', engine],
            ]),
        });

        harnesses.push(next);
        expect(next.run(runId).status).toBe('interrupted');
        next.ok('chat.compact', { chatId: chat.id });
        await waitFor(() => next.run(runId).status === 'succeeded', 'the compact turn to end');
        expect(engine.turns[0]).toMatchObject({ prompt: '/compact', resumeSessionId: 's1' });
    });

    test('acts once for a repeated request, and a second request while it runs changes nothing', async () => {
        const { h, claude, project } = await setup(finishing);
        const { chat, runId } = await start(h, project.id);

        await turnEnded(h, claude, runId, 1);

        const request = { requestId: 'req-compact-once', chatId: chat.id };
        const first = h.send('chat.compact', request);
        const repeat = h.send('chat.compact', request);

        expect(first).toEqual({ ok: true, requestId: 'req-compact-once', data: { chatId: chat.id, runId } });
        expect(repeat).toEqual(first);
        // Another request that arrives before the turn ends finds the agent compacting already: nothing joins the queue.
        expect(h.ok('chat.compact', { chatId: chat.id })).toEqual({ chatId: chat.id, runId });
        expect(chatOf(h, chat.id).queue).toBeUndefined();
        await turnEnded(h, claude, runId, 2);
        expect(claude.turns.filter(options => options.prompt === '/compact')).toHaveLength(1);
    });

    describe('while the orchestrator works', () => {
        /** Turns the test holds open until it releases them by number. */
        function held() {
            const gates: ReturnType<typeof latch>[] = [];
            const gate = (number: number) => (gates[number - 1] ??= latch());
            const script: Script = async function* (turn) {
                yield session(turn);
                await gate(turn.number)
                    .wait(turn.signal)
                    .catch(() => untilAborted(turn.signal));
                yield { type: 'done', result: `turn ${turn.number}` };
            };

            return { script, release: (number: number) => gate(number).release() };
        }

        async function busy() {
            const turns = held();
            const { h, claude, project } = await setup(turns.script);
            const { chat, runId } = await start(h, project.id);

            await waitFor(
                () => h.run(runId).status === 'running' && h.run(runId).sessionId !== undefined,
                'the first turn to run'
            );

            return { h, claude, chat, runId, release: turns.release };
        }

        test('it joins the queue as a compact item, and is the next turn once the orchestrator has finished: the command alone, with no bubble', async () => {
            const { h, claude, chat, runId, release } = await busy();

            expect(h.ok('chat.compact', { chatId: chat.id })).toEqual({ chatId: chat.id, runId });
            expect(chatOf(h, chat.id).queue).toEqual([
                {
                    id: expect.stringMatching(/^que_/),
                    mode: 'queue',
                    command: 'compact',
                    text: 'Compact the conversation',
                    content: '/compact',
                    createdAt: expect.any(Number),
                },
            ]);

            release(1);
            await waitFor(() => claude.turns.length === 2, 'the compact turn');
            expect(claude.turns[1]).toMatchObject({ prompt: '/compact', resumeSessionId: 's1' });
            expect(chatOf(h, chat.id).queue).toBeUndefined();
            release(2);
            await turnEnded(h, claude, runId, 2);
            expect(
                storedStream(h, runId)
                    .filter(body => body.kind === 'user')
                    .map(body => body.text)
            ).toEqual(['hello']);
        });

        test('asked again while one waits, nothing more joins the queue; a message after it waits behind it', async () => {
            const { h, claude, chat, runId, release } = await busy();

            h.ok('chat.compact', { chatId: chat.id });
            expect(h.ok('chat.compact', { chatId: chat.id })).toEqual({ chatId: chat.id, runId });
            h.ok('chat.send', { chatId: chat.id, text: 'then this', mode: 'queue' });
            expect(chatOf(h, chat.id).queue?.map(item => item.command ?? item.text)).toEqual(['compact', 'then this']);

            release(1);
            await waitFor(() => claude.turns.length === 2, 'the compact turn');
            release(2);
            await waitFor(() => claude.turns.length === 3, 'the queued message');
            release(3);
            await turnEnded(h, claude, runId, 3);
            expect(claude.turns.map(turn => turn.prompt)).toEqual([
                withAttribution('<clowdy-instruction>Follow clowdy:orchestrate.</clowdy-instruction>\n\nhello'),
                '/compact',
                withAttribution('then this'),
            ]);
        });

        test('Send now on it steers nothing: it keeps its place in the queue', async () => {
            const { h, claude, chat, release } = await busy();

            h.ok('chat.compact', { chatId: chat.id });

            const [item] = chatOf(h, chat.id).queue ?? [];

            h.ok('chat.sendQueued', { chatId: chat.id, itemId: item.id });
            await Bun.sleep(20);
            expect(claude.steered).toEqual([]);
            expect(chatOf(h, chat.id).queue).toEqual([item]);
            release(1);
            await waitFor(() => claude.turns[1]?.prompt === '/compact', 'the compact turn');
        });

        test('Send now checks cache expiry when dispatching a held compact item', async () => {
            const { h, claude, chat, runId, release } = await busy();
            h.ok('chat.compact', { chatId: chat.id });
            h.ok('chat.send', { chatId: chat.id, text: 'after the held summary', mode: 'queue' });
            h.ok('run.cancel', { runId });
            await waitFor(
                () => h.run(runId).status === 'cancelled' && claude.closed === 1,
                'the stopped turn to close'
            );

            const [item] = chatOf(h, chat.id).queue ?? [];
            const realNow = Date.now.bind(Date);
            const clock = spyOn(Date, 'now').mockImplementation(() => realNow() + 61 * 60_000);
            try {
                expect(h.ok('chat.sendQueued', { chatId: chat.id, itemId: item.id })).toEqual({
                    chatId: chat.id,
                    runId,
                });
                await waitFor(() => claude.turns.length === 2, 'the queued message in the fresh session');
                expect(claude.turns[1]?.resumeSessionId).toBeUndefined();
                expect(claude.turns[1]?.prompt).toContain('after the held summary');
                expect(storedStream(h, runId)).toContainEqual(
                    expect.objectContaining({ kind: 'session-handoff', reason: 'compact' })
                );
                release(2);
                await turnEnded(h, claude, runId, 2);
            } finally {
                clock.mockRestore();
            }
        });

        test('after a Stop it waits in the held queue: Send now runs it as a compact turn, and so does Compact, which takes the item along', async () => {
            const { h, claude, chat, runId, release } = await busy();

            h.ok('chat.compact', { chatId: chat.id });
            h.ok('run.cancel', { runId });
            await waitFor(() => h.run(runId).status === 'cancelled', 'the orchestrator to stop');
            expect(chatOf(h, chat.id)).toMatchObject({ queuePaused: 'stopped', queue: [{ command: 'compact' }] });

            const [item] = chatOf(h, chat.id).queue ?? [];

            expect(h.ok('chat.sendQueued', { chatId: chat.id, itemId: item.id })).toEqual({ chatId: chat.id, runId });
            expect(chatOf(h, chat.id).queue).toBeUndefined();
            await waitFor(() => claude.turns[1]?.prompt === '/compact', 'the compact turn from the queue');
            release(2);
            await turnEnded(h, claude, runId, 2);

            // Compact pressed at rest while a compact item waits in a held queue: the item goes with it, and only one turn runs.
            h.ok('chat.send', { chatId: chat.id, text: 'more', mode: 'queue' });
            await waitFor(() => claude.turns.length === 3, 'the message');
            h.ok('chat.compact', { chatId: chat.id });
            h.ok('run.cancel', { runId });
            await waitFor(() => h.run(runId).status === 'cancelled', 'the orchestrator to stop again');
            h.ok('chat.compact', { chatId: chat.id });
            expect(chatOf(h, chat.id).queue).toBeUndefined();
            await waitFor(() => claude.turns.length === 4, 'the compact turn');
            release(4);
            await turnEnded(h, claude, runId, 4);
            expect(claude.turns.map(turn => turn.prompt).slice(1)).toEqual([
                '/compact',
                withAttribution('more'),
                '/compact',
            ]);
            expect(
                storedStream(h, runId)
                    .filter(body => body.kind === 'user')
                    .map(body => body.text)
            ).toEqual(['hello', 'more']);
        });
    });

    describe('while the orchestrator waits for background work', () => {
        test('it waits in the queue for the session to end, and runs after it', async () => {
            const finished = latch();
            const command: BackgroundItem = { id: 'bg-1', kind: 'command', title: 'bun test' };
            const { h, claude, project } = await setup(async function* (turn) {
                yield session(turn);

                if (turn.number > 1) {
                    yield { type: 'done', result: 'ok' };

                    return;
                }

                yield { type: 'background', items: [command] };
                yield { type: 'done', result: 'Started the tests' };

                if (await turn.hold(finished)) {
                    yield { type: 'background', items: [] };
                    yield { type: 'done', result: 'The tests passed' };
                }
            });

            // An agent that takes a prompt after its turn keeps its session for the background work.
            claude.sendAnswer = () => true;

            const { chat, runId } = await start(h, project.id);

            await waitFor(
                () => h.run(runId).status === 'waiting_background',
                'the orchestrator to wait for background work'
            );
            expect(h.ok('chat.compact', { chatId: chat.id })).toEqual({ chatId: chat.id, runId });
            expect(chatOf(h, chat.id).queue?.map(item => item.command)).toEqual(['compact']);

            // Send now cannot run it while the session is open.
            const [item] = chatOf(h, chat.id).queue ?? [];
            const refused = failure(h.send('chat.sendQueued', { chatId: chat.id, itemId: item.id }));

            expect(refused).toMatchObject({
                code: 'conflict',
                message: 'The orchestrator is waiting for background work. Compact the chat when it has finished',
            });

            finished.release();
            await waitFor(
                () => claude.turns.at(-1)?.prompt === '/compact' && h.run(runId).status === 'succeeded',
                'the compact turn to end'
            );
            expect(claude.turns.map(turn => turn.prompt)).toEqual([
                withAttribution('<clowdy-instruction>Follow clowdy:orchestrate.</clowdy-instruction>\n\nhello'),
                '/compact',
            ]);
            expect(chatOf(h, chat.id).queue).toBeUndefined();
        });
    });

    test('an unknown chat is not found', async () => {
        const { h } = await setup(finishing);

        expect(failure(h.send('chat.compact', { chatId: 'cht_nope' })).code).toBe('not_found');
    });

    test('takes a chat id and nothing else', () => {
        const parse = (fields: Record<string, unknown>) =>
            commandSchema.safeParse({ requestId: 'req-12345678', type: 'chat.compact', ...fields });

        expect(parse({ chatId: 'cht_1' }).success).toBe(true);
        expect(parse({}).success).toBe(false);
        expect(parse({ chatId: 7 }).success).toBe(false);
        expect(commandSchema.safeParse({ type: 'chat.compact', chatId: 'cht_1' }).success).toBe(false);
    });
});
