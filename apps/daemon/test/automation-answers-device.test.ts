import { afterAll, afterEach, describe, expect, test } from 'bun:test';

import { automationRuns } from '../src/backend/worker/automationRuns';
import { insertCloudAutomationRun } from '../src/db/automationCloudRuns';
import { getChat } from '../src/db/chats';
import { listItems } from '../src/db/items';
import { cleanTempDirs, restartHarness, ScriptEngine, scriptEngines, startHarness, waitFor } from './helpers';

import type {
    AutomationDocument,
    AutomationFlowItem,
    AutomationRunAnswer,
    AutomationRunAnswered,
    StreamItemBody,
} from '@clowdy/protocol';
import type { ActorContext } from '../src/actor';
import type { WorkerMembership } from '../src/backend/worker/store';
import type { Harness, Script } from './helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});
afterAll(cleanTempDirs);

const BOB = { userId: 'usr_bob', name: 'Bob' };
const RUN = 'atr_answers';
const way = {
    id: 'way',
    prompt: 'Which way?',
    options: [
        { id: 'left', label: 'Left' },
        { id: 'right', label: 'Right' },
    ],
};
const options = (script: Script) => ({
    engines: scriptEngines(new ScriptEngine(script)),
    automations: { retryDelayMs: 10, reminderSettleMs: 10, stopGraceMs: 50, stoppingPollMs: 20 },
});

/** Asks once, and tells what it heard. */
function asking(heard: string[], questions: object[] = [way]): Script {
    return async function* (turn) {
        yield { type: 'session', sessionId: `s-${turn.number}` };
        const { prompt } = turn.options;
        if (!prompt.includes('Ask me')) {
            heard.push(prompt);
            yield* turn.call('automation_done', { result: 'Went on' });
        } else {
            const tool = turn.options.tools.find(({ name }) => name === 'ask_user')!;
            heard.push(JSON.stringify(await tool.execute({ questions }, turn.options.signal)));
            yield* turn.call('automation_done', { result: 'Done' });
        }
        yield { type: 'done' };
    };
}

/** A run that a backend started on this device, and what that backend asks about it. */
async function cloudRun(script: Script, flow: AutomationFlowItem[] = [{ agent: 'work', do: 'Ask me' }]) {
    let h = await startHarness({}, options(script));
    harnesses.push(h);
    const project = h.openRepo();
    insertCloudAutomationRun(h.store.db, { runId: RUN, backendId: 'backend', spaceId: 'space' }, Date.now());
    await h.daemon.services.automations.start({
        runId: RUN,
        projectId: project.id,
        document: {
            name: 'Ask',
            triggers: [{ type: 'manual' }],
            where: { checkout: 'existing' },
            work: { ask: true },
            flow,
        } as AutomationDocument,
        trigger: { type: 'manual', firedAt: Date.now() },
    });
    const actor = { owner: undefined, automation: { spaceId: 'space' } } as unknown as ActorContext;
    const automations = () => h.daemon.services.automations;
    const report = () => automations().report(RUN)!;
    const question = () =>
        waitFor(() => report().wait?.question, 'the question', 10_000) as Promise<
            NonNullable<NonNullable<ReturnType<typeof report>['wait']>['question']>
        >;
    const answer = (more: Partial<AutomationRunAnswer> & { questionId: string }, backendId = 'backend') =>
        automationRuns(h.daemon.services)(
            'automation-run-answer',
            { answerId: 'ans_1', runId: RUN, answers: { q1: 'Left' }, by: BOB, ...more },
            { backendId } as WorkerMembership,
            actor,
            new AbortController().signal
        ) as Promise<AutomationRunAnswered>;
    const items = () =>
        report()
            .steps.flatMap(({ chatId }) => (chatId ? [getChat(h.store.db, chatId)!.orchestratorRunId!] : []))
            .flatMap(id => listItems(h.store.db, id, 0).map(({ body }) => body));
    const cards = () =>
        items().filter((body): body is Extract<StreamItemBody, { kind: 'question' }> => body.kind === 'question');
    const ends = (state = 'succeeded') =>
        waitFor(() => automations().getRun(RUN)?.state === state, `the run to be ${state}`, 10_000);
    return {
        get h() {
            return h;
        },
        automations,
        report,
        question,
        answer,
        cards,
        ends,
        restart: async (next: Script) => {
            await h.stop();
            h = await restartHarness(h, options(next));
            harnesses.push(h);
        },
    };
}

