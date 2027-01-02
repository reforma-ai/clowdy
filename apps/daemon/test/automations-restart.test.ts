import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { getStoredAutomationRun, updateAutomationRun, updateAutomationStep } from '../src/db/automationRuns';
import { getChat, listChildChats } from '../src/db/chats';
import { openDatabase } from '../src/db/connection';
import { getRun } from '../src/db/runs';
import { EngineFailure } from '../src/errors';
import {
    cleanTempDirs,
    latch,
    restartHarness,
    ScriptEngine,
    scriptEngines,
    startHarness,
    tempDir,
    waitFor,
} from './helpers';

import type { AutomationFlowItem } from '@clowdy/protocol';
import type { AutomationServiceOptions } from '../src/automations/service';
import type { Harness, Script, Turn } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];
afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

const RUN = 'atr_restart';

async function harness(script: Script, options: AutomationServiceOptions = {}, before?: Harness) {
    const automations = { retryDelayMs: 10, reminderSettleMs: 10, ...options };
    const parts = { engines: scriptEngines(new ScriptEngine(script)), automations };
    const h = before ? await restartHarness(before, parts) : await startHarness({}, parts);
    harnesses.push(h);
    return h;
}

const start = (h: Harness, flow: AutomationFlowItem[]) =>
    h.daemon.services.automations.start({
        runId: RUN,
        projectId: h.openRepo().id,
        document: { name: 'Flow', triggers: [{ type: 'manual' }], where: { checkout: 'existing' }, flow },
        trigger: { type: 'manual', firedAt: 1 },
    });
const runOf = (h: Harness) => h.daemon.services.automations.getRun(RUN)!;
const stepOf = (h: Harness, id: string) => runOf(h).steps.find(({ stepId }) => stepId === id)!;
const ends = (h: Harness, state: string) => waitFor(() => runOf(h).state === state, `the run to be ${state}`, 8000);
const waitsFor = (gate: string) => `while [ ! -f "${gate}" ]; do sleep 0.02; done`;

const say = async function* (text: string) {
    yield { type: 'text' as const, delta: text, done: true };
    yield { type: 'done' as const, result: text };
};
const close = async function* (turn: Turn, result = 'ok') {
    yield* turn.call('automation_done', { result });
    yield { type: 'done' as const };
};
const session = (turn: Turn) => ({ type: 'session' as const, sessionId: `s-${turn.number}` });

test('after a restart a lane waits for the chat that a step of another lane holds', async () => {
    const gate = join(tempDir('restart-lanes'), 'go');
    let isHeld = false;
    const before = await harness(async function* (turn: Turn) {
        yield session(turn);
        if (turn.options.prompt.includes('[Script')) {
            isHeld = true;
            await latch().wait(turn.options.signal);
        }
        yield* close(turn);
    });
    await start(before, [
        { agent: 'lead', do: 'Lead' },
        {
            parallel: [
                [
                    { script: 'slow', run: waitsFor(gate), if_fails: 'stop' },
                    { agent: 'next', continue: 'lead', do: 'Go on' },
                ],
                // The steps before it let the other lane come to the chat first after the restart.
                [
                    { script: 'one', run: 'true' },
                    { script: 'two', run: 'true' },
                    { script: 'three', run: 'true' },
                    { script: 'check', run: 'exit 3', if_fails: { tell: 'lead' } },
                ],
            ],
        },
    ]);
    await waitFor(() => isHeld, 'the failed script to hold the chat');
    writeFileSync(gate, '');
    await waitFor(() => stepOf(before, 'slow').state === 'succeeded', 'the other lane to come to the chat');
    await before.stop();

    const after = await harness(
        async function* (turn: Turn) {
            yield session(turn);
            await Bun.sleep(150);
            yield* close(turn, turn.options.prompt.includes('step "next"') ? 'went on' : 'repaired');
        },
        {},
        before
    );
    await ends(after, 'succeeded');
    expect(stepOf(after, 'check').result).toBe('repaired');
    expect(stepOf(after, 'next').result).toBe('went on');
});

