import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type AutomationDocument, isTerminalRunStatus } from '@clowdy/protocol';

import { getChat } from '../src/db/chats';
import { listItems, listOpenQuestions } from '../src/db/items';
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
    testConfig,
    waitFor,
} from './helpers';

import type { Harness, Script, Turn } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

const FAST_AUTO = { retryDelayMs: 10, reminderSettleMs: 10 };

describe('automation cancel, overlap, idempotency, retry and restart recovery', () => {
    test('repeated start with the same run ID is idempotent and never starts twice', async () => {
        let starts = 0;
        const gate = latch();
        const engine = new ScriptEngine(async function* (turn: Turn) {
            starts += 1;
            yield { type: 'session', sessionId: `s-${turn.number}` };
            await gate.wait(turn.options.signal);
            yield* turn.call('automation_done', { result: 'Once only' });
            yield { type: 'done', result: 'Once only' };
        });
        const h = await startHarness({}, { engines: scriptEngines(engine), automations: FAST_AUTO });
        harnesses.push(h);
        const project = h.openRepo();

        const doc: AutomationDocument = {
            name: 'Idempotent',
            triggers: [{ type: 'manual' }],
            where: { checkout: 'existing' },
            flow: [{ agent: 'lead', do: 'Run once' }],
        };

        const [first, second] = await Promise.all([
            h.daemon.services.automations.start({
                runId: 'atr_same_id',
                projectId: project.id,
                document: doc,
                trigger: { type: 'manual', firedAt: 1000 },
            }),
            h.daemon.services.automations.start({
                runId: 'atr_same_id',
                projectId: project.id,
                document: doc,
                trigger: { type: 'manual', firedAt: 2000 },
            }),
        ]);
        expect(first.id).toBe('atr_same_id');
        expect(second.id).toBe('atr_same_id');

        gate.release();
        await waitFor(
            () => h.daemon.services.automations.getRun('atr_same_id')?.state === 'succeeded',
            'idempotent run to finish'
        );
        expect(starts).toBe(1);
    });

    test('cancels every kind of step cleanly: root agent, thread, script, and waiting_user', async () => {
        const rootHold = latch();
        const threadHold = latch();
        const engine = new ScriptEngine(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            if (turn.options.prompt.includes('Hold root')) {
                await rootHold.wait(turn.options.signal);
            } else if (turn.options.prompt.includes('Finish lead')) {
                yield* turn.call('automation_done', { result: 'Lead done' });
            } else if (turn.options.prompt.includes('Hold thread')) {
                await threadHold.wait(turn.options.signal);
            } else if (turn.options.prompt.includes('Ask forever')) {
                yield* turn.call('ask_user', {
                    questions: [{ id: 'q', prompt: 'Wait?', options: [{ id: 'y', label: 'Yes' }] }],
                });
            }
            yield { type: 'done' };
        });
        const h = await startHarness({}, { engines: scriptEngines(engine), automations: FAST_AUTO });
        harnesses.push(h);
        const project = h.openRepo();

        // 1. Cancel running root agent.
        await h.daemon.services.automations.start({
            runId: 'atr_can_root',
            projectId: project.id,
            document: {
                name: 'Cancel Root',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [{ agent: 'lead', do: 'Hold root' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => Boolean(h.daemon.services.automations.getRun('atr_can_root')?.steps[0]?.chatId),
            'root started'
        );
        const cancelledRoot = await h.daemon.services.automations.cancel('atr_can_root', 'Stop root');
        expect(cancelledRoot.state).toBe('cancelled');
        const rootChat = getChat(h.store.db, cancelledRoot.steps[0]!.chatId!)!;
        expect(isTerminalRunStatus(getRun(h.store.db, rootChat.orchestratorRunId!)!.status)).toBe(true);

        // 2. Cancel running thread.
        await h.daemon.services.automations.start({
            runId: 'atr_can_thread',
            projectId: project.id,
            document: {
                name: 'Cancel Thread',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    { agent: 'lead', do: 'Finish lead' },
                    { agent: 'rev', thread_of: 'lead', do: 'Hold thread' },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => h.daemon.services.automations.getRun('atr_can_thread')?.steps[1]?.state === 'running',
            'thread running'
        );
        const cancelledThread = await h.daemon.services.automations.cancel('atr_can_thread', 'Stop thread');
        expect(cancelledThread.state).toBe('cancelled');
        expect(cancelledThread.steps[1]!.state).toBe('cancelled');

        // 3. Cancel running script.
        await h.daemon.services.automations.start({
            runId: 'atr_can_script',
            projectId: project.id,
            document: {
                name: 'Cancel Script',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [{ script: 'sleeper', run: 'sleep 30', if_fails: 'stop' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => h.daemon.services.automations.getRun('atr_can_script')?.steps[0]?.state === 'running',
            'script running'
        );
        const cancelledScript = await h.daemon.services.automations.cancel('atr_can_script', 'Stop script');
        expect(cancelledScript.state).toBe('cancelled');
        expect(cancelledScript.steps[0]!.state).toBe('cancelled');

        // 4. Cancel waiting_user.
        await h.daemon.services.automations.start({
            runId: 'atr_can_wait',
            projectId: project.id,
            document: {
                name: 'Cancel Wait',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                work: { ask: true },
                flow: [{ agent: 'lead', do: 'Ask forever' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => h.daemon.services.automations.getRun('atr_can_wait')?.state === 'waiting_user',
            'run waiting for user'
        );
        const cancelledWait = await h.daemon.services.automations.cancel('atr_can_wait', 'Stop wait');
        expect(cancelledWait.state).toBe('cancelled');
    });

    test('retry continues the same failed run from the failed step with snapshot, worktree, chats and earlier results', async () => {
        const marker = join(tempDir('retry-flag'), 'allow.txt');
        let leadRuns = 0;
        const engine = new ScriptEngine(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            if (turn.options.prompt.includes('First step')) {
                leadRuns += 1;
                yield* turn.call('automation_done', { result: 'Step 1 kept' });
            } else if (turn.options.prompt.includes('Final step')) {
                expect(turn.options.prompt).toContain('Step 1 kept');
                yield* turn.call('automation_done', { result: 'Final after retry' });
            }
            yield { type: 'done' };
        });
        const h = await startHarness({}, { engines: scriptEngines(engine), automations: FAST_AUTO });
        harnesses.push(h);
        const project = h.openRepo();

        await h.daemon.services.automations.start({
            runId: 'atr_retry_1',
            projectId: project.id,
            document: {
                name: 'Retry Flow',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'new worktree' },
                flow: [
                    { agent: 'lead', do: 'First step' },
                    { script: 'gate', run: `test -f "${marker}"`, if_fails: 'stop' },
                    { agent: 'finish', continue: 'lead', do: 'Final step' },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });

        await waitFor(
            () => h.daemon.services.automations.getRun('atr_retry_1')?.state === 'failed',
            'initial run to fail'
        );
        const beforeRetry = h.daemon.services.automations.getRun('atr_retry_1')!;
        expect(leadRuns).toBe(1);
        expect(beforeRetry.steps[0]!.state).toBe('succeeded');
        expect(beforeRetry.steps[1]!.state).toBe('failed');
        expect(beforeRetry.steps[2]!.state).toBe('skipped');

        // Make the gate pass and retry the same run!
        writeFileSync(marker, 'ok', 'utf8');
        await h.daemon.services.automations.retry('atr_retry_1');

        await waitFor(
            () => h.daemon.services.automations.getRun('atr_retry_1')?.state === 'succeeded',
            'retried run to succeed'
        );
        const afterRetry = h.daemon.services.automations.getRun('atr_retry_1')!;
        expect(leadRuns).toBe(1); // Step 1 was NOT re-run!
        expect(afterRetry.worktreePath).toBe(beforeRetry.worktreePath);
        expect(afterRetry.steps[2]!.chatId).toBe(beforeRetry.steps[0]!.chatId);
        expect(afterRetry.result).toBe('Final after retry');
    });

    test('same-chat overlap cancels the previous run until stopped, continues its chat and worktree, and creates a new one if archived', async () => {
        const holdFirst = latch();
        const engine = new ScriptEngine(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            if (turn.options.prompt.includes('First run work')) {
                await holdFirst.wait(turn.options.signal);
            } else if (turn.options.prompt.includes('Second run work')) {
                yield* turn.call('automation_done', { result: 'Second run done' });
            } else if (turn.options.prompt.includes('Third run work')) {
                yield* turn.call('automation_done', { result: 'Third run fresh' });
            }
            yield { type: 'done' };
        });
        const h = await startHarness({}, { engines: scriptEngines(engine), automations: FAST_AUTO });
        harnesses.push(h);
        const project = h.openRepo();

        const doc = (prompt: string): AutomationDocument => ({
            name: 'Upkeep',
            triggers: [{ type: 'manual' }],
            where: { checkout: 'new worktree', chat: 'same' },
            flow: [{ agent: 'lead', do: prompt }],
        });

        await h.daemon.services.automations.start({
            runId: 'atr_same_1',
            projectId: project.id,
            document: doc('First run work'),
            trigger: { type: 'manual', firedAt: 1000 },
        });
        await waitFor(
            () => Boolean(h.daemon.services.automations.getRun('atr_same_1')?.rootChatId),
            'first same-chat run to start'
        );
        const run1ChatId = h.daemon.services.automations.getRun('atr_same_1')!.rootChatId!;
        const run1Worktree = h.daemon.services.automations.getRun('atr_same_1')!.worktreePath!;

        // Start Run 2 for the same subject while Run 1 is still active!
        await h.daemon.services.automations.start({
            runId: 'atr_same_2',
            projectId: project.id,
            document: doc('Second run work'),
            trigger: { type: 'manual', firedAt: 2000 },
        });

        await waitFor(
            () => h.daemon.services.automations.getRun('atr_same_2')?.state === 'succeeded',
            'second same-chat run to supersede and finish'
        );
        expect(h.daemon.services.automations.getRun('atr_same_1')!.state).toBe('cancelled');
        const run2 = h.daemon.services.automations.getRun('atr_same_2')!;
        expect(run2.rootChatId).toBe(run1ChatId);
        expect(run2.worktreePath).toBe(run1Worktree);

        // Archive the shared chat -> Run 3 follows ordinary worktree rule (new chat & new worktree).
        h.ok('chat.setArchived', { chatId: run1ChatId, archived: true });
        await h.daemon.services.automations.start({
            runId: 'atr_same_3',
            projectId: project.id,
            document: doc('Third run work'),
            trigger: { type: 'manual', firedAt: 3000 },
        });
        await waitFor(
            () => h.daemon.services.automations.getRun('atr_same_3')?.state === 'succeeded',
            'third run after archive to finish'
        );
        const run3 = h.daemon.services.automations.getRun('atr_same_3')!;
        expect(run3.rootChatId).not.toBe(run1ChatId);
        expect(run3.worktreePath).not.toBe(run1Worktree);
    });

    test('recovers across daemon restart while a root agent is running', async () => {
        const hold = latch();
        const engine1 = new ScriptEngine(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s1-${turn.number}` };
            await hold.wait(turn.options.signal);
            yield { type: 'done' };
        });
        const h1 = await startHarness({}, { engines: scriptEngines(engine1), automations: FAST_AUTO });
        harnesses.push(h1);
        const project = h1.openRepo();

        await h1.daemon.services.automations.start({
            runId: 'atr_rst_root',
            projectId: project.id,
            document: {
                name: 'Restart Root',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [{ agent: 'lead', do: 'Work across restart' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(() => {
            const chatId = h1.daemon.services.automations.getRun('atr_rst_root')?.steps[0]?.chatId;
            const runId = chatId ? getChat(h1.store.db, chatId)?.orchestratorRunId : undefined;
            return runId ? getRun(h1.store.db, runId)?.status === 'running' : false;
        }, 'root agent turn to be running before restart');
        const chatBefore = h1.daemon.services.automations.getRun('atr_rst_root')!.steps[0]!.chatId!;
        await h1.stop();

        const engine2 = new ScriptEngine(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s2-${turn.number}` };
            expect(turn.options.prompt).toContain('daemon restarted');
            yield* turn.call('automation_done', { result: 'Resumed and finished' });
            yield { type: 'done' };
        });
        const h2 = await restartHarness(h1, { engines: scriptEngines(engine2), automations: FAST_AUTO });
        harnesses.push(h2);

        await waitFor(
            () => h2.daemon.services.automations.getRun('atr_rst_root')?.state === 'succeeded',
            'root agent run to recover after restart'
        );
        const recovered = h2.daemon.services.automations.getRun('atr_rst_root')!;
        expect(recovered.steps[0]!.chatId).toBe(chatBefore);
        expect(recovered.result).toBe('Resumed and finished');
    });

    test('recovers across daemon restart while two parallel lanes are running (agent + script)', async () => {
        const hold = latch();
        const engine1 = new ScriptEngine(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s1-${turn.number}` };
            await hold.wait(turn.options.signal);
            yield { type: 'done' };
        });
        const h1 = await startHarness({}, { engines: scriptEngines(engine1), automations: FAST_AUTO });
        harnesses.push(h1);
        const project = h1.openRepo();
        const scriptFlag = join(tempDir('lane-script'), 'ready.txt');

        await h1.daemon.services.automations.start({
            runId: 'atr_rst_lanes',
            projectId: project.id,
            document: {
                name: 'Restart Lanes',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    {
                        parallel: [
                            { agent: 'lane-agent', do: 'Parallel agent work' },
                            {
                                script: 'lane-script',
                                run: `if [ -f "${scriptFlag}" ]; then echo "script recovered"; else sleep 30; fi`,
                                if_fails: 'stop',
                            },
                        ],
                    },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });

        await waitFor(() => {
            const run = h1.daemon.services.automations.getRun('atr_rst_lanes');
            return run?.steps[0]?.state === 'running' && run?.steps[1]?.state === 'running';
        }, 'both parallel lanes to be running before restart');

        writeFileSync(scriptFlag, 'go', 'utf8');
        await h1.stop();
        const engine2 = new ScriptEngine(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s2-${turn.number}` };
            yield* turn.call('automation_done', { result: 'Lane agent recovered' });
            yield { type: 'done' };
        });
        const h2 = await restartHarness(h1, { engines: scriptEngines(engine2), automations: FAST_AUTO });
        harnesses.push(h2);

        await waitFor(
            () => h2.daemon.services.automations.getRun('atr_rst_lanes')?.state === 'succeeded',
            'both parallel lanes to recover and succeed after restart'
        );
        const recovered = h2.daemon.services.automations.getRun('atr_rst_lanes')!;
        expect(recovered.steps.map(s => [s.stepId, s.state])).toEqual([
            ['lane-agent', 'succeeded'],
            ['lane-script', 'succeeded'],
        ]);
    });

    test('recovers across daemon restart while a thread report is on its way in thread_notices', async () => {
        // Long notice window so the thread finishes and its notice sits in `thread_notices` when daemon restarts!
        const engine1 = new ScriptEngine(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s1-${turn.number}` };
            if (turn.options.prompt.includes('Start lead')) {
                yield* turn.call('automation_done', { result: 'Lead done' });
            } else if (turn.options.prompt.includes('Quick review')) {
                yield { type: 'text', delta: 'Thread report payload', done: true };
                yield { type: 'done', result: 'Thread report payload' };
                return;
            }
            yield { type: 'done' };
        });
        const baseTimings = testConfig().timings;
        const h1 = await startHarness(
            { timings: { ...baseTimings, noticeWindowMs: 60_000 } },
            { engines: scriptEngines(engine1), automations: FAST_AUTO }
        );
        harnesses.push(h1);
        const project = h1.openRepo();

        await h1.daemon.services.automations.start({
            runId: 'atr_rst_notice',
            projectId: project.id,
            document: {
                name: 'Restart With Notice In Flight',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    { agent: 'lead', do: 'Start lead' },
                    { agent: 'rev', thread_of: 'lead', do: 'Quick review' },
                    { agent: 'close', continue: 'lead', do: 'Close after notice' },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });

        // Wait until thread has finished and its notice sits pending in `thread_notices`, BEFORE close starts!
        await waitFor(() => {
            const run = h1.daemon.services.automations.getRun('atr_rst_notice');
            const leadChatId = run?.steps[0]?.chatId;
            const revChatId = run?.steps[1]?.chatId;
            if (!leadChatId || !revChatId) return false;
            return Boolean(
                h1.store.db
                    .query('SELECT 1 FROM thread_notices WHERE parent_chat_id = ? AND thread_id = ?')
                    .get(leadChatId, revChatId)
            );
        }, 'thread notice to be pending in DB');
        expect(h1.daemon.services.automations.getRun('atr_rst_notice')!.steps[2]!.state).toBe('pending');

        // Restart daemon! notices.recover() flushes immediately, then close runs after notice!
        await h1.stop();
        const engine2 = new ScriptEngine(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s2-${turn.number}` };
            if (turn.options.prompt.includes('Close after notice')) {
                yield* turn.call('automation_done', { result: 'Closed after recovered notice' });
            }
            yield { type: 'text', delta: 'ok', done: true };
            yield { type: 'done', result: 'ok' };
        });
        const h2 = await restartHarness(
            h1,
            { engines: scriptEngines(engine2), automations: FAST_AUTO },
            { timings: { ...baseTimings, noticeWindowMs: 10 } }
        );
        harnesses.push(h2);

        await waitFor(
            () => h2.daemon.services.automations.getRun('atr_rst_notice')?.state === 'succeeded',
            'run to deliver pending thread notice and finish after restart'
        );
        const run = h2.daemon.services.automations.getRun('atr_rst_notice')!;
        const leadRunId = getChat(h2.store.db, run.steps[0]!.chatId!)!.orchestratorRunId!;
        const items = listItems(h2.store.db, leadRunId, 0);
        const noticeIdx = items.findIndex(i => i.body.kind === 'user' && i.body.from?.kind === 'threadNotice');
        const closeIdx = items.findIndex(i => i.body.kind === 'user' && i.body.text.includes('Close after notice'));
        expect(noticeIdx).toBeGreaterThan(-1);
        expect(closeIdx).toBeGreaterThan(noticeIdx);
    });

    test('recovers across daemon restart while waiting_user (stopped without a result) and while script failed telling agent', async () => {
        // 1. Restart while waiting_user ("stopped without a result").
        const engine1 = new ScriptEngine(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s1-${turn.number}` };
            yield { type: 'text', delta: 'silent', done: true };
            yield { type: 'done', result: 'silent' };
        });
        const h1 = await startHarness({}, { engines: scriptEngines(engine1), automations: FAST_AUTO });
        harnesses.push(h1);
        const project = h1.openRepo();

        await h1.daemon.services.automations.start({
            runId: 'atr_rst_wait',
            projectId: project.id,
            document: {
                name: 'Restart Waiting',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [{ agent: 'lead', do: 'Silent step' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => h1.daemon.services.automations.getRun('atr_rst_wait')?.state === 'waiting_user',
            'run to enter waiting_user'
        );
        await h1.stop();

        const engine2 = new ScriptEngine(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s2-${turn.number}` };
            if (turn.options.prompt.includes('Go ahead')) {
                yield* turn.call('automation_done', { result: 'Done after restart wait' });
            }
            yield { type: 'done' };
        });
        const h2 = await restartHarness(h1, { engines: scriptEngines(engine2), automations: FAST_AUTO });
        harnesses.push(h2);

        const waiting = h2.daemon.services.automations.getRun('atr_rst_wait')!;
        expect(waiting.state).toBe('waiting_user');
        h2.ok('chat.send', { chatId: waiting.waitingChatId!, text: 'Go ahead' });
        await waitFor(
            () => h2.daemon.services.automations.getRun('atr_rst_wait')?.state === 'succeeded',
            'waiting run to resume and succeed after restart'
        );

        // 2. Restart while failed script is in telling_agent phase.
        const holdTell = latch();
        const engine3 = new ScriptEngine(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s3-${turn.number}` };
            if (turn.options.prompt.includes('Init lead')) {
                yield* turn.call('automation_done', { result: 'Ready' });
            } else if (turn.options.prompt.includes('failed with exit code 9')) {
                await holdTell.wait(turn.options.signal);
            }
            yield { type: 'done' };
        });
        const h3 = await startHarness({}, { engines: scriptEngines(engine3), automations: FAST_AUTO });
        harnesses.push(h3);
        const p3 = h3.openRepo();

        await h3.daemon.services.automations.start({
            runId: 'atr_rst_tell',
            projectId: p3.id,
            document: {
                name: 'Restart Telling Agent',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    { agent: 'lead', do: 'Init lead' },
                    { script: 'tests', run: 'exit 9', if_fails: { tell: 'lead' } },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(() => {
            const run = h3.daemon.services.automations.getRun('atr_rst_tell');
            return run?.steps[1]?.exitCode === 9 && run?.steps[1]?.chatId !== undefined;
        }, 'failed script to hand off to lead before restart');
        await h3.stop();

        const engine4 = new ScriptEngine(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s4-${turn.number}` };
            yield* turn.call('automation_done', { result: 'Fixed after restart' });
            yield { type: 'done' };
        });
        const h4 = await restartHarness(h3, { engines: scriptEngines(engine4), automations: FAST_AUTO });
        harnesses.push(h4);

        await waitFor(
            () => h4.daemon.services.automations.getRun('atr_rst_tell')?.state === 'succeeded',
            'telling_agent script step to recover after restart'
        );
        expect(h4.daemon.services.automations.getRun('atr_rst_tell')!.steps[1]!.result).toBe('Fixed after restart');
    });
});