describe('an answer that Cloud brings', () => {
    test('goes on with the run once, under the name of the person', async () => {
        const heard: string[] = [];
        const c = await cloudRun(asking(heard));
        const question = await c.question();
        expect(question).toEqual({
            questionId: question.questionId,
            title: 'Which way?',
            questions: [{ id: 'q1', prompt: 'Which way?', options: ['Left', 'Right'] }],
        });
        const { questionId } = question;
        const first = await c.answer({ questionId, note: 'Slowly' });
        expect(first).toMatchObject({
            taken: true,
            report: { answered: [{ questionId, answerId: 'ans_1', by: BOB }] },
        });
        expect(first.report!.wait).toBeUndefined();
        // Cloud lost the reply and sends it again.
        expect(await c.answer({ questionId, note: 'Slowly' })).toMatchObject({ taken: true });
        expect(await c.answer({ questionId, answerId: 'ans_2' })).toMatchObject({
            taken: false,
            later: false,
            reason: 'answered',
        });
        await c.ends();
        expect(await c.answer({ questionId })).toMatchObject({ taken: true });
        expect(heard).toHaveLength(1);
        expect(heard[0]).toContain('Left');
        expect(heard[0]).toContain('Slowly');
        expect(c.cards()).toHaveLength(1);
    });

    test('loses to one in the chat, and the chat to one from Cloud', async () => {
        const c = await cloudRun(asking([]));
        const { questionId } = await c.question();
        const runId = getChat(c.h.store.db, c.report().steps[0]!.chatId!)!.orchestratorRunId!;
        c.h.ok('run.answer', { runId, questionId, answer: 'Right' });
        expect(await c.answer({ questionId })).toMatchObject({ taken: false, later: false, reason: 'answered' });
        expect(c.report().answered).toEqual([{ questionId, at: expect.any(Number) }]);
        await c.ends();

        const other = await cloudRun(asking([]));
        const second = await other.question();
        expect(await other.answer({ questionId: second.questionId })).toMatchObject({ taken: true });
        const agentRun = getChat(other.h.store.db, other.report().steps[0]!.chatId!)!.orchestratorRunId!;
        expect(() =>
            other.h.ok('run.answer', { runId: agentRun, questionId: second.questionId, answer: 'Right' })
        ).toThrow();
        await other.ends();
        expect(other.cards()[0]!.answer).toBe('Left');
    });

    test('is refused for another backend, an unknown question, missing words and a cancelled run', async () => {
        const c = await cloudRun(asking([], [way, { ...way, id: 'again', multiSelect: true, description: 'Again' }]));
        const question = await c.question();
        expect(question.questions[1]).toMatchObject({ id: 'q2', multiSelect: true, description: 'Again' });
        const { questionId } = question;
        const no = (reason: string) => ({ taken: false, later: false, reason });
        const words = { answers: { q1: 'Left', q2: 'Right' } };
        expect(await c.answer({ questionId, ...words }, 'other')).toEqual(no('not_found') as never);
        expect(await c.answer({ questionId: 'qst_other', ...words })).toMatchObject(no('closed'));
        expect(await c.answer({ questionId })).toMatchObject(no('invalid'));
        expect(await c.answer({ questionId, answers: { q1: 'Left', q2: ' ' } })).toMatchObject(no('invalid'));
        // The agent has not stopped yet, and its card is still open.
        const cancelling = c.automations().cancel(RUN);
        expect(await c.answer({ questionId, ...words })).toMatchObject(no('closed'));
        await cancelling;
        expect(await c.answer({ questionId, ...words })).toMatchObject(no('closed'));
        expect(c.report().answered).toBeUndefined();
    });

    test('is for the lane that asks while another works', async () => {
        const c = await cloudRun(asking([]), [
            {
                parallel: [
                    { script: 'build', run: 'sleep 2' },
                    { agent: 'work', do: 'Ask me' },
                ],
            } as never,
        ]);
        const { questionId } = await c.question();
        expect(c.report()).toMatchObject({ state: 'running', wait: { stepId: 'work' } });
        const since = c.report().wait!.since;
        await Bun.sleep(50);
        expect(c.report().wait!.since).toBe(since);
        expect(await c.answer({ questionId })).toMatchObject({ taken: true });
        expect(c.report().wait).toBeUndefined();
        await c.ends();
    });
});

describe('a restart of the device', () => {
    test('keeps the question, and takes its answer after it', async () => {
        const c = await cloudRun(asking([]));
        const before = await c.question();
        const heard: string[] = [];
        await c.restart(asking(heard));
        expect(await c.question()).toEqual(before);
        expect(c.report().state).toBe('waiting_user');
        await Bun.sleep(100);
        expect(heard).toEqual([]);
        expect(await c.answer({ questionId: before.questionId })).toMatchObject({ taken: true });
        await c.ends();
        expect(heard).toHaveLength(1);
        expect(heard[0]).toContain('Left');
        expect(c.report().answered).toMatchObject([{ by: BOB }]);
        expect(c.cards()).toHaveLength(1);
    });

    test('right after an answer gives it to the agent, which had no time to read it, and Cloud can ask again', async () => {
        const c = await cloudRun(async function* (turn) {
            yield { type: 'session', sessionId: 's-1' };
            const tool = turn.options.tools.find(({ name }) => name === 'ask_user')!;
            await tool.execute({ questions: [way] }, turn.options.signal);
            await new Promise((_, reject) =>
                turn.options.signal.addEventListener('abort', () => reject(new Error('Stopped')))
            );
        });
        const { questionId } = await c.question();
        expect(await c.answer({ questionId })).toMatchObject({ taken: true });
        const heard: string[] = [];
        await c.restart(asking(heard));
        expect(await c.answer({ questionId })).toMatchObject({ taken: true });
        await c.ends();
        expect(heard).toHaveLength(1);
        expect(heard[0]).toContain("The user's answer: Left");
    });
});