describe('a step that failed while other lanes were still ending', () => {
    /** Leaves what a kill at that moment leaves: the row has failed, and the run is not stopping yet. */
    const fail = (h: Harness, stepId: string) => {
        const db = openDatabase(join(h.config.dataDir, 'clowdy.db'));
        try {
            const stored = getStoredAutomationRun(db, RUN)!;
            const row = stored.run.steps.find(step => step.stepId === stepId)!;
            Object.assign(row, { state: 'failed', error: 'The deploy failed', finishedAt: Date.now() });
            delete stored.runtimeState.activeSteps[stepId];
            updateAutomationStep(db, RUN, row);
            updateAutomationRun(db, stored);
        } finally {
            db.close();
        }
    };

    test.each(['script', 'agent'] as const)('does not run again after a restart: %s', async kind => {
        const ran = join(tempDir('restart-failed'), 'ran');
        const script: Script = async function* (turn: Turn) {
            yield session(turn);
            if (turn.options.prompt.includes('"deploy"')) appendFileSync(ran, 'x');
            await latch().wait(turn.options.signal);
        };
        const before = await harness(script);
        await start(before, [
            {
                parallel: [
                    kind === 'script'
                        ? { script: 'deploy', run: `printf x >> "${ran}"; sleep 30`, if_fails: 'stop' }
                        : { agent: 'deploy', do: 'Deploy' },
                    { agent: 'other', do: 'Other' },
                ],
            },
        ]);
        await waitFor(() => existsSync(ran) && stepOf(before, 'other').state === 'running', 'both lanes');
        await before.stop();
        fail(before, 'deploy');
        const after = await harness(script, {}, before);
        await ends(after, 'failed');
        expect(runOf(after).error).toBe('The deploy failed');
        expect(readFileSync(ran, 'utf8')).toBe('x');
    });
});

describe('the report of a thread', () => {
    const flow: AutomationFlowItem[] = [
        { agent: 'lead', do: 'Lead' },
        {
            parallel: [
                { agent: 'review', thread_of: 'lead', do: 'Look' },
                { agent: 'talk', continue: 'lead', do: 'Talk' },
            ],
        },
    ];

    test.each(['fails', 'is cut off by a restart'])('stays when its answer to the parent %s', async how => {
        const [isWorking, isAsked] = [latch(), latch()];
        let reviewer = '';
        let isAnswering = false;
        const script: Script = async function* (turn: Turn) {
            yield session(turn);
            const { prompt, signal } = turn.options;
            if (prompt.includes('How far')) {
                isAnswering = true;
                if (how === 'fails') throw new EngineFailure('broken');
                await latch().wait(signal);
            }
            if (prompt.includes('step "review"') && !isAnswering) {
                isWorking.release();
                await isAsked.wait(signal);
                return yield* say('THE REPORT');
            }
            if (prompt.includes('step "review"')) return yield* say('I am back');
            if (prompt.includes('step "talk"') && !isAnswering) {
                await isWorking.wait(signal);
                yield* turn.call('thread_tell', { thread: reviewer, message: 'How far?', mode: 'queue' });
                isAsked.release();
            }
            yield* close(turn);
        };
        const before = await harness(script);
        before.daemon.services.automations.subscribe(({ run }) => {
            reviewer = run.steps.find(({ stepId }) => stepId === 'review')?.chatId ?? reviewer;
        });
        await start(before, flow);
        await waitFor(() => isAnswering, 'the question');
        let after = before;
        if (how !== 'fails') {
            await before.stop();
            after = await harness(script, {}, before);
        }
        await ends(after, 'succeeded');
        expect(stepOf(after, 'review').result).toBe('THE REPORT');
        expect(stepOf(after, 'review').attempts).toBe(1);
    });

    test('has what it told a person beside it', async () => {
        const [isWorking, isThanked] = [latch(), latch()];
        const h = await harness(async function* (turn: Turn) {
            yield session(turn);
            const { prompt, signal } = turn.options;
            if (prompt.includes('Thanks')) return yield* say('You are welcome');
            if (prompt.includes('step "review"')) {
                isWorking.release();
                await isThanked.wait(signal);
                return yield* say('THE REPORT');
            }
            yield* close(turn);
        });
        await start(h, flow.slice(0, 1).concat({ agent: 'review', thread_of: 'lead', do: 'Look' }));
        await isWorking.wait(new AbortController().signal);
        h.ok('chat.send', { chatId: stepOf(h, 'review').chatId!, text: 'Thanks', mode: 'queue' });
        isThanked.release();
        await ends(h, 'succeeded');
        expect(stepOf(h, 'review').result).toBe('THE REPORT\n\nYou are welcome');
    });
});

