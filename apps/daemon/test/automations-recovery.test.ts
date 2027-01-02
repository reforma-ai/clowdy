import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type AutomationDocument, isTerminalRunStatus } from '@clowdy/protocol';

import { SCRIPT_RESTART_INTERRUPTED_REASON } from '../src/automations/service';
import { getStoredAutomationRun, updateAutomationRun } from '../src/db/automationRuns';
import { getChat } from '../src/db/chats';
import { openDatabase } from '../src/db/connection';
import { listItems, listOpenQuestions } from '../src/db/items';
import { getRun } from '../src/db/runs';
import { EngineFailure } from '../src/errors';
import { describeProcess, isAlive } from '../src/runs/processes';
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

    test('restart while parallel lanes run never reruns the script silently, applies if_fails, and requires explicit retry', async () => {
        const hold = latch();
        const engine1 = new ScriptEngine(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s1-${turn.number}` };
            await hold.wait(turn.options.signal);
            yield { type: 'done' };
        });
        const h1 = await startHarness({}, { engines: scriptEngines(engine1), automations: FAST_AUTO });
        harnesses.push(h1);
        const project = h1.openRepo();
        const dir = tempDir('lane-script-no-rerun');
        const countFile = join(dir, 'runs.txt');
        const scriptFlag = join(dir, 'ready.txt');

        await h1.daemon.services.automations.start({
            runId: 'atr_rst_lanes',
            projectId: project.id,
            document: {
                name: 'Restart Lanes No Silent Rerun',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    {
                        parallel: [
                            { agent: 'lane-agent', do: 'Parallel agent work' },
                            {
                                script: 'lane-script',
                                run: `echo tick >> "${countFile}"; if [ -f "${scriptFlag}" ]; then echo "script retried"; else sleep 30; fi`,
                                if_fails: 'stop',
                            },
                        ],
                    },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });

        await waitFor(
            () => existsSync(countFile) && readFileSync(countFile, 'utf8').trim().split('\n').length === 1,
            'script lane to execute once before restart'
        );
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

        // Restarted script MUST fail with the interrupted reason and MUST NOT silently execute a second time!
        await waitFor(
            () => h2.daemon.services.automations.getRun('atr_rst_lanes')?.state === 'failed',
            'interrupted script with if_fails: stop to fail run on restart'
        );
        const failed = h2.daemon.services.automations.getRun('atr_rst_lanes')!;
        expect(failed.steps[1]!.state).toBe('failed');
        expect(failed.steps[1]!.error).toContain(SCRIPT_RESTART_INTERRUPTED_REASON);
        expect(readFileSync(countFile, 'utf8').trim().split('\n')).toHaveLength(1);

        // Explicit retry runs the script again and completes the run!
        await h2.daemon.services.automations.retry('atr_rst_lanes');
        await waitFor(
            () => h2.daemon.services.automations.getRun('atr_rst_lanes')?.state === 'succeeded',
            'explicit retry to complete run'
        );
        expect(readFileSync(countFile, 'utf8').trim().split('\n')).toHaveLength(2);
    });

    test('restart-interrupted script with if_fails tell hands off to agent without rerunning, kills real survivor, and never kills a reused PID', async () => {
        if (process.platform === 'win32') return;

        // 1. Spawn two detached background processes:
        //    - `survivor`: recorded with its real OS start time -> MUST be killed on recovery.
        //    - `unrelated`: recorded with a mismatched start time (simulating reused PID) -> MUST stay alive!
        const survivor = spawn('/bin/sh', ['-c', 'sleep 60'], { detached: true, stdio: 'ignore' });
        const unrelated = spawn('/bin/sh', ['-c', 'sleep 60'], { detached: true, stdio: 'ignore' });
        const survivorRef = describeProcess({ pid: survivor.pid!, pgid: survivor.pid!, startedAt: Date.now() });
        const unrelatedRef = { pid: unrelated.pid!, pgid: unrelated.pid!, startedAt: Date.now() - 600_000 };

        try {
            const countFile = join(tempDir('script-tell-rst'), 'runs.txt');
            const holdScript = latch();
            const engine1 = new ScriptEngine(async function* (turn: Turn) {
                yield { type: 'session', sessionId: `s1-${turn.number}` };
                if (turn.options.prompt.includes('Lead seed')) {
                    yield* turn.call('automation_done', { result: 'Lead ready' });
                } else {
                    await holdScript.wait(turn.options.signal);
                }
                yield { type: 'done' };
            });
            const h1 = await startHarness({}, { engines: scriptEngines(engine1), automations: FAST_AUTO });
            harnesses.push(h1);
            const project = h1.openRepo();

            // Run A: interrupted script with `if_fails: { tell: lead }` and a real surviving process.
            await h1.daemon.services.automations.start({
                runId: 'atr_rst_script_tell',
                projectId: project.id,
                document: {
                    name: 'Restart Script Tell',
                    triggers: [{ type: 'manual' }],
                    where: { checkout: 'existing' },
                    flow: [
                        { agent: 'lead', do: 'Lead seed' },
                        {
                            script: 'migrate',
                            run: `echo ran >> "${countFile}"; sleep 30`,
                            if_fails: { tell: 'lead' },
                        },
                    ],
                },
                trigger: { type: 'manual', firedAt: Date.now() },
            });
            await waitFor(
                () => existsSync(countFile) && readFileSync(countFile, 'utf8').trim().split('\n').length === 1,
                'migrate script to run once'
            );

            // Run B: interrupted script with a mismatched start time (reused PID simulation).
            await h1.daemon.services.automations.start({
                runId: 'atr_rst_reused_pid',
                projectId: project.id,
                document: {
                    name: 'Reused PID Safety',
                    triggers: [{ type: 'manual' }],
                    where: { checkout: 'existing' },
                    flow: [{ script: 'deploy', run: 'sleep 30', if_fails: 'stop' }],
                },
                trigger: { type: 'manual', firedAt: Date.now() },
            });
            await waitFor(
                () => h1.daemon.services.automations.getRun('atr_rst_reused_pid')?.steps[0]?.state === 'running',
                'deploy script running'
            );

            await h1.stop();

            // Simulate abrupt daemon crash leaving the surviving process records in DB before restart.
            const offlineDb = openDatabase(join(h1.config.dataDir, 'clowdy.db'));
            try {
                const storedA = getStoredAutomationRun(offlineDb, 'atr_rst_script_tell')!;
                storedA.runtimeState.activeSteps.migrate!.process = survivorRef;
                updateAutomationRun(offlineDb, storedA);

                const storedB = getStoredAutomationRun(offlineDb, 'atr_rst_reused_pid')!;
                storedB.runtimeState.activeSteps.deploy!.process = unrelatedRef;
                updateAutomationRun(offlineDb, storedB);
            } finally {
                offlineDb.close();
            }

            let agentSawInterruptedReason = false;
            const engine2 = new ScriptEngine(async function* (turn: Turn) {
                yield { type: 'session', sessionId: `s2-${turn.number}` };
                if (turn.options.prompt.includes(SCRIPT_RESTART_INTERRUPTED_REASON)) {
                    agentSawInterruptedReason = true;
                    yield* turn.call('automation_done', { result: 'Verified partial work and resolved' });
                }
                yield { type: 'done' };
            });
            const h2 = await restartHarness(h1, { engines: scriptEngines(engine2), automations: FAST_AUTO });
            harnesses.push(h2);

            await waitFor(
                () => h2.daemon.services.automations.getRun('atr_rst_script_tell')?.state === 'succeeded',
                'tell agent to handle interrupted script and complete'
            );
            await waitFor(
                () => h2.daemon.services.automations.getRun('atr_rst_reused_pid')?.state === 'failed',
                'reused pid run to fail safely'
            );

            expect(agentSawInterruptedReason).toBe(true);
            // Script NEVER reran!
            expect(readFileSync(countFile, 'utf8').trim().split('\n')).toHaveLength(1);
            // Real survivor was killed; unrelated process with mismatched start time is STILL alive!
            expect(isAlive(survivor.pid!)).toBe(false);
            expect(isAlive(unrelated.pid!)).toBe(true);
        } finally {
            try {
                if (survivor.pid) process.kill(-survivor.pid, 'SIGKILL');
            } catch {}
            try {
                if (unrelated.pid) process.kill(-unrelated.pid, 'SIGKILL');
            } catch {}
        }
    });

    test('recovers across daemon restart while an agent-spawned thread report is on its way in thread_notices', async () => {
        // Long notice window so the agent-spawned thread finishes and its notice sits in `thread_notices` when daemon restarts!
        const engine1 = new ScriptEngine(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s1-${turn.number}` };
            if (turn.options.prompt.includes('Start lead')) {
                yield* turn.call('thread_spawn', { title: 'Own Reviewer', prompt: 'Quick review' });
                yield { type: 'done', result: 'spawned' };
                return;
            }
            if (turn.options.prompt.includes('Quick review')) {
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
                    { agent: 'close', continue: 'lead', do: 'Close after notice' },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });

        // Wait until the agent-spawned thread finishes and its notice sits pending in `thread_notices`!
        await waitFor(() => {
            const run = h1.daemon.services.automations.getRun('atr_rst_notice');
            const leadChatId = run?.steps[0]?.chatId;
            if (!leadChatId) return false;
            return Boolean(h1.store.db.query('SELECT 1 FROM thread_notices WHERE parent_chat_id = ?').get(leadChatId));
        }, 'thread notice to be pending in DB');
        expect(h1.daemon.services.automations.getRun('atr_rst_notice')!.steps[1]!.state).toBe('pending');

        // Restart daemon! notices.recover() flushes immediately, waking lead to close step 0, then close runs!
        await h1.stop();
        const engine2 = new ScriptEngine(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s2-${turn.number}` };
            if (turn.options.prompt.includes('Own Reviewer')) {
                yield* turn.call('automation_done', { result: 'Handled recovered notice' });
            } else if (turn.options.prompt.includes('Close after notice')) {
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

    test('recovery finishes persisted cancel, pendingStop, and timeout intentions first and starts no new step', async () => {
        const scriptRan = join(tempDir('no-start-after-cancel'), 'ran.txt');
        const hold = latch();
        const engine1 = new ScriptEngine(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s1-${turn.number}` };
            await hold.wait(turn.options.signal);
            yield { type: 'done' };
        });
        const h1 = await startHarness({}, { engines: scriptEngines(engine1), automations: FAST_AUTO });
        harnesses.push(h1);
        const project = h1.openRepo();

        // Seed 3 runs in DB while active, stop daemon, then stamp persisted intentions simulating crash before teardown.
        await h1.daemon.services.automations.start({
            runId: 'atr_intent_cancel',
            projectId: project.id,
            document: {
                name: 'Intent Cancel',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    { agent: 'a1', do: 'Should cancel' },
                    { script: 's_never', run: `echo ran > "${scriptRan}"`, if_fails: 'stop' },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await h1.daemon.services.automations.start({
            runId: 'atr_intent_stop',
            projectId: project.id,
            document: {
                name: 'Intent Stop',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    { agent: 'a1', do: 'Should stop' },
                    { script: 's_never2', run: `echo ran > "${scriptRan}"`, if_fails: 'stop' },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await h1.daemon.services.automations.start({
            runId: 'atr_intent_timeout',
            projectId: project.id,
            document: {
                name: 'Intent Timeout',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    { agent: 'a1', do: 'Should timeout' },
                    { script: 's_never3', run: `echo ran > "${scriptRan}"`, if_fails: 'stop' },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });

        await waitFor(
            () =>
                h1.daemon.services.automations.getRun('atr_intent_cancel')?.steps[0]?.state === 'running' &&
                h1.daemon.services.automations.getRun('atr_intent_stop')?.steps[0]?.state === 'running' &&
                h1.daemon.services.automations.getRun('atr_intent_timeout')?.steps[0]?.state === 'running',
            'all three seeded runs to start'
        );
        await h1.stop();

        // Stamp persisted intentions on the stopped DB (as if daemon crashed right after writing them).
        const offlineDb = openDatabase(join(h1.config.dataDir, 'clowdy.db'));
        try {
            const sCancel = getStoredAutomationRun(offlineDb, 'atr_intent_cancel')!;
            sCancel.run.cancelRequestedAt = Date.now();
            sCancel.runtimeState.cancelReason = 'Cancelled before restart';
            updateAutomationRun(offlineDb, sCancel);

            const sStop = getStoredAutomationRun(offlineDb, 'atr_intent_stop')!;
            sStop.runtimeState.pendingStop = {
                chatId: sStop.run.steps[0]!.chatId!,
                stepId: 'a1',
                reason: 'Stopped before restart',
                failed: false,
                requestedAt: Date.now(),
            };
            updateAutomationRun(offlineDb, sStop);

            const sTimeout = getStoredAutomationRun(offlineDb, 'atr_intent_timeout')!;
            sTimeout.runtimeState.timedOutReason = 'Automation run exceeded its work time limit';
            updateAutomationRun(offlineDb, sTimeout);
        } finally {
            offlineDb.close();
        }

        let turnsAfterRestart = 0;
        const engine2 = new ScriptEngine(async function* (turn: Turn) {
            turnsAfterRestart += 1;
            yield { type: 'session', sessionId: `s2-${turn.number}` };
            yield { type: 'done' };
        });
        const h2 = await restartHarness(h1, { engines: scriptEngines(engine2), automations: FAST_AUTO });
        harnesses.push(h2);

        await waitFor(
            () =>
                h2.daemon.services.automations.getRun('atr_intent_cancel')?.state === 'cancelled' &&
                h2.daemon.services.automations.getRun('atr_intent_stop')?.state === 'succeeded' &&
                h2.daemon.services.automations.getRun('atr_intent_timeout')?.state === 'failed',
            'all three persisted intentions to finish without starting work'
        );

        expect(turnsAfterRestart).toBe(0);
        expect(existsSync(scriptRan)).toBe(false);
        expect(h2.daemon.services.automations.getRun('atr_intent_cancel')!.error).toBe('Cancelled before restart');
        expect(h2.daemon.services.automations.getRun('atr_intent_stop')!.result).toBe('Stopped before restart');
        expect(h2.daemon.services.automations.getRun('atr_intent_timeout')!.error).toContain('work time limit');
    });

    test('stop wait keeps run in visible stopping state and blocks same-subject replacement until session unwind is confirmed', async () => {
        // Simulate a slow-unwinding session that ignores abort until `releaseSlowSession` is triggered!
        const releaseSlowSession = latch();
        let run2Started = false;

        const engine = new ScriptEngine(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            if (turn.options.prompt.includes('Slow session run 1')) {
                // Intentionally wait on `releaseSlowSession` without passing `turn.options.signal` so the session
                // stays live past `killGraceMs` while cancelling!
                await releaseSlowSession.wait();
                yield { type: 'done' };
                return;
            }
            if (turn.options.prompt.includes('Replacement run 2')) {
                run2Started = true;
                yield* turn.call('automation_done', { result: 'Run 2 succeeded after confirmed stop' });
            }
            yield { type: 'done' };
        });

        const baseTimings = testConfig().timings;
        const h = await startHarness(
            { timings: { ...baseTimings, killGraceMs: 50 } },
            { engines: scriptEngines(engine), automations: FAST_AUTO }
        );
        harnesses.push(h);
        const project = h.openRepo();

        await h.daemon.services.automations.start({
            runId: 'atr_slow_stop_1',
            projectId: project.id,
            subject: 'slow-subject',
            document: {
                name: 'Slow Stop Same Chat',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing', chat: 'same' },
                flow: [{ agent: 'lead', do: 'Slow session run 1' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => h.daemon.services.automations.getRun('atr_slow_stop_1')?.steps[0]?.state === 'running',
            'run 1 to be running'
        );

        // Start Run 2 on the same subject: must trigger cancel on Run 1 and wait!
        await h.daemon.services.automations.start({
            runId: 'atr_slow_stop_2',
            projectId: project.id,
            subject: 'slow-subject',
            document: {
                name: 'Slow Stop Same Chat',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing', chat: 'same' },
                flow: [{ agent: 'lead', do: 'Replacement run 2' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });

        await waitFor(
            () => h.daemon.services.automations.getRun('atr_slow_stop_1')?.state === 'stopping',
            'run 1 to enter visible stopping state'
        );

        // Wait longer than 4 * killGraceMs (200ms): Run 1 MUST STILL be `stopping` and Run 2 MUST NOT have started!
        await Bun.sleep(250);
        expect(h.daemon.services.automations.getRun('atr_slow_stop_1')!.state).toBe('stopping');
        expect(h.daemon.services.automations.getRun('atr_slow_stop_2')!.state).toBe('preparing');
        expect(run2Started).toBe(false);

        // Release Run 1's session so it confirms stopped -> Run 1 cancels -> Run 2 takes the chat and finishes!
        releaseSlowSession.release();
        await waitFor(
            () =>
                h.daemon.services.automations.getRun('atr_slow_stop_1')?.state === 'cancelled' &&
                h.daemon.services.automations.getRun('atr_slow_stop_2')?.state === 'succeeded',
            'run 1 to confirm cancelled and run 2 to succeed'
        );
        expect(run2Started).toBe(true);
        expect(h.daemon.services.automations.getRun('atr_slow_stop_2')!.rootChatId).toBe(
            h.daemon.services.automations.getRun('atr_slow_stop_1')!.rootChatId
        );
    });

    test('stuck script process stays in stopping with recorded process across restart, blocks replacement, and only an explicit cancel after 1 minute frees the subject', async () => {
        let clock = Date.now();
        let stuckAlive = true;
        const liveness = {
            isAlive: () => stuckAlive,
            isGroupAlive: () => stuckAlive,
            isSameProcess: () => stuckAlive,
        };
        const baseTimings = testConfig().timings;
        const autoOpts = {
            ...FAST_AUTO,
            now: () => clock,
            stoppingPollMs: 25,
            processLiveness: liveness,
        };

        const engine1 = new ScriptEngine(async function* () {
            yield { type: 'done' };
        });
        const h1 = await startHarness(
            { timings: { ...baseTimings, killGraceMs: 50 } },
            { engines: scriptEngines(engine1), automations: autoOpts }
        );
        harnesses.push(h1);
        const project = h1.openRepo();

        // Run 1 starts a script whose process appears stuck alive after SIGKILL via injected liveness.
        await h1.daemon.services.automations.start({
            runId: 'atr_stuck_proc_1',
            projectId: project.id,
            subject: 'stuck-proc-subject',
            document: {
                name: 'Stuck Process Subject',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing', chat: 'same' },
                flow: [{ script: 'hang', run: 'sleep 30', if_fails: 'stop' }],
            },
            trigger: { type: 'manual', firedAt: clock },
        });
        await waitFor(
            () =>
                Boolean(
                    getStoredAutomationRun(h1.store.db, 'atr_stuck_proc_1')?.runtimeState.activeSteps.hang?.process
                ),
            'script process identity to be persisted'
        );
        const recordedPid = getStoredAutomationRun(h1.store.db, 'atr_stuck_proc_1')!.runtimeState.activeSteps.hang!
            .process!.pid;

        // Start Run 2 on the same subject: triggers overlap cancel (allowForce: false) and MUST wait in `preparing`.
        await h1.daemon.services.automations.start({
            runId: 'atr_stuck_proc_2',
            projectId: project.id,
            subject: 'stuck-proc-subject',
            document: {
                name: 'Stuck Process Subject',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing', chat: 'same' },
                flow: [{ script: 'next_work', run: 'echo freed', if_fails: 'stop' }],
            },
            trigger: { type: 'manual', firedAt: clock },
        });

        await waitFor(
            () =>
                h1.daemon.services.automations.getRun('atr_stuck_proc_1')?.state === 'stopping' &&
                h1.daemon.services.automations.getRun('atr_stuck_proc_1')?.waitingReason ===
                    `Waiting for the process ${recordedPid} to end`,
            'run 1 to report waiting for stuck process'
        );
        // Recorded process is NOT forgotten and Run 2 is blocked in `preparing`.
        expect(
            getStoredAutomationRun(h1.store.db, 'atr_stuck_proc_1')!.runtimeState.activeSteps.hang?.process?.pid
        ).toBe(recordedPid);
        expect(h1.daemon.services.automations.getRun('atr_stuck_proc_2')!.state).toBe('preparing');

        // Restart daemon while process is STILL alive: must stay in `stopping` with recorded process & waiting reason!
        await h1.stop();
        const engine2 = new ScriptEngine(async function* () {
            yield { type: 'done' };
        });
        const h2 = await restartHarness(
            h1,
            { engines: scriptEngines(engine2), automations: autoOpts },
            { timings: { ...baseTimings, killGraceMs: 50 } }
        );
        harnesses.push(h2);

        await waitFor(
            () =>
                h2.daemon.services.automations.getRun('atr_stuck_proc_1')?.state === 'stopping' &&
                h2.daemon.services.automations.getRun('atr_stuck_proc_1')?.waitingReason ===
                    `Waiting for the process ${recordedPid} to end`,
            'recovered run 1 to keep waiting for stuck process after restart'
        );
        expect(
            getStoredAutomationRun(h2.store.db, 'atr_stuck_proc_1')!.runtimeState.activeSteps.hang?.process?.pid
        ).toBe(recordedPid);
        expect(h2.daemon.services.automations.getRun('atr_stuck_proc_2')!.state).toBe('preparing');

        // Advance clock by only 30s (<= 1 min): an explicit cancel must NOT force-cancel yet!
        clock += 30_000;
        const earlyCancel = h2.daemon.services.automations.cancel('atr_stuck_proc_1', 'Too early');
        await Bun.sleep(100);
        expect(h2.daemon.services.automations.getRun('atr_stuck_proc_1')!.state).toBe('stopping');
        expect(h2.daemon.services.automations.getRun('atr_stuck_proc_2')!.state).toBe('preparing');

        // Advance clock past 1 minute (> 60s) WITHOUT calling cancel: timer alone NEVER force-cancels!
        clock += 35_000;
        await Bun.sleep(100);
        expect(h2.daemon.services.automations.getRun('atr_stuck_proc_1')!.state).toBe('stopping');
        expect(h2.daemon.services.automations.getRun('atr_stuck_proc_2')!.state).toBe('preparing');

        // Explicit second cancel after > 1 minute in `stopping` ends Run 1 and frees the subject for Run 2!
        const forced = await h2.daemon.services.automations.cancel('atr_stuck_proc_1', 'Force cancel');
        await earlyCancel;
        expect(forced.state).toBe('cancelled');
        expect(forced.error).toContain('may still be running');

        // Allow Run 2's script to finish cleanly once Run 1 freed the subject.
        stuckAlive = false;
        await waitFor(
            () => h2.daemon.services.automations.getRun('atr_stuck_proc_2')?.state === 'succeeded',
            'replacement run 2 to run and succeed once subject is freed'
        );
    });

    test('stuck agent session shows plain waiting wording and allows explicit cancel after 1 minute', async () => {
        let clock = Date.now();
        const releaseSession = latch();
        const baseTimings = testConfig().timings;

        try {
            const engine = new ScriptEngine(async function* (turn: Turn) {
                yield { type: 'session', sessionId: `s-${turn.number}` };
                await releaseSession.wait();
                yield { type: 'done' };
            });
            const h = await startHarness(
                { timings: { ...baseTimings, killGraceMs: 50 } },
                {
                    engines: scriptEngines(engine),
                    automations: { ...FAST_AUTO, now: () => clock, stoppingPollMs: 25 },
                }
            );
            harnesses.push(h);
            const project = h.openRepo();

            await h.daemon.services.automations.start({
                runId: 'atr_stuck_sess',
                projectId: project.id,
                document: {
                    name: 'Stuck Session',
                    triggers: [{ type: 'manual' }],
                    where: { checkout: 'existing' },
                    flow: [{ agent: 'lead', do: 'Never unwinds' }],
                },
                trigger: { type: 'manual', firedAt: clock },
            });
            await waitFor(
                () => h.daemon.services.automations.getRun('atr_stuck_sess')?.steps[0]?.state === 'running',
                'agent step running'
            );

            const firstCancel = h.daemon.services.automations.cancel('atr_stuck_sess', 'First cancel');
            await waitFor(() => {
                const current = h.daemon.services.automations.getRun('atr_stuck_sess');
                return (
                    current?.state === 'stopping' &&
                    current.waitingReason !== undefined &&
                    current.waitingReason.startsWith('Waiting for ') &&
                    !/\b(?:run|cht|atr)_/.test(current.waitingReason)
                );
            }, 'run to report plain waiting wording for stuck session without raw IDs');

            // Advance past 1 minute: stays in `stopping` until explicit second cancel.
            clock += 65_000;
            await Bun.sleep(100);
            expect(h.daemon.services.automations.getRun('atr_stuck_sess')!.state).toBe('stopping');

            const forced = await h.daemon.services.automations.cancel('atr_stuck_sess', 'Force cancel session');
            await firstCancel;
            expect(forced.state).toBe('cancelled');
            expect(forced.error).toContain('may still be running');
        } finally {
            releaseSession.release();
        }
    });

    test('failed script handed off to an agent never reruns on restart when waiting for a person, retrying, or waiting on a durable question', async () => {
        const countLines = (file: string) =>
            existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length : 0;

        // 1. Waiting for a person ("stopped without a result") across restart.
        const countWait = join(tempDir('auto-handoff-wait'), 'n');
        const waitScript: Script = async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            if (turn.options.prompt.includes('Seed')) yield* turn.call('automation_done', { result: 'seeded' });
            yield { type: 'text', delta: 'silent', done: true };
            yield { type: 'done', result: 'silent' };
        };
        const h1 = await startHarness(
            {},
            { engines: scriptEngines(new ScriptEngine(waitScript)), automations: FAST_AUTO }
        );
        harnesses.push(h1);
        const p1 = h1.openRepo();
        await h1.daemon.services.automations.start({
            runId: 'atr_ho_wait',
            projectId: p1.id,
            document: {
                name: 'Handoff Wait',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    { agent: 'lead', do: 'Seed' },
                    { script: 'tests', run: `echo r >> "${countWait}"; exit 9`, if_fails: { tell: 'lead' } },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => h1.daemon.services.automations.getRun('atr_ho_wait')?.state === 'waiting_user',
            'handoff waiting_user'
        );
        await h1.stop();
        const h1b = await restartHarness(h1, {
            engines: scriptEngines(new ScriptEngine(waitScript)),
            automations: FAST_AUTO,
        });
        harnesses.push(h1b);
        await Bun.sleep(200);
        expect(countLines(countWait)).toBe(1);
        expect(h1b.daemon.services.automations.getRun('atr_ho_wait')!.state).toBe('waiting_user');

        // 2. Agent crashed and waiting for retry across restart.
        const countRetry = join(tempDir('auto-handoff-retry'), 'n');
        const h2 = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn: Turn) {
                        yield { type: 'session', sessionId: `s-${turn.number}` };
                        if (turn.options.prompt.includes('Seed'))
                            yield* turn.call('automation_done', { result: 'seeded' });
                        else throw new EngineFailure('boom', false);
                        yield { type: 'done' };
                    })
                ),
                automations: { ...FAST_AUTO, retryDelayMs: 60_000 },
            }
        );
        harnesses.push(h2);
        const p2 = h2.openRepo();
        await h2.daemon.services.automations.start({
            runId: 'atr_ho_retry',
            projectId: p2.id,
            document: {
                name: 'Handoff Retry',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    { agent: 'lead', do: 'Seed' },
                    { script: 'tests', run: `echo r >> "${countRetry}"; exit 9`, if_fails: { tell: 'lead' } },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => h2.daemon.services.automations.getRun('atr_ho_retry')?.steps[1]?.state === 'retrying',
            'handoff retrying'
        );
        await h2.stop();
        const h2b = await restartHarness(h2, {
            engines: scriptEngines(
                new ScriptEngine(async function* (turn: Turn) {
                    yield { type: 'session', sessionId: `s-${turn.number}` };
                    yield* turn.call('automation_done', { result: 'handled after retry' });
                    yield { type: 'done' };
                })
            ),
            automations: FAST_AUTO,
        });
        harnesses.push(h2b);
        await waitFor(
            () => h2b.daemon.services.automations.getRun('atr_ho_retry')?.state === 'succeeded',
            'handoff retry to succeed'
        );
        expect(countLines(countRetry)).toBe(1);

        // 3. Agent asked a durable question across restart.
        const countQ = join(tempDir('auto-handoff-q'), 'n');
        const qScript: Script = async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            if (turn.options.prompt.includes('Seed')) {
                yield* turn.call('automation_done', { result: 'seeded' });
            } else if (turn.options.prompt.includes('exit code 9')) {
                const ask = turn.options.tools.find(tool => tool.name === 'ask_user')!;
                await ask.execute(
                    { questions: [{ id: 'q', prompt: 'Go?', options: [{ id: 'y', label: 'Yes' }] }] },
                    turn.options.signal,
                    true
                );
            } else {
                yield* turn.call('automation_done', { result: 'handled after question' });
            }
            yield { type: 'done' };
        };
        const h3 = await startHarness(
            {},
            { engines: scriptEngines(new ScriptEngine(qScript)), automations: FAST_AUTO }
        );
        harnesses.push(h3);
        const p3 = h3.openRepo();
        await h3.daemon.services.automations.start({
            runId: 'atr_ho_q',
            projectId: p3.id,
            document: {
                name: 'Handoff Question',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    { agent: 'lead', do: 'Seed' },
                    { script: 'tests', run: `echo r >> "${countQ}"; exit 9`, if_fails: { tell: 'lead' } },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => h3.daemon.services.automations.getRun('atr_ho_q')?.state === 'waiting_user',
            'handoff durable question waiting_user'
        );
        await h3.stop();
        const h3b = await restartHarness(h3, {
            engines: scriptEngines(new ScriptEngine(qScript)),
            automations: FAST_AUTO,
        });
        harnesses.push(h3b);
        await Bun.sleep(200);
        expect(countLines(countQ)).toBe(1);
        expect(h3b.daemon.services.automations.getRun('atr_ho_q')!.state).toBe('waiting_user');
    });

    test('re-arms active work time limit after clean restart and excludes crash downtime from active work', async () => {
        const holdScript: Script = async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            await latch().wait(turn.options.signal);
            yield { type: 'done' };
        };

        // 1. Clean restart keeps enforcing runTimeoutMs.
        const h1 = await startHarness(
            {},
            { engines: scriptEngines(new ScriptEngine(holdScript)), automations: { ...FAST_AUTO, runTimeoutMs: 400 } }
        );
        harnesses.push(h1);
        const p1 = h1.openRepo();
        await h1.daemon.services.automations.start({
            runId: 'atr_clean_limit',
            projectId: p1.id,
            document: {
                name: 'Clean Restart Limit',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [{ agent: 'lead', do: 'Hold' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => h1.daemon.services.automations.getRun('atr_clean_limit')?.steps[0]?.state === 'running',
            'step running before clean restart'
        );
        await h1.stop();

        const h1b = await restartHarness(h1, {
            engines: scriptEngines(new ScriptEngine(holdScript)),
            automations: { ...FAST_AUTO, runTimeoutMs: 400 },
        });
        harnesses.push(h1b);
        await waitFor(
            () => h1b.daemon.services.automations.getRun('atr_clean_limit')?.state === 'failed',
            'work time limit to fire after clean restart'
        );
        expect(h1b.daemon.services.automations.getRun('atr_clean_limit')!.error).toContain('work time limit');

        // 2. Crash downtime (7 hours) is not counted as active work.
        const h2 = await startHarness(
            {},
            { engines: scriptEngines(new ScriptEngine(holdScript)), automations: FAST_AUTO }
        );
        harnesses.push(h2);
        const p2 = h2.openRepo();
        await h2.daemon.services.automations.start({
            runId: 'atr_crash_downtime',
            projectId: p2.id,
            document: {
                name: 'Crash Downtime',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [{ agent: 'lead', do: 'Hold' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => h2.daemon.services.automations.getRun('atr_crash_downtime')?.steps[0]?.state === 'running',
            'step running before simulated crash'
        );
        const started = getStoredAutomationRun(h2.store.db, 'atr_crash_downtime')!.run.workStartedAt!;
        await h2.stop();

        const db = openDatabase(join(h2.config.dataDir, 'clowdy.db'));
        try {
            const stored = getStoredAutomationRun(db, 'atr_crash_downtime')!;
            stored.run.workMs = 0;
            stored.run.workStartedAt = started - 7 * 3600_000;
            updateAutomationRun(db, stored);
        } finally {
            db.close();
        }

        const h2b = await restartHarness(h2, {
            engines: scriptEngines(
                new ScriptEngine(async function* (turn: Turn) {
                    yield { type: 'session', sessionId: `s-${turn.number}` };
                    yield* turn.call('automation_done', { result: 'survived downtime' });
                    yield { type: 'done' };
                })
            ),
            automations: FAST_AUTO,
        });
        harnesses.push(h2b);
        await waitFor(
            () => h2b.daemon.services.automations.getRun('atr_crash_downtime')?.state === 'succeeded',
            'run to succeed without counting crash downtime'
        );
    });

    test('cancelling a run purges pending thread notices (live and across restart) and cancels active workflows', async () => {
        const holdSlow = latch();
        const script: Script = async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            const prompt = turn.options.prompt;
            if (prompt.includes('Lead goes')) {
                yield* turn.call('thread_spawn', { title: 'Quick Helper', prompt: 'Quick thread' });
                yield* turn.call('thread_spawn', { title: 'Slow Helper', prompt: 'Slow thread' });
                yield { type: 'done', result: 'spawned' };
                return;
            }
            if (prompt.includes('Quick thread')) {
                yield { type: 'text', delta: 'quick report', done: true };
                yield { type: 'done', result: 'quick report' };
                return;
            }
            if (prompt.includes('Slow thread')) await holdSlow.wait(turn.options.signal);
            yield { type: 'done' };
        };

        // Live cancel purges pending thread_notices so no turn fires when notice window expires.
        const eng1 = new ScriptEngine(script);
        const h1 = await startHarness(
            { timings: { ...testConfig().timings, noticeWindowMs: 200 } },
            { engines: scriptEngines(eng1), automations: FAST_AUTO }
        );
        harnesses.push(h1);
        const p1 = h1.openRepo();
        await h1.daemon.services.automations.start({
            runId: 'atr_cancel_notice_live',
            projectId: p1.id,
            document: {
                name: 'Cancel Notice Live',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [{ agent: 'lead', do: 'Lead goes' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(() => Boolean(h1.store.db.query('SELECT 1 FROM thread_notices').get()), 'notice queued');
        await h1.daemon.services.automations.cancel('atr_cancel_notice_live', 'enough');
        const turnsAtCancel = eng1.turns.length;
        await Bun.sleep(350);
        expect(eng1.turns.length).toBe(turnsAtCancel);

        // Restart recovery of a persisted cancel also purges pending thread_notices before notices.recover() fires.
        const h2 = await startHarness(
            { timings: { ...testConfig().timings, noticeWindowMs: 60_000 } },
            { engines: scriptEngines(new ScriptEngine(script)), automations: FAST_AUTO }
        );
        harnesses.push(h2);
        const p2 = h2.openRepo();
        await h2.daemon.services.automations.start({
            runId: 'atr_cancel_notice_restart',
            projectId: p2.id,
            document: {
                name: 'Cancel Notice Restart',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [{ agent: 'lead', do: 'Lead goes' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => Boolean(h2.store.db.query('SELECT 1 FROM thread_notices').get()),
            'notice queued before stop'
        );
        await h2.stop();
        const db = openDatabase(join(h2.config.dataDir, 'clowdy.db'));
        try {
            const stored = getStoredAutomationRun(db, 'atr_cancel_notice_restart')!;
            stored.run.state = 'stopping';
            stored.run.cancelRequestedAt = Date.now();
            stored.runtimeState.cancelReason = 'enough';
            updateAutomationRun(db, stored);
        } finally {
            db.close();
        }
        const eng2b = new ScriptEngine(script);
        const h2b = await restartHarness(
            h2,
            { engines: scriptEngines(eng2b), automations: FAST_AUTO },
            { timings: { ...testConfig().timings, noticeWindowMs: 10 } }
        );
        harnesses.push(h2b);
        await waitFor(
            () => h2b.daemon.services.automations.getRun('atr_cancel_notice_restart')?.state === 'cancelled',
            'persisted cancel to finish on restart'
        );
        await Bun.sleep(200);
        expect(eng2b.turns.length).toBe(0);
    });

    test('delivers queued agent-spawned thread reports before a continue step even after parent crash', async () => {
        const gates = { t1: latch(), t2: latch() };
        const order: string[] = [];
        const h = await startHarness(
            { timings: { ...testConfig().timings, noticeWindowMs: 10 } },
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn: Turn) {
                        yield { type: 'session', sessionId: `s-${turn.number}` };
                        const prompt = turn.options.prompt;
                        if (prompt.includes('Lead goes')) yield* turn.call('automation_done', { result: 'led' });
                        else if (prompt.includes('Spawn both')) {
                            yield* turn.call('thread_spawn', { title: 'Helper 1', prompt: 'Thread t1' });
                            yield* turn.call('thread_spawn', { title: 'Helper 2', prompt: 'Thread t2' });
                            yield { type: 'done', result: 'spawned both' };
                            return;
                        } else if (prompt.includes('Close it')) {
                            order.push('close');
                            yield* turn.call('automation_done', { result: 'closed' });
                        } else if (prompt.includes('Thread t1')) {
                            await gates.t1.wait(turn.options.signal);
                            yield { type: 'text', delta: 'report t1', done: true };
                            yield { type: 'done', result: 'report t1' };
                            return;
                        } else if (prompt.includes('Thread t2')) {
                            await gates.t2.wait(turn.options.signal);
                            yield { type: 'text', delta: 'report t2', done: true };
                            yield { type: 'done', result: 'report t2' };
                            return;
                        } else if (prompt.includes('report t1')) {
                            order.push('t1');
                            throw new Error('parent crashed on t1');
                        } else if (prompt.includes('report t2')) {
                            order.push('t2');
                        }
                        yield { type: 'done' };
                    })
                ),
                automations: FAST_AUTO,
            }
        );
        harnesses.push(h);
        const project = h.openRepo();
        const gateScript = join(tempDir('auto-qorder'), 'go');

        await h.daemon.services.automations.start({
            runId: 'atr_report_order',
            projectId: project.id,
            document: {
                name: 'Report Order After Crash',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    { agent: 'lead', do: 'Lead goes' },
                    { script: 'pause', run: `while [ ! -f "${gateScript}" ]; do sleep 0.02; done`, if_fails: 'stop' },
                    { agent: 'close', continue: 'lead', do: 'Close it' },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });

        await waitFor(
            () => h.daemon.services.automations.getRun('atr_report_order')?.steps[1]?.state === 'running',
            'pause script running'
        );
        const leadChatId = h.daemon.services.automations.getRun('atr_report_order')!.steps[0]!.chatId!;
        h.ok('chat.send', { chatId: leadChatId, text: 'Spawn both' });
        await waitFor(
            () =>
                Boolean(h.store.db.query("SELECT id FROM chats WHERE title = 'Helper 1'").get()) &&
                Boolean(h.store.db.query("SELECT id FROM chats WHERE title = 'Helper 2'").get()),
            'both helper threads spawned'
        );
        gates.t1.release();
        await waitFor(() => {
            const rid = getChat(h.store.db, leadChatId)?.orchestratorRunId;
            return rid !== undefined && getRun(h.store.db, rid)?.status === 'failed';
        }, 'parent to crash on t1 report');
        gates.t2.release();
        await waitFor(
            () => (getChat(h.store.db, leadChatId)?.queue?.length ?? 0) > 0,
            't2 notice sitting in lead queue'
        );
        writeFileSync(gateScript, '');

        await waitFor(
            () => h.daemon.services.automations.getRun('atr_report_order')?.state === 'succeeded',
            'run to finish with close step'
        );
        expect(order).toEqual(['t1', 't2', 'close']);
    });

    test('orders concurrent same-subject starts without deadlock, waits for finished previous chat rest, and refuses retry while a newer run is active', async () => {
        const holdPerson = latch();
        let personBusy = false;
        const h = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn: Turn) {
                        yield { type: 'session', sessionId: `s-${turn.number}` };
                        const prompt = turn.options.prompt;
                        if (prompt.includes('Person asks')) {
                            personBusy = true;
                            await holdPerson.wait(turn.options.signal);
                            personBusy = false;
                        } else if (prompt.includes('Fail once')) {
                            yield* turn.call('automation_stop', { reason: 'bad', failed: true });
                        } else {
                            yield* turn.call('automation_done', { result: 'ok' });
                        }
                        yield { type: 'done' };
                    })
                ),
                automations: FAST_AUTO,
            }
        );
        harnesses.push(h);
        const project = h.openRepo();
        const sameWhere = { checkout: 'existing', chat: 'same' } as const;

        // 1. Concurrent starts on the same subject: later replaces earlier without deadlock.
        await Promise.all([
            h.daemon.services.automations.start({
                runId: 'atr_conc_a',
                projectId: project.id,
                subject: 'conc-sub',
                document: {
                    name: 'Conc',
                    triggers: [{ type: 'manual' }],
                    where: sameWhere,
                    flow: [{ agent: 'lead', do: 'First' }],
                },
                trigger: { type: 'manual', firedAt: Date.now() },
            }),
            h.daemon.services.automations.start({
                runId: 'atr_conc_b',
                projectId: project.id,
                subject: 'conc-sub',
                document: {
                    name: 'Conc',
                    triggers: [{ type: 'manual' }],
                    where: sameWhere,
                    flow: [{ agent: 'lead', do: 'Second' }],
                },
                trigger: { type: 'manual', firedAt: Date.now() },
            }),
        ]);
        await waitFor(
            () =>
                h.daemon.services.automations.getRun('atr_conc_a')?.state === 'cancelled' &&
                h.daemon.services.automations.getRun('atr_conc_b')?.state === 'succeeded',
            'concurrent same-subject runs to resolve with newer winning'
        );

        // 2. Next run starting with a script waits in `preparing` while a person chats in the finished previous run's chat.
        const chatId = h.daemon.services.automations.getRun('atr_conc_b')!.rootChatId!;
        h.ok('chat.send', { chatId, text: 'Person asks' });
        await waitFor(() => personBusy, 'person turn running');

        await h.daemon.services.automations.start({
            runId: 'atr_conc_c',
            projectId: project.id,
            subject: 'conc-sub',
            document: {
                name: 'Conc',
                triggers: [{ type: 'manual' }],
                where: sameWhere,
                flow: [
                    { script: 's', run: 'true' },
                    { agent: 'lead', do: 'Third' },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await Bun.sleep(150);
        expect(h.daemon.services.automations.getRun('atr_conc_c')!.state).toBe('preparing');
        expect(h.daemon.services.automations.getRun('atr_conc_c')!.steps[0]!.state).toBe('pending');

        // 3. Refuses retry of an older failed run while a newer run of the subject is active.
        await h.daemon.services.automations.start({
            runId: 'atr_retry_old',
            projectId: project.id,
            subject: 'retry-sub',
            document: {
                name: 'RetrySub',
                triggers: [{ type: 'manual' }],
                where: sameWhere,
                flow: [{ agent: 'lead', do: 'Fail once' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => h.daemon.services.automations.getRun('atr_retry_old')?.state === 'failed',
            'old run failed'
        );

        const holdNewer = latch();
        const h2 = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn: Turn) {
                        yield { type: 'session', sessionId: `s-${turn.number}` };
                        if (turn.options.prompt.includes('Fail once')) {
                            yield* turn.call('automation_stop', { reason: 'bad', failed: true });
                        } else if (turn.options.prompt.includes('Hold newer')) {
                            await holdNewer.wait(turn.options.signal);
                            yield* turn.call('automation_done', { result: 'ok' });
                        }
                        yield { type: 'done' };
                    })
                ),
                automations: FAST_AUTO,
            }
        );
        harnesses.push(h2);
        const p2 = h2.openRepo();
        await h2.daemon.services.automations.start({
            runId: 'atr_r_old',
            projectId: p2.id,
            subject: 'conflict-sub',
            document: {
                name: 'C',
                triggers: [{ type: 'manual' }],
                where: sameWhere,
                flow: [{ agent: 'lead', do: 'Fail once' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(() => h2.daemon.services.automations.getRun('atr_r_old')?.state === 'failed', 'r_old failed');
        await h2.daemon.services.automations.start({
            runId: 'atr_r_new',
            projectId: p2.id,
            subject: 'conflict-sub',
            document: {
                name: 'C',
                triggers: [{ type: 'manual' }],
                where: sameWhere,
                flow: [{ agent: 'lead', do: 'Hold newer' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(() => h2.daemon.services.automations.getRun('atr_r_new')?.state === 'running', 'r_new running');
        await expect(h2.daemon.services.automations.retry('atr_r_old')).rejects.toThrow('atr_r_new');

        holdPerson.release();
        holdNewer.release();
        await waitFor(
            () => h.daemon.services.automations.getRun('atr_conc_c')?.state === 'succeeded',
            'conc_c finishes'
        );
        await waitFor(
            () => h2.daemon.services.automations.getRun('atr_r_new')?.state === 'succeeded',
            'r_new finishes'
        );
    });

    test('retry preserves accepted done, skips handled failed threads, updates rootChatId, unarchives continue target, reclaims chat ownership, and works from run.finished listener', async () => {
        // 1. Accepted done while closing counts as succeeded on other lane failure (`7b`).
        const dirB = tempDir('auto-7b');
        const okB = join(dirB, 'ok');
        const goB = join(dirB, 'go');
        let laneACount = 0;
        const hB = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn: Turn) {
                        yield { type: 'session', sessionId: `s-${turn.number}` };
                        laneACount += 1;
                        yield* turn.call('automation_done', { result: 'A done' });
                        writeFileSync(goB, '');
                        await Bun.sleep(150);
                        yield { type: 'done' };
                    })
                ),
                automations: FAST_AUTO,
            }
        );
        harnesses.push(hB);
        const pB = hB.openRepo();
        await hB.daemon.services.automations.start({
            runId: 'atr_retry_7b',
            projectId: pB.id,
            document: {
                name: 'Accepted Done On Lane Fail',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    {
                        parallel: [
                            { agent: 'a', do: 'Work A' },
                            {
                                script: 'sb',
                                run: `while [ ! -f "${goB}" ]; do sleep 0.01; done; test -f "${okB}"`,
                                if_fails: 'stop',
                            },
                        ],
                    },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(() => hB.daemon.services.automations.getRun('atr_retry_7b')?.state === 'failed', '7b failed');
        expect(hB.daemon.services.automations.getRun('atr_retry_7b')!.steps[0]!.state).toBe('succeeded');
        writeFileSync(okB, '');
        await hB.daemon.services.automations.retry('atr_retry_7b');
        await waitFor(() => hB.daemon.services.automations.getRun('atr_retry_7b')?.state === 'succeeded', '7b retried');
        expect(laneACount).toBe(1);

        // 2. Handled failed thread does not re-run when retrying a later failed step (`7c`), and archived continue chat is unarchived (`7e`).
        const okC = join(tempDir('auto-7ce'), 'ok');
        let revRuns = 0;
        const hC = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn: Turn) {
                        yield { type: 'session', sessionId: `s-${turn.number}` };
                        const prompt = turn.options.prompt;
                        if (prompt.includes('Thread rev') || prompt.includes('"rev" crashed')) {
                            revRuns += 1;
                            throw new Error('rev broke');
                        }
                        yield* turn.call('automation_done', { result: 'ok' });
                        yield { type: 'done' };
                    })
                ),
                automations: FAST_AUTO,
            }
        );
        harnesses.push(hC);
        const pC = hC.openRepo();
        await hC.daemon.services.automations.start({
            runId: 'atr_retry_7ce',
            projectId: pC.id,
            document: {
                name: 'Retry Thread And Unarchive',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    { agent: 'lead', do: 'Lead' },
                    { agent: 'rev', thread_of: 'lead', do: 'Thread rev' },
                    { agent: 'deal', continue: 'lead', do: 'Deal' },
                    { script: 'gate', run: `test -f "${okC}"`, if_fails: 'stop' },
                    { agent: 'end', continue: 'lead', do: 'End' },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(() => hC.daemon.services.automations.getRun('atr_retry_7ce')?.state === 'failed', '7ce failed');
        const revBefore = revRuns;
        hC.ok('chat.setArchived', {
            chatId: hC.daemon.services.automations.getRun('atr_retry_7ce')!.rootChatId!,
            archived: true,
        });
        writeFileSync(okC, '');
        await hC.daemon.services.automations.retry('atr_retry_7ce');
        await waitFor(
            () => hC.daemon.services.automations.getRun('atr_retry_7ce')?.state === 'succeeded',
            '7ce retried'
        );
        expect(revRuns).toBe(revBefore);

        // 3. Archived root chat replacement updates rootChatId (`7d`), retry reclaims chat ownership (`7g`), and synchronous listener retry starts (`7f`).
        const okF = join(tempDir('auto-7f'), 'ok');
        let failFirst = true;
        const hD = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn: Turn) {
                        yield { type: 'session', sessionId: `s-${turn.number}` };
                        yield* failFirst
                            ? turn.call('automation_stop', { reason: 'bad', failed: true })
                            : turn.call('automation_done', { result: 'ok' });
                        yield { type: 'done' };
                    })
                ),
                automations: FAST_AUTO,
            }
        );
        harnesses.push(hD);
        const pD = hD.openRepo();
        const sameDoc: AutomationDocument = {
            name: 'Same Root',
            triggers: [{ type: 'manual' }],
            where: { checkout: 'existing', chat: 'same' },
            flow: [{ agent: 'lead', do: 'Work' }],
        };

        // 7d: archive root chat, retry replaces it and updates rootChatId for next same-subject run.
        await hD.daemon.services.automations.start({
            runId: 'atr_7d_1',
            projectId: pD.id,
            subject: 'sub-7d',
            document: sameDoc,
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(() => hD.daemon.services.automations.getRun('atr_7d_1')?.state === 'failed', '7d_1 failed');
        const archivedRoot = hD.daemon.services.automations.getRun('atr_7d_1')!.rootChatId!;
        hD.ok('chat.setArchived', { chatId: archivedRoot, archived: true });
        failFirst = false;
        await hD.daemon.services.automations.retry('atr_7d_1');
        await waitFor(() => hD.daemon.services.automations.getRun('atr_7d_1')?.state === 'succeeded', '7d_1 retried');
        const replacedRoot = hD.daemon.services.automations.getRun('atr_7d_1')!.rootChatId!;
        expect(replacedRoot).not.toBe(archivedRoot);
        await hD.daemon.services.automations.start({
            runId: 'atr_7d_2',
            projectId: pD.id,
            subject: 'sub-7d',
            document: sameDoc,
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(() => hD.daemon.services.automations.getRun('atr_7d_2')?.state === 'succeeded', '7d_2 succeeded');
        expect(hD.daemon.services.automations.getRun('atr_7d_2')!.rootChatId).toBe(replacedRoot);

        // 7g: retry reclaims chat ownership after newer finished run took over the same chat.
        failFirst = true;
        await hD.daemon.services.automations.start({
            runId: 'atr_7g_1',
            projectId: pD.id,
            subject: 'sub-7g',
            document: sameDoc,
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(() => hD.daemon.services.automations.getRun('atr_7g_1')?.state === 'failed', '7g_1 failed');
        failFirst = false;
        await hD.daemon.services.automations.start({
            runId: 'atr_7g_2',
            projectId: pD.id,
            subject: 'sub-7g',
            document: sameDoc,
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(() => hD.daemon.services.automations.getRun('atr_7g_2')?.state === 'succeeded', '7g_2 succeeded');
        await hD.daemon.services.automations.retry('atr_7g_1');
        await waitFor(() => hD.daemon.services.automations.getRun('atr_7g_1')?.state === 'succeeded', '7g_1 retried');

        // 7f: synchronous retry inside `run.finished` listener starts immediately.
        let listenerRetried = false;
        hD.daemon.services.automations.subscribe(event => {
            if (
                event.runId === 'atr_7f_1' &&
                event.type === 'run.finished' &&
                event.run.state === 'failed' &&
                !listenerRetried
            ) {
                listenerRetried = true;
                writeFileSync(okF, '');
                void hD.daemon.services.automations.retry('atr_7f_1');
            }
        });
        await hD.daemon.services.automations.start({
            runId: 'atr_7f_1',
            projectId: pD.id,
            document: {
                name: 'Listener Retry',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [{ script: 'gate', run: `test -f "${okF}"`, if_fails: 'stop' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => hD.daemon.services.automations.getRun('atr_7f_1')?.state === 'succeeded',
            '7f listener retry'
        );
    });

    test('preparing waits explain their reason and cancel cleanly, waiting_background accepts next run, cancelled queued notices are dropped, and force-cancel abandons chat/worktree', async () => {
        // 1. Next same-chat run does not block on waiting_background (replaces stale lingering session with fresh step prompt/tools and succeeds).
        const bgEngine = new ScriptEngine(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            if (turn.options.prompt.includes('Start server')) {
                yield {
                    type: 'background',
                    items: [{ id: 'cmd-1', kind: 'command', title: 'dev server', startedAt: Date.now() }],
                };
                yield { type: 'text', delta: 'server running', done: true };
                yield { type: 'done', result: 'server running' };
                await turn.hold(latch());
                return;
            }
            yield* turn.call('automation_done', { result: 'ok-after-bg' });
            yield { type: 'done' };
        });
        bgEngine.sendAnswer = () => true;
        const h1 = await startHarness({}, { engines: scriptEngines(bgEngine), automations: FAST_AUTO });
        harnesses.push(h1);
        const p1 = h1.openRepo();
        const sameDoc: AutomationDocument = {
            name: 'Same Subject',
            triggers: [{ type: 'manual' }],
            where: { checkout: 'existing', chat: 'same' },
            flow: [{ agent: 'lead', do: 'Work' }],
        };
        await h1.daemon.services.automations.start({
            runId: 'atr_bg_1',
            projectId: p1.id,
            document: sameDoc,
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(() => h1.daemon.services.automations.getRun('atr_bg_1')?.state === 'succeeded', 'bg_1');
        const bgChat = h1.daemon.services.automations.getRun('atr_bg_1')!.rootChatId!;
        h1.ok('chat.send', { chatId: bgChat, text: 'Start server' });
        await waitFor(
            () =>
                getRun(h1.store.db, getChat(h1.store.db, bgChat)!.orchestratorRunId!)?.status === 'waiting_background',
            'chat waiting_background'
        );
        await h1.daemon.services.automations.start({
            runId: 'atr_bg_2',
            projectId: p1.id,
            document: sameDoc,
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(() => h1.daemon.services.automations.getRun('atr_bg_2')?.state === 'succeeded', 'bg_2');
        expect(h1.daemon.services.automations.getRun('atr_bg_2')!.result).toBe('ok-after-bg');

        // 2. Preparing wait shows waitingReason even after an intermediate run was cancelled with no chat, and cancels cleanly.
        const holdPerson = latch();
        const h2 = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn: Turn) {
                        yield { type: 'session', sessionId: `s-${turn.number}` };
                        if (turn.options.prompt.includes('Person busy')) await holdPerson.wait(turn.options.signal);
                        else yield* turn.call('automation_done', { result: 'ok' });
                        yield { type: 'done' };
                    })
                ),
                automations: FAST_AUTO,
            }
        );
        harnesses.push(h2);
        const p2 = h2.openRepo();
        await h2.daemon.services.automations.start({
            runId: 'atr_prep_1',
            projectId: p2.id,
            document: sameDoc,
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(() => h2.daemon.services.automations.getRun('atr_prep_1')?.state === 'succeeded', 'prep_1');
        const prepChat = h2.daemon.services.automations.getRun('atr_prep_1')!.rootChatId!;
        h2.ok('chat.send', { chatId: prepChat, text: 'Person busy' });
        await waitFor(
            () => getRun(h2.store.db, getChat(h2.store.db, prepChat)!.orchestratorRunId!)?.status === 'running',
            'person busy'
        );
        await h2.daemon.services.automations.start({
            runId: 'atr_prep_2',
            projectId: p2.id,
            document: sameDoc,
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => Boolean(h2.daemon.services.automations.getRun('atr_prep_2')?.waitingReason),
            'prep_2 waitingReason'
        );
        expect(h2.daemon.services.automations.getRun('atr_prep_2')!.state).toBe('preparing');
        await h2.daemon.services.automations.cancel('atr_prep_2', 'stop prep');
        expect(h2.daemon.services.automations.getRun('atr_prep_2')!.state).toBe('cancelled');
        // Third run still finds atr_prep_1 (latest run WITH a chat) and waits with waitingReason.
        await h2.daemon.services.automations.start({
            runId: 'atr_prep_3',
            projectId: p2.id,
            document: sameDoc,
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => Boolean(h2.daemon.services.automations.getRun('atr_prep_3')?.waitingReason),
            'prep_3 waitingReason'
        );
        expect(h2.daemon.services.automations.getRun('atr_prep_3')!.waitingReason).toContain(
            'to finish its current turn'
        );
        expect(h2.daemon.services.automations.getRun('atr_prep_3')!.waitingReason).not.toContain(prepChat);
        holdPerson.release();
        await waitFor(() => h2.daemon.services.automations.getRun('atr_prep_3')?.state === 'succeeded', 'prep_3');
        expect(h2.daemon.services.automations.getRun('atr_prep_3')!.rootChatId).toBe(prepChat);

        // 3. Force-cancelled run with stuck session is abandoned so the next same-chat run takes a brand-new chat.
        const holdStuck = latch();
        let nowMs = 1_700_000_000_000;
        const h3 = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn: Turn) {
                        yield { type: 'session', sessionId: `s-${turn.number}` };
                        if (turn.options.prompt.includes('Stuck')) {
                            try {
                                await holdStuck.wait(turn.options.signal);
                            } finally {
                                await latch().wait();
                            }
                        }
                        yield* turn.call('automation_done', { result: 'fresh' });
                        yield { type: 'done' };
                    })
                ),
                automations: {
                    ...FAST_AUTO,
                    now: () => nowMs,
                    stoppingPollMs: 30,
                    forceCancelAfterMs: 60_000,
                },
            }
        );
        harnesses.push(h3);
        const p3 = h3.openRepo();
        await h3.daemon.services.automations.start({
            runId: 'atr_fc_1',
            projectId: p3.id,
            subject: 'sub-fc',
            document: {
                name: 'Force Cancel Abandon',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing', chat: 'same' },
                flow: [{ agent: 'lead', do: 'Stuck' }],
            },
            trigger: { type: 'manual', firedAt: nowMs },
        });
        await waitFor(() => Boolean(h3.daemon.services.automations.getRun('atr_fc_1')?.rootChatId), 'fc_1 chat');
        const abandonedChat = h3.daemon.services.automations.getRun('atr_fc_1')!.rootChatId!;
        const firstCancel = h3.daemon.services.automations.cancel('atr_fc_1', 'stop');
        await waitFor(() => h3.daemon.services.automations.getRun('atr_fc_1')?.state === 'stopping', 'fc_1 stopping');
        nowMs += 65_000;
        await h3.daemon.services.automations.cancel('atr_fc_1', 'force');
        await firstCancel;
        expect(h3.daemon.services.automations.getRun('atr_fc_1')!.state).toBe('cancelled');

        await h3.daemon.services.automations.start({
            runId: 'atr_fc_2',
            projectId: p3.id,
            subject: 'sub-fc',
            document: {
                name: 'Force Cancel Abandon',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing', chat: 'same' },
                flow: [{ agent: 'lead', do: 'Fresh work' }],
            },
            trigger: { type: 'manual', firedAt: nowMs },
        });
        await waitFor(() => h3.daemon.services.automations.getRun('atr_fc_2')?.state === 'succeeded', 'fc_2');
        expect(h3.daemon.services.automations.getRun('atr_fc_2')!.rootChatId).not.toBe(abandonedChat);

        // 4. Queued thread notice of a cancelled run (agent-spawned helper) is dropped and never reaches the next same-chat run.
        const allowT1 = latch();
        const holdSlow = latch();
        const seenNext: string[] = [];
        const h4 = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn: Turn) {
                        yield { type: 'session', sessionId: `s-${turn.number}` };
                        const prompt = turn.options.prompt;
                        if (prompt.includes('Lead one')) {
                            yield* turn.call('thread_spawn', { title: 'Fast Helper', prompt: 'Fast report' });
                            await holdSlow.wait(turn.options.signal);
                            return;
                        }
                        if (prompt.includes('Fast report')) {
                            await allowT1.wait(turn.options.signal);
                            yield { type: 'text', delta: 'stale-thread-report', done: true };
                            yield { type: 'done', result: 'stale-thread-report' };
                            return;
                        } else if (prompt.includes('stale-thread-report')) {
                            seenNext.push('leaked-notice');
                        } else if (prompt.includes('Lead two')) {
                            seenNext.push('lead-two');
                            yield* turn.call('automation_done', { result: 'l2' });
                        }
                        yield { type: 'done' };
                    })
                ),
                automations: FAST_AUTO,
            }
        );
        harnesses.push(h4);
        const p4 = h4.openRepo();
        await h4.daemon.services.automations.start({
            runId: 'atr_dropq_1',
            projectId: p4.id,
            subject: 'sub-dropq',
            document: {
                name: 'Drop Queue',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing', chat: 'same' },
                flow: [{ agent: 'lead', do: 'Lead one' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => Boolean(h4.store.db.query("SELECT id FROM chats WHERE title = 'Fast Helper'").get()),
            'dropq_1 helper spawned'
        );
        const dropqChat = h4.daemon.services.automations.getRun('atr_dropq_1')!.rootChatId!;
        // Lead one is still running, so Fast Helper's completed report waits in dropqChat's queue.
        allowT1.release();
        await waitFor(
            () => (getChat(h4.store.db, dropqChat)?.queue?.length ?? 0) > 0,
            'helper notice sitting in queue'
        );
        await h4.daemon.services.automations.cancel('atr_dropq_1', 'cancel');
        expect(getChat(h4.store.db, dropqChat)?.queue?.length ?? 0).toBe(0);
        await h4.daemon.services.automations.start({
            runId: 'atr_dropq_2',
            projectId: p4.id,
            subject: 'sub-dropq',
            document: {
                name: 'Drop Queue',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing', chat: 'same' },
                flow: [{ agent: 'lead', do: 'Lead two' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(() => h4.daemon.services.automations.getRun('atr_dropq_2')?.state === 'succeeded', 'dropq_2');
        expect(seenNext).toEqual(['lead-two']);
    });

    test('lingering script process after timeout keeps run running with waitingReason, script exitCode persists before chat lock, and retry handles unnotified failed threads, parallel new-chat runs, and archived parent chains', async () => {
        // 1. Lingering timed-out script process sets/clears waitingReason without entering stopping.
        let checks = 0;
        const statesSeen: string[] = [];
        const h1 = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn: Turn) {
                        yield { type: 'session', sessionId: `s-${turn.number}` };
                        yield* turn.call('automation_done', { result: 'handled' });
                        yield { type: 'done' };
                    })
                ),
                automations: {
                    ...FAST_AUTO,
                    scriptTimeoutMs: 120,
                    stoppingPollMs: 40,
                    processLiveness: {
                        isAlive: () => checks <= 4,
                        isGroupAlive: () => ++checks <= 4,
                    },
                },
            }
        );
        harnesses.push(h1);
        const p1 = h1.openRepo();
        h1.daemon.services.automations.subscribe(event => {
            if (event.runId === 'atr_linger_to' && statesSeen.at(-1) !== event.run.state) {
                statesSeen.push(event.run.state);
            }
        });
        await h1.daemon.services.automations.start({
            runId: 'atr_linger_to',
            projectId: p1.id,
            document: {
                name: 'Linger Timeout',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    { agent: 'lead', do: 'Seed' },
                    { script: 'slow', run: 'sleep 30', if_fails: { tell: 'lead' } },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => h1.daemon.services.automations.getRun('atr_linger_to')?.state === 'succeeded',
            'linger timeout run to succeed'
        );
        expect(statesSeen).not.toContain('stopping');

        // 2. Script exitCode is persisted before waiting for chat lock across restart.
        const countFile = join(tempDir('auto-lock-exit'), 'n');
        const holdMore = latch();
        const told: string[] = [];
        const h2 = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn: Turn) {
                        yield { type: 'session', sessionId: `s-${turn.number}` };
                        const prompt = turn.options.prompt;
                        if (prompt.includes('Lead seed')) yield* turn.call('automation_done', { result: 'seeded' });
                        else if (prompt.includes('Hold chat')) await holdMore.wait(turn.options.signal);
                        yield { type: 'done' };
                    })
                ),
                automations: FAST_AUTO,
            }
        );
        harnesses.push(h2);
        const p2 = h2.openRepo();
        await h2.daemon.services.automations.start({
            runId: 'atr_lock_exit',
            projectId: p2.id,
            document: {
                name: 'Lock Exit Persist',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    { agent: 'lead', do: 'Lead seed' },
                    {
                        parallel: [
                            { agent: 'more', continue: 'lead', do: 'Hold chat' },
                            {
                                script: 'fail3',
                                run: `echo x >> "${countFile}"; sleep 0.1; exit 3`,
                                if_fails: { tell: 'lead' },
                            },
                        ],
                    },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => h2.daemon.services.automations.getRun('atr_lock_exit')?.steps[2]?.exitCode === 3,
            'script exitCode 3 persisted before chat lock'
        );
        await h2.stop();
        const h2b = await restartHarness(h2, {
            engines: scriptEngines(
                new ScriptEngine(async function* (turn: Turn) {
                    yield { type: 'session', sessionId: `s-${turn.number}` };
                    if (turn.options.prompt.includes('exit code 3')) told.push('exit-code-3');
                    yield* turn.call('automation_done', { result: 'ok' });
                    yield { type: 'done' };
                })
            ),
            automations: FAST_AUTO,
        });
        harnesses.push(h2b);
        await waitFor(
            () => h2b.daemon.services.automations.getRun('atr_lock_exit')?.state === 'succeeded',
            'lock exit run to succeed after restart'
        );
        expect(told).toEqual(['exit-code-3']);
        expect(readFileSync(countFile, 'utf8').trim().split('\n').length).toBe(1);

        // 3. Retry re-runs a thread whose failure was never reported to parent (user-cancelled), allows parallel new-chat runs, and unarchives parent chains.
        const reviewRuns: string[] = [];
        const holdRev1 = latch();
        const gateFile = join(tempDir('auto-retry-chain'), 'ok');
        const h3 = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn: Turn) {
                        yield { type: 'session', sessionId: `s-${turn.number}` };
                        const prompt = turn.options.prompt;
                        if (prompt.includes('Lead goes') || prompt.includes('Close it')) {
                            yield* turn.call('automation_done', { result: 'ok' });
                        } else if (prompt.includes('Review it')) {
                            reviewRuns.push('rev');
                            if (reviewRuns.length === 1) await holdRev1.wait(turn.options.signal);
                            yield { type: 'text', delta: 'review report', done: true };
                            yield { type: 'done', result: 'review report' };
                            return;
                        } else if (prompt.includes('Long side')) {
                            await latch().wait(turn.options.signal);
                        }
                        yield { type: 'done' };
                    })
                ),
                automations: FAST_AUTO,
            }
        );
        harnesses.push(h3);
        const p3 = h3.openRepo();

        // 18a: user-cancelled thread step is retried even though parallel sibling succeeded.
        await h3.daemon.services.automations.start({
            runId: 'atr_18a_reg',
            projectId: p3.id,
            document: {
                name: 'Unnotified Thread Retry',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    { agent: 'lead', do: 'Lead goes' },
                    {
                        parallel: [
                            { agent: 'rev', thread_of: 'lead', do: 'Review it' },
                            { script: 'quick', run: 'true', if_fails: 'stop' },
                        ],
                    },
                    { agent: 'close', continue: 'lead', do: 'Close it' },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () =>
                h3.daemon.services.automations.getRun('atr_18a_reg')?.steps[2]?.state === 'succeeded' &&
                reviewRuns.length === 1,
            'parallel quick done and rev running'
        );
        const revChat = h3.daemon.services.automations.getRun('atr_18a_reg')!.steps[1]!.chatId!;
        h3.ok('run.cancel', { runId: getChat(h3.store.db, revChat)!.orchestratorRunId! });
        await waitFor(() => h3.daemon.services.automations.getRun('atr_18a_reg')?.state === 'failed', '18a failed');
        await h3.daemon.services.automations.retry('atr_18a_reg');
        await waitFor(() => h3.daemon.services.automations.getRun('atr_18a_reg')?.state === 'succeeded', '18a retried');
        expect(reviewRuns).toEqual(['rev', 'rev']);

        // 18b: retry of chat:new run succeeds while another chat:new run for same subject is active.
        await h3.daemon.services.automations.start({
            runId: 'atr_18b_reg1',
            projectId: p3.id,
            subject: 'sub-parallel-new',
            document: {
                name: 'Parallel New',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing', chat: 'new' },
                flow: [{ script: 's', run: `test -f "${gateFile}"`, if_fails: 'stop' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(() => h3.daemon.services.automations.getRun('atr_18b_reg1')?.state === 'failed', '18b1 failed');
        await h3.daemon.services.automations.start({
            runId: 'atr_18b_reg2',
            projectId: p3.id,
            subject: 'sub-parallel-new',
            document: {
                name: 'Parallel New',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing', chat: 'new' },
                flow: [{ agent: 'lead', do: 'Long side' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        writeFileSync(gateFile, '');
        await h3.daemon.services.automations.retry('atr_18b_reg1');
        await waitFor(
            () => h3.daemon.services.automations.getRun('atr_18b_reg1')?.state === 'succeeded',
            '18b1 retried alongside 18b2'
        );

        // 18d: retry unarchives archived parent chain when continuing a thread step.
        const gate18d = join(tempDir('auto-retry-18d'), 'ok');
        await h3.daemon.services.automations.start({
            runId: 'atr_18d_reg',
            projectId: p3.id,
            document: {
                name: 'Unarchive Parent Chain',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    { agent: 'lead', do: 'Lead goes' },
                    { agent: 'rev', thread_of: 'lead', do: 'Review it' },
                    { script: 's', run: `test -f "${gate18d}"`, if_fails: 'stop' },
                    { agent: 'again', continue: 'rev', do: 'Review it' },
                    { agent: 'close', continue: 'lead', do: 'Close it' },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(() => h3.daemon.services.automations.getRun('atr_18d_reg')?.state === 'failed', '18d failed');
        const lead18d = h3.daemon.services.automations.getRun('atr_18d_reg')!.rootChatId!;
        const rev18d = h3.daemon.services.automations.getRun('atr_18d_reg')!.steps[1]!.chatId!;
        h3.ok('chat.setArchived', { chatId: lead18d, archived: true });
        expect(getChat(h3.store.db, lead18d)!.archivedAt).toBeDefined();
        expect(getChat(h3.store.db, rev18d)!.archivedAt).toBeDefined();
        writeFileSync(gate18d, '');
        await h3.daemon.services.automations.retry('atr_18d_reg');
        await waitFor(
            () => h3.daemon.services.automations.getRun('atr_18d_reg')?.state === 'succeeded',
            '18d retried and unarchived parent chain'
        );
        expect(getChat(h3.store.db, lead18d)!.archivedAt).toBeUndefined();
        expect(getChat(h3.store.db, rev18d)!.archivedAt).toBeUndefined();
    });

    test('shares queued wait for thread continues, runs step first after crash pause, drops own queued messages on end, keeps threads that failed for good, and retries abandoned chats in fresh chats', async () => {
        // 1. Thread continue respects person-paused queue (`22a`), cancel drops run's queued message keeping person's (`22c`).
        const gate1 = join(tempDir('auto-22ac'), 'go');
        let asked = false;
        const h1 = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn: Turn) {
                        yield { type: 'session', sessionId: `s-${turn.number}` };
                        const prompt = turn.options.prompt;
                        if (prompt.includes('Lead goes')) yield* turn.call('automation_done', { result: 'led' });
                        else if (prompt.includes('Review one')) {
                            yield { type: 'text', delta: 'old review', done: true };
                            yield { type: 'done', result: 'old review' };
                            return;
                        } else if (prompt.includes('Person asks')) {
                            asked = true;
                            await latch().wait(turn.options.signal);
                            return;
                        }
                        yield { type: 'done' };
                    })
                ),
                automations: FAST_AUTO,
            }
        );
        harnesses.push(h1);
        const p1 = h1.openRepo();
        await h1.daemon.services.automations.start({
            runId: 'atr_22ac',
            projectId: p1.id,
            document: {
                name: 'Thread Paused Queue',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    { agent: 'lead', do: 'Lead goes' },
                    { agent: 'rev', thread_of: 'lead', do: 'Review one' },
                    { script: 'w', run: `while [ ! -f "${gate1}" ]; do sleep 0.02; done`, if_fails: 'stop' },
                    { agent: 'again', continue: 'rev', do: 'Review two' },
                ],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => h1.daemon.services.automations.getRun('atr_22ac')?.steps[2]?.state === 'running',
            'gate running'
        );
        const revId = h1.daemon.services.automations.getRun('atr_22ac')!.steps[1]!.chatId!;
        h1.ok('chat.send', { chatId: revId, text: 'Person asks' });
        await waitFor(() => asked, 'person asks running');
        h1.ok('chat.send', { chatId: revId, text: 'For later', mode: 'queue' });
        h1.ok('run.cancel', { runId: getChat(h1.store.db, revId)!.orchestratorRunId! });
        await waitFor(() => getChat(h1.store.db, revId)!.queuePaused === 'stopped', 'rev queue stopped');
        writeFileSync(gate1, '');
        await waitFor(
            () => h1.daemon.services.automations.getRun('atr_22ac')?.state === 'waiting_user',
            'thread continue waits on paused queue'
        );
        expect(h1.daemon.services.automations.getRun('atr_22ac')!.waitingReason).toContain('paused');
        await h1.daemon.services.automations.cancel('atr_22ac', 'cancel');
        const leftQueue = getChat(h1.store.db, revId)!.queue ?? [];
        expect(leftQueue.map(item => item.text)).toEqual(['For later']);
        expect(getChat(h1.store.db, revId)!.queuePaused).toBe('stopped');

        // 2. Crash pause (`failed`) sends step retry first and person's message second (`22b`).
        const order22b: string[] = [];
        let crashOnce = true;
        const h2 = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn: Turn) {
                        yield { type: 'session', sessionId: `s-${turn.number}` };
                        const prompt = turn.options.prompt;
                        if (prompt.includes('For later')) {
                            order22b.push('person-later');
                            yield { type: 'done' };
                            return;
                        }
                        if (crashOnce) {
                            crashOnce = false;
                            await Bun.sleep(100);
                            throw new EngineFailure('boom');
                        }
                        order22b.push('step-retry');
                        yield* turn.call('automation_done', { result: 'recovered' });
                        yield { type: 'done' };
                    })
                ),
                automations: FAST_AUTO,
            }
        );
        harnesses.push(h2);
        const p2 = h2.openRepo();
        await h2.daemon.services.automations.start({
            runId: 'atr_22b_reg',
            projectId: p2.id,
            document: {
                name: 'Crash Queue Order',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [{ agent: 'lead', do: 'Crash once' }],
            },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(
            () => Boolean(h2.daemon.services.automations.getRun('atr_22b_reg')?.rootChatId) && !crashOnce,
            'crash turn started'
        );
        const lead2 = h2.daemon.services.automations.getRun('atr_22b_reg')!.rootChatId!;
        h2.ok('chat.send', { chatId: lead2, text: 'For later', mode: 'queue' });
        await waitFor(
            () => h2.daemon.services.automations.getRun('atr_22b_reg')?.state === 'succeeded',
            '22b succeeded'
        );
        await waitFor(() => order22b.length === 2, 'person message runs after retry');
        expect(order22b).toEqual(['step-retry', 'person-later']);

        // 3. A thread that failed for good stays so on retry, and the next step of its parent is told (`23c`),
        //    and retry of an older failed run whose chat was later force-cancelled takes a fresh chat (`23a`).
        const gate23c = join(tempDir('auto-23c'), 'go');
        const ok23c = join(tempDir('auto-23c'), 'ok');
        const holdPerson23c = latch();
        let breakRev = true;
        let revRetried = false;
        let close23c = '';
        let failFirst23a = true;
        let stuck23a = false;
        let nowMs = 1_700_000_000_000;
        const h3 = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn: Turn) {
                        yield { type: 'session', sessionId: `s-${turn.number}` };
                        const prompt = turn.options.prompt;
                        if (prompt.includes('Lead23c')) yield* turn.call('automation_done', { result: 'led' });
                        else if (prompt.includes('Busy person')) {
                            await holdPerson23c.wait(turn.options.signal);
                            return;
                        } else if (prompt.includes('Rev23c') || prompt.includes('"rev" crashed')) {
                            if (breakRev) throw new EngineFailure('down');
                            revRetried = true;
                            yield { type: 'text', delta: 'good review', done: true };
                            yield { type: 'done', result: 'good review' };
                            return;
                        } else if (prompt.includes('Close23c')) {
                            close23c = prompt;
                            yield* turn.call('automation_done', { result: 'closed' });
                        } else if (prompt.includes('Same23a')) {
                            if (failFirst23a) {
                                failFirst23a = false;
                                yield* turn.call('automation_stop', { reason: 'nope', failed: true });
                                yield { type: 'done' };
                                return;
                            }
                            if (stuck23a) {
                                stuck23a = false;
                                await new Promise(() => undefined);
                            }
                            yield* turn.call('automation_done', { result: 'ok' });
                        }
                        yield { type: 'done' };
                    })
                ),
                automations: { ...FAST_AUTO, now: () => nowMs, forceCancelAfterMs: 300, stoppingPollMs: 20 },
            }
        );
        harnesses.push(h3);
        const p3 = h3.openRepo();

        // 23c
        await h3.daemon.services.automations.start({
            runId: 'atr_23c_reg',
            projectId: p3.id,
            document: {
                name: 'Dropped Failure Report',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    { agent: 'lead', do: 'Lead23c' },
                    { script: 'w', run: 'sleep 0.2', if_fails: 'stop' },
                    {
                        parallel: [
                            { agent: 'rev', thread_of: 'lead', do: 'Rev23c' },
                            {
                                script: 'chk',
                                run: `while [ ! -f "${gate23c}" ]; do sleep 0.02; done; test -f "${ok23c}"`,
                                if_fails: 'stop',
                            },
                        ],
                    },
                    { agent: 'close', continue: 'lead', do: 'Close23c' },
                ],
            },
            trigger: { type: 'manual', firedAt: nowMs },
        });
        await waitFor(
            () => h3.daemon.services.automations.getRun('atr_23c_reg')?.steps[1]?.state === 'running',
            '23c wait step running'
        );
        const lead23c = h3.daemon.services.automations.getRun('atr_23c_reg')!.rootChatId!;
        h3.ok('chat.send', { chatId: lead23c, text: 'Busy person' });
        await waitFor(
            () => h3.daemon.services.automations.getRun('atr_23c_reg')?.steps[2]?.state === 'failed',
            '23c rev failed'
        );
        await Bun.sleep(100);
        writeFileSync(gate23c, '');
        await waitFor(() => h3.daemon.services.automations.getRun('atr_23c_reg')?.state === 'failed', '23c failed');
        breakRev = false;
        writeFileSync(ok23c, '');
        holdPerson23c.release();
        await h3.daemon.services.automations.retry('atr_23c_reg');
        await waitFor(() => h3.daemon.services.automations.getRun('atr_23c_reg')?.state === 'succeeded', '23c retried');
        expect(revRetried).toBe(false);
        expect(close23c).toContain('rev (failed): down');

        // 23a
        const doc23a: AutomationDocument = {
            name: 'Abandon Retry',
            triggers: [{ type: 'manual' }],
            where: { checkout: 'existing', chat: 'same' },
            flow: [{ agent: 'lead', do: 'Same23a' }],
        };
        await h3.daemon.services.automations.start({
            runId: 'atr_23a_reg0',
            projectId: p3.id,
            subject: 'sub-23a',
            document: doc23a,
            trigger: { type: 'manual', firedAt: nowMs },
        });
        await waitFor(() => h3.daemon.services.automations.getRun('atr_23a_reg0')?.state === 'failed', '23a0 failed');
        const abandonedChat = h3.daemon.services.automations.getRun('atr_23a_reg0')!.rootChatId!;
        stuck23a = true;
        await h3.daemon.services.automations.start({
            runId: 'atr_23a_reg1',
            projectId: p3.id,
            subject: 'sub-23a',
            document: doc23a,
            trigger: { type: 'manual', firedAt: nowMs },
        });
        await waitFor(() => !stuck23a, '23a1 stuck');
        const c1 = h3.daemon.services.automations.cancel('atr_23a_reg1', 'stop');
        await waitFor(
            () => h3.daemon.services.automations.getRun('atr_23a_reg1')?.state === 'stopping',
            '23a1 stopping'
        );
        nowMs += 500;
        await h3.daemon.services.automations.cancel('atr_23a_reg1', 'force');
        await c1;
        await h3.daemon.services.automations.retry('atr_23a_reg0');
        await waitFor(
            () => h3.daemon.services.automations.getRun('atr_23a_reg0')?.state === 'succeeded',
            '23a0 retried in fresh chat'
        );
        expect(h3.daemon.services.automations.getRun('atr_23a_reg0')!.rootChatId).not.toBe(abandonedChat);
    });

    test('retried steps start anew on each attempt without including pause time while run workMs stays accurate', async () => {
        // 1. Explicit retry of a failed script step after a 60s pause.
        let nowMs = 1_700_000_000_000;
        let allowScriptPass = false;
        const h1 = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn: Turn) {
                        yield { type: 'session', sessionId: `s-${turn.number}` };
                        nowMs += 100;
                        yield* turn.call('automation_done', { result: 'step1 done' });
                        yield { type: 'done' };
                    })
                ),
                automations: {
                    ...FAST_AUTO,
                    now: () => nowMs,
                },
            }
        );
        harnesses.push(h1);
        const p1 = h1.openRepo();
        const marker = join(p1.path, 'pass.flag');
        await h1.daemon.services.automations.start({
            runId: 'atr_retry_timing_script',
            projectId: p1.id,
            document: {
                name: 'Retry Script Timing',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [
                    { agent: 'prep', do: 'Prepare' },
                    { script: 'check', name: 'Check flag', run: `test -f "${marker}"`, if_fails: 'stop' },
                ],
            },
            trigger: { type: 'manual', firedAt: nowMs },
        });
        await waitFor(
            () => h1.daemon.services.automations.getRun('atr_retry_timing_script')?.state === 'failed',
            'script failed first attempt'
        );
        const failedRun = h1.daemon.services.automations.getRun('atr_retry_timing_script')!;
        const firstStart = failedRun.steps[1]!.startedAt!;
        const workBeforePause = failedRun.workMs;
        expect(firstStart).toBeGreaterThanOrEqual(1_700_000_000_000);
        expect(workBeforePause).toBe(100);

        // Simulate a 60-second pause while the run sits failed, then allow the script to pass and retry.
        nowMs += 60_000;
        const retryAt = nowMs;
        allowScriptPass = true;
        if (allowScriptPass) writeFileSync(marker, 'ok\n');
        await h1.daemon.services.automations.retry('atr_retry_timing_script');
        await waitFor(
            () => h1.daemon.services.automations.getRun('atr_retry_timing_script')?.state === 'succeeded',
            'script succeeded on retry'
        );
        const retriedRun = h1.daemon.services.automations.getRun('atr_retry_timing_script')!;
        const retriedStep = retriedRun.steps[1]!;
        expect(retriedStep.startedAt).toBe(retryAt);
        expect(retriedStep.startedAt).toBeGreaterThan(firstStart);
        expect(retriedStep.finishedAt! - retriedStep.startedAt!).toBeLessThan(1_000);
        // Run workMs excludes the 60s pause while failed and keeps the prior active work.
        expect(retriedRun.workMs).toBe(workBeforePause);

        // 2. Explicit retry of a failed agent step + automatic crash retry start each attempt anew.
        let agentNow = 1_700_100_000_000;
        let agentAttempts = 0;
        const h2 = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn: Turn) {
                        yield { type: 'session', sessionId: `s-${turn.number}` };
                        agentAttempts += 1;
                        if (agentAttempts === 1) {
                            agentNow += 50;
                            throw new EngineFailure('crash 1');
                        }
                        if (agentAttempts === 2) {
                            agentNow += 60;
                            throw new EngineFailure('crash 2');
                        }
                        if (agentAttempts === 3) {
                            agentNow += 70;
                            throw new EngineFailure('crash 3');
                        }
                        // On explicit retry: attempt 4 crashes once, then attempt 5 succeeds after retry pause.
                        if (agentAttempts === 4) {
                            agentNow += 40;
                            throw new EngineFailure('crash 4');
                        }
                        agentNow += 80;
                        yield* turn.call('automation_done', { result: 'finally ok' });
                        yield { type: 'done' };
                    })
                ),
                automations: {
                    ...FAST_AUTO,
                    retryDelayMs: 30,
                    now: () => agentNow,
                },
            }
        );
        harnesses.push(h2);
        const p2 = h2.openRepo();
        const attemptStarts: number[] = [];
        const unsub = h2.daemon.services.automations.subscribe(event => {
            if (event.type === 'step.updated' && event.step?.state === 'running' && event.step.startedAt) {
                attemptStarts.push(event.step.startedAt);
            }
        });
        try {
            await h2.daemon.services.automations.start({
                runId: 'atr_retry_timing_agent',
                projectId: p2.id,
                document: {
                    name: 'Retry Agent Timing',
                    triggers: [{ type: 'manual' }],
                    where: { checkout: 'existing' },
                    flow: [{ agent: 'worker', name: 'Worker', do: 'Do work' }],
                },
                trigger: { type: 'manual', firedAt: agentNow },
            });
            await waitFor(
                () => h2.daemon.services.automations.getRun('atr_retry_timing_agent')?.state === 'failed',
                'agent failed after 3 attempts'
            );
            const afterFail = h2.daemon.services.automations.getRun('atr_retry_timing_agent')!;
            // Crash retries each started anew at strictly later timestamps.
            expect(attemptStarts.length).toBeGreaterThanOrEqual(3);
            expect(attemptStarts[1]!).toBeGreaterThan(attemptStarts[0]!);
            expect(attemptStarts[2]!).toBeGreaterThan(attemptStarts[1]!);
            expect(afterFail.workMs).toBe(50 + 60 + 70);

            // Pause 120s while failed, then retry.
            agentNow += 120_000;
            const retryStart = agentNow;
            await h2.daemon.services.automations.retry('atr_retry_timing_agent');
            await waitFor(
                () => h2.daemon.services.automations.getRun('atr_retry_timing_agent')?.state === 'succeeded',
                'agent succeeded on retry'
            );
            const finalRun = h2.daemon.services.automations.getRun('atr_retry_timing_agent')!;
            const finalStep = finalRun.steps[0]!;
            // Attempt 5 started after attempt 4's 40ms work and after the 120s pause.
            expect(finalStep.startedAt).toBe(retryStart + 40);
            expect(finalStep.finishedAt! - finalStep.startedAt!).toBe(80);
            // Total active work is 50+60+70 (first run) + 40+80 (retry) = 300ms, excluding the 120s pause.
            expect(finalRun.workMs).toBe(300);
        } finally {
            unsub();
        }
    });

    test('mid-turn kill recovery keeps header workMs and step duration aligned, preserves costBefore baseline, and uses plain replacement reasons without raw IDs', async () => {
        // 1. Mid-turn kill recovery: pre-kill stream activity is preserved, downtime is excluded from BOTH run.workMs and step duration,
        //    and driver passes `costBefore: 0` on resume so ACP cost reporting is not lost across restart.
        let nowMs = 1_700_200_000_000;
        const holdMidTurn = latch();
        const engine1 = new ScriptEngine(async function* (turn: Turn) {
            turn.options.onSessionCost?.('sess_kill_cost', 0);
            yield { type: 'session', sessionId: 'sess_kill_cost' };
            yield { type: 'text', delta: 'working before kill', done: true };
            await holdMidTurn.wait(turn.options.signal);
            yield { type: 'done' };
        });
        const h1 = await startHarness(
            {},
            {
                engines: scriptEngines(engine1),
                automations: { ...FAST_AUTO, now: () => nowMs },
            }
        );
        harnesses.push(h1);
        const p1 = h1.openRepo();

        await h1.daemon.services.automations.start({
            runId: 'atr_kill_align',
            projectId: p1.id,
            document: {
                name: 'Kill Alignment',
                triggers: [{ type: 'manual' }],
                where: { checkout: 'existing' },
                flow: [{ agent: 'work', name: 'Work', do: 'Do mid-turn work' }],
            },
            trigger: { type: 'manual', firedAt: nowMs },
        });

        await waitFor(() => {
            const run = h1.daemon.services.automations.getRun('atr_kill_align');
            const chatId = run?.rootChatId;
            const agentRunId = chatId ? getChat(h1.store.db, chatId)?.orchestratorRunId : undefined;
            return (
                agentRunId !== undefined &&
                listItems(h1.store.db, agentRunId, 0).some(
                    item => item.body.kind === 'assistant' && item.body.text.includes('working before kill')
                )
            );
        }, 'stream item written before kill');

        const rootChat1 = h1.daemon.services.automations.getRun('atr_kill_align')!.rootChatId!;
        const agentRunId1 = getChat(h1.store.db, rootChat1)!.orchestratorRunId!;
        await h1.stop();

        // Simulate a hard kill at t0 + 22s, when the clock was last saved, followed by a 3s restart gap. What the new start of the daemon writes (t0 + 25s) is no work.
        const db = openDatabase(join(h1.config.dataDir, 'clowdy.db'));
        try {
            const stored = getStoredAutomationRun(db, 'atr_kill_align')!;
            stored.run.workMs = 22_000;
            stored.run.workStartedAt = nowMs + 22_000;
            updateAutomationRun(db, stored);
            db.query('UPDATE stream_items SET at = ? WHERE run_id = ?').run(nowMs + 25_000, agentRunId1);
            db.query('UPDATE runs SET created_at = ?, started_at = ?, finished_at = NULL WHERE id = ?').run(
                nowMs,
                nowMs,
                agentRunId1
            );
        } finally {
            db.close();
        }

        nowMs += 25_000; // Restart 3s after last activity (22s pre-kill work, 3s downtime).
        let seenCostBefore: number | undefined = -1;
        let seenResumePrompt = '';
        const engine2 = new ScriptEngine(async function* (turn: Turn) {
            seenCostBefore = turn.options.costBefore;
            seenResumePrompt = turn.options.prompt;
            yield { type: 'session', sessionId: turn.options.resumeSessionId ?? 'sess_kill_cost' };
            nowMs += 19_000; // 19s of resumed work.
            yield { type: 'usage', inputTokens: 158_000, outputTokens: 500, costUsd: 0.42 };
            yield* turn.call('automation_done', { result: 'finished after kill' });
            yield { type: 'done', result: 'finished after kill' };
        });
        const h2 = await restartHarness(h1, {
            engines: scriptEngines(engine2),
            automations: { ...FAST_AUTO, now: () => nowMs },
        });
        harnesses.push(h2);

        await waitFor(
            () => h2.daemon.services.automations.getRun('atr_kill_align')?.state === 'succeeded',
            'run to succeed after kill recovery'
        );
        const finalRun = h2.daemon.services.automations.getRun('atr_kill_align')!;
        const finalStep = finalRun.steps[0]!;
        expect(seenCostBefore).toBe(0);
        expect(seenResumePrompt).toContain('repeat what was not finished');
        expect(finalRun.workMs).toBe(41_000);
        expect(finalStep.finishedAt! - finalStep.startedAt!).toBe(41_000);
        expect(finalStep.usage).toEqual({
            inputTokens: 158_000,
            cacheReadTokens: 0,
            outputTokens: 500,
            costUsd: 0.42,
        });

        // 2. Overlap replacement reason and preparing waitingReason never expose raw atr_/cht_/run_ IDs.
        const holdOlder = latch();
        const h3 = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn: Turn) {
                        yield { type: 'session', sessionId: `s-${turn.number}` };
                        if (turn.options.prompt.includes('First overlap')) {
                            await holdOlder.wait(turn.options.signal);
                            return;
                        }
                        yield* turn.call('automation_done', { result: 'second done' });
                        yield { type: 'done' };
                    })
                ),
                automations: FAST_AUTO,
            }
        );
        harnesses.push(h3);
        const p3 = h3.openRepo();
        const seenWaiting: string[] = [];
        const unsub = h3.daemon.services.automations.subscribe(ev => {
            if (ev.run.id === 'atr_overlap_new' && ev.run.waitingReason) seenWaiting.push(ev.run.waitingReason);
        });
        try {
            await h3.daemon.services.automations.start({
                runId: 'atr_overlap_old',
                projectId: p3.id,
                subject: 'sub-plain-reason',
                document: {
                    name: 'Plain Reasons',
                    triggers: [{ type: 'manual' }],
                    where: { checkout: 'existing', chat: 'same' },
                    flow: [{ agent: 'lead', do: 'First overlap' }],
                },
                trigger: { type: 'manual', firedAt: Date.now() },
            });
            await waitFor(
                () => h3.daemon.services.automations.getRun('atr_overlap_old')?.steps[0]?.state === 'running',
                'old run running'
            );
            await h3.daemon.services.automations.start({
                runId: 'atr_overlap_new',
                projectId: p3.id,
                subject: 'sub-plain-reason',
                document: {
                    name: 'Plain Reasons',
                    triggers: [{ type: 'manual' }],
                    where: { checkout: 'existing', chat: 'same' },
                    flow: [{ agent: 'lead', do: 'Second overlap' }],
                },
                trigger: { type: 'manual', firedAt: Date.now() },
            });
            await waitFor(
                () => h3.daemon.services.automations.getRun('atr_overlap_new')?.state === 'succeeded',
                'new run succeeded'
            );
            const replaced = h3.daemon.services.automations.getRun('atr_overlap_old')!;
            expect(replaced.state).toBe('cancelled');
            expect(replaced.error).toBe('A newer run replaced this one');
            expect(seenWaiting.every(reason => !/\b(?:atr|cht|run)_/.test(reason))).toBe(true);
        } finally {
            unsub();
        }
    });
});