test('a run with a failed thread that nobody was told of has failed, and Retry runs the thread again', async () => {
    let isBroken = true;
    const h = await harness(async function* (turn: Turn) {
        yield session(turn);
        if (turn.options.prompt.includes('"review"')) {
            if (isBroken) throw new EngineFailure('broken');
            return yield* say('Fine now');
        }
        yield* close(turn);
    });
    await start(h, [
        { agent: 'lead', do: 'Lead' },
        { agent: 'review', thread_of: 'lead', do: 'Look' },
        { script: 'last', run: 'true' },
    ]);
    await ends(h, 'failed');
    expect(runOf(h).error).toBe('broken');
    isBroken = false;
    await h.daemon.services.automations.retry(RUN);
    await ends(h, 'succeeded');
    expect(stepOf(h, 'review').result).toBe('Fine now');
});

test('a thread that failed for good leaves none of its own threads at work', async () => {
    let isDeep = false;
    const h = await harness(async function* (turn: Turn) {
        yield session(turn);
        const { prompt, signal } = turn.options;
        if (prompt.includes('Dig')) {
            isDeep = true;
            await latch().wait(signal);
        }
        if (prompt.includes('"review"')) {
            if (!isDeep) yield* turn.call('thread_spawn', { prompt: 'Dig', title: 'Digger' });
            await waitFor(() => isDeep, 'the thread below');
            throw new EngineFailure('broken');
        }
        yield* close(turn);
    });
    await start(h, [
        { agent: 'lead', do: 'Lead' },
        { agent: 'review', thread_of: 'lead', do: 'Look' },
    ]);
    await ends(h, 'failed');
    const [deep] = listChildChats(h.store.db, stepOf(h, 'review').chatId!);
    expect(getRun(h.store.db, deep!.orchestratorRunId!)!.status).toBe('cancelled');
});

test('done does not close a step whose words still wait in the queue of the chat', async () => {
    const gate = join(tempDir('restart-queue'), 'go');
    const isOver = latch();
    const h = await harness(async function* (turn: Turn) {
        yield session(turn);
        if (turn.options.prompt.includes('A question')) {
            await isOver.wait(turn.options.signal);
            return yield* say('An answer');
        }
        yield* close(turn, turn.options.prompt.includes('step "close"') ? 'closed' : 'ok');
    });
    await start(h, [
        { agent: 'lead', do: 'Lead' },
        { script: 'gate', run: waitsFor(gate) },
        { agent: 'close', continue: 'lead', do: 'Close' },
    ]);
    await waitFor(() => stepOf(h, 'gate').state === 'running', 'the script');
    const chatId = stepOf(h, 'lead').chatId!;
    await waitFor(
        () => getRun(h.store.db, getChat(h.store.db, chatId)!.orchestratorRunId!)!.status === 'succeeded',
        'the lead'
    );
    h.ok('chat.send', { chatId, text: 'A question' });
    writeFileSync(gate, '');
    await waitFor(() => stepOf(h, 'close').chatId !== undefined, 'the step to stand in the queue');
    expect(() => h.daemon.services.automations.completeStep(chatId, 'too early')).toThrow('no open automation step');
    isOver.release();
    await ends(h, 'succeeded');
    expect(stepOf(h, 'close').result).toBe('closed');
});

test('the work clock is saved when a step changes, so a kill leaves the run as long as its steps', async () => {
    let now = 1_700_000_000_000;
    const gate = join(tempDir('restart-clock'), 'go');
    const h = await harness(
        async function* (turn: Turn) {
            yield session(turn);
            await latch().wait(turn.options.signal);
        },
        { now: () => now, clockSaveMs: 60_000 }
    );
    await start(h, [
        { script: 'build', run: waitsFor(gate) },
        { agent: 'work', do: 'Work' },
    ]);
    await waitFor(() => stepOf(h, 'build').state === 'running', 'the script');
    now += 20_000;
    writeFileSync(gate, '');
    await waitFor(() => stepOf(h, 'work').state === 'running', 'the agent');
    expect(getStoredAutomationRun(h.store.db, RUN)!.run.workMs).toBe(20_000);
});

test('usage is incomplete after a turn that a restart cut off', async () => {
    let isWorking = false;
    const before = await harness(async function* (turn: Turn) {
        yield session(turn);
        isWorking = true;
        await latch().wait(turn.options.signal);
    });
    await start(before, [{ agent: 'work', do: 'Work' }]);
    await waitFor(() => isWorking, 'the turn');
    await before.stop();
    const after = await harness(
        async function* (turn: Turn) {
            yield session(turn);
            yield { type: 'usage', inputTokens: 10, outputTokens: 1, costUsd: 0.1 };
            yield* close(turn);
        },
        {},
        before
    );
    await ends(after, 'succeeded');
    const report = after.daemon.services.automations.report(RUN)!;
    expect(report.steps[0]!).toMatchObject({ attempts: 1, usage: { inputTokens: 10, incomplete: true } });
    expect(report.usage).toMatchObject({ incomplete: true });
});

describe('a handled failure of a step that goes on in a thread', () => {
    const flow = (gate: string): AutomationFlowItem[] => [
        { agent: 'lead', do: 'Lead' },
        { agent: 'part', thread_of: 'lead', do: 'Look' },
        { agent: 'more', continue: 'part', do: 'Look again' },
        { agent: 'close', continue: 'lead', do: 'Close' },
        { script: 'last', run: `[ -f "${gate}" ]`, if_fails: 'stop' },
    ];
    const script: Script = async function* (turn: Turn) {
        yield session(turn);
        if (turn.options.prompt.includes('"more"')) throw new EngineFailure('broken');
        if (turn.options.prompt.includes('"part"')) return yield* say('Looked');
        yield* close(turn);
    };

    test('does not fail the run again by Retry', async () => {
        const gate = join(tempDir('restart-more'), 'go');
        const h = await harness(script);
        await start(h, flow(gate));
        await ends(h, 'failed');
        expect(runOf(h).error).toContain('"last"');
        writeFileSync(gate, '');
        await h.daemon.services.automations.retry(RUN);
        await ends(h, 'succeeded');
        expect(stepOf(h, 'more')).toMatchObject({ state: 'failed', attempts: 3 });
    });
});

test('an answer that breaks off does not close a thread that waits for its helper', async () => {
    const [isHelped, isBroken] = [latch(), latch()];
    let reviewer = '';
    const h = await harness(async function* (turn: Turn) {
        yield session(turn);
        const { prompt, signal } = turn.options;
        if (prompt.includes('How far')) {
            isHelped.release();
            await isBroken.wait(signal);
            throw new EngineFailure('broken');
        }
        if (prompt.includes('Search')) {
            await isHelped.wait(signal);
            return yield* say('GOLD');
        }
        if (prompt.includes('GOLD')) return yield* say('FOUND GOLD');
        if (prompt.includes('step "review"') && !prompt.includes('again')) {
            yield* turn.call('thread_spawn', { prompt: 'Search', title: 'Helper' });
            return yield* say('I wait for my helper');
        }
        if (reviewer && !prompt.includes('step "lead"')) return yield* say('I still wait');
        yield* close(turn);
    });
    h.daemon.services.automations.subscribe(({ run }) => {
        reviewer = run.steps.find(({ stepId }) => stepId === 'review')?.chatId ?? reviewer;
    });
    await start(h, [
        { agent: 'lead', do: 'Lead' },
        { agent: 'review', thread_of: 'lead', do: 'Look' },
    ]);
    const statusOf = (chatId: string) => getRun(h.store.db, getChat(h.store.db, chatId)!.orchestratorRunId!)!.status;
    await waitFor(() => reviewer !== '' && statusOf(reviewer) === 'succeeded', 'the thread to wait for its helper');
    h.ok('chat.send', { chatId: reviewer, text: 'How far?' });
    await waitFor(() => {
        const [helper] = listChildChats(h.store.db, reviewer);
        return helper !== undefined && statusOf(helper.id) === 'succeeded';
    }, 'the helper to end');
    isBroken.release();
    await ends(h, 'succeeded');
    expect(stepOf(h, 'review').result).toContain('FOUND GOLD');
});

test('a thread that failed for good leaves the step of another lane and the thread of a person at work', async () => {
    const [isOver, isGone] = [latch(), latch()];
    let isPersonal = false;
    let isOther = false;
    const gate = join(tempDir('restart-others'), 'go');
    const h = await harness(async function* (turn: Turn) {
        yield session(turn);
        const { prompt, signal } = turn.options;
        if (prompt.includes('Please dig')) {
            yield* turn.call('thread_spawn', { prompt: 'Dig for me', title: 'Digger' });
            return yield* say('It digs');
        }
        if (prompt.includes('Dig for me')) {
            isPersonal = true;
            await isGone.wait(signal);
            return yield* say('Dug');
        }
        if (prompt.includes('"other"')) {
            isOther = true;
            await isOver.wait(signal);
            return yield* say('Other is done');
        }
        if (prompt.includes('"more"')) {
            await waitFor(() => isOther, 'the other lane');
            throw new EngineFailure('broken');
        }
        if (prompt.includes('"part"')) return yield* say('Looked');
        yield* close(turn);
    });
    await start(h, [
        { agent: 'lead', do: 'Lead' },
        { agent: 'part', thread_of: 'lead', do: 'Look' },
        { script: 'gate', run: waitsFor(gate) },
        {
            parallel: [
                { agent: 'other', thread_of: 'part', do: 'Other' },
                { agent: 'more', continue: 'part', do: 'More' },
            ],
        },
        { agent: 'close', continue: 'lead', do: 'Close' },
    ]);
    await waitFor(() => stepOf(h, 'gate').state === 'running', 'the script');
    const part = stepOf(h, 'part').chatId!;
    h.ok('chat.send', { chatId: part, text: 'Please dig' });
    await waitFor(() => isPersonal, 'the thread of the person');
    writeFileSync(gate, '');
    await waitFor(() => stepOf(h, 'more').state === 'failed', 'the failure');
    const digger = listChildChats(h.store.db, part).find(({ title }) => title === 'Digger')!;
    expect(getRun(h.store.db, digger.orchestratorRunId!)!.status).toBe('running');
    isOver.release();
    await ends(h, 'succeeded');
    expect(stepOf(h, 'other').result).toBe('Other is done');
    // The run does not wait for what the person asked for either.
    expect(getRun(h.store.db, digger.orchestratorRunId!)!.status).toBe('running');
    isGone.release();
});

test('a failure counts as told when the told step stands before it in the document', async () => {
    const gate = join(tempDir('restart-order'), 'go');
    const h = await harness(async function* (turn: Turn) {
        yield session(turn);
        if (turn.options.prompt.includes('"review"')) throw new EngineFailure('broken');
        yield* close(turn);
    });
    await start(h, [
        { agent: 'lead', do: 'Lead' },
        {
            parallel: [
                [
                    { script: 'gate', run: waitsFor(gate) },
                    { agent: 'close', continue: 'lead', do: 'Close' },
                ],
                { agent: 'review', thread_of: 'lead', do: 'Look' },
            ],
        },
    ]);
    await waitFor(() => stepOf(h, 'review').state === 'failed', 'the thread to fail');
    writeFileSync(gate, '');
    await ends(h, 'succeeded');
});

test('a clean stop of the daemon ends a script that ignores SIGTERM', async () => {
    const ready = join(tempDir('restart-stubborn'), 'ready');
    const h = await harness(say.bind(undefined, 'unused'));
    await start(h, [
        { script: 'stubborn', run: `trap '' TERM; : > "${ready}"; for i in $(seq 80); do sleep 0.1; done` },
    ]);
    await waitFor(() => existsSync(ready), 'the script');
    const began = Date.now();
    await h.stop();
    expect(Date.now() - began).toBeLessThan(5_000);
});

test('a run keeps why it failed when the daemon ends while it stops', async () => {
    const [isAborted, isGone] = [latch(), latch()];
    const script: Script = async function* (turn: Turn) {
        yield session(turn);
        turn.options.signal.addEventListener('abort', () => isAborted.release(), { once: true });
        await isGone.wait(new AbortController().signal);
        yield { type: 'done' };
    };
    const before = await harness(script);
    const gate = join(tempDir('restart-stopping'), 'go');
    await start(before, [
        {
            parallel: [
                { agent: 'work', do: 'Work' },
                { script: 'check', run: `${waitsFor(gate)}; exit 3`, if_fails: 'stop' },
            ],
        },
    ]);
    await waitFor(() => stepOf(before, 'work').state === 'running', 'the agent');
    writeFileSync(gate, '');
    await isAborted.wait(new AbortController().signal);
    expect(runOf(before).state).toBe('stopping');
    const stopped = before.stop();
    isGone.release();
    await stopped;
    const after = await harness(script, {}, before);
    await ends(after, 'failed');
    expect(runOf(after).error).toBe('Script "check" exited with code 3');
});
