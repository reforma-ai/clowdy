import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { NoAnswer } from '../src/backend/automations/deviceRuns';
import { getChat } from '../src/db/chats';
import { type CloudAutomations, cloudAutomations } from './automation-cloud-fixture';
import { closeFixtures } from './backend-workspace-fixture';
import { cleanTempDirs, restartHarness, startHarness, tempDir, waitFor } from './helpers';
import { json } from './shared-device-fixture';

afterEach(closeFixtures);
afterAll(cleanTempDirs);

const long = { flow: [{ script: 'work', run: 'sleep 60' }] };

describe('a run', () => {
    test('that is cancelled while the device is away stops when it is back', async () => {
        const c = await cloudAutomations();
        const automation = await c.create(long);
        const { id } = await c.start(automation.id);
        await c.until(id, 'running');
        c.leave();
        expect(c.ok(await c.request(c.bob.credential.token, 'POST', `automation-runs/${id}/cancel`, {}))).toMatchObject(
            { state: 'running', device: { online: false }, cancelRequestedAt: expect.any(Number) }
        );
        await Bun.sleep(300);
        expect(c.onDevice(id)?.state).toBe('running');
        await c.comeBack();
        expect(await c.until(id, 'cancelled')).toMatchObject({ cancelledBy: { name: 'Bob Member' } });
        expect(c.onDevice(id)?.state).toBe('cancelled');
        expect(await c.store.db.read(tx => tx.all('SELECT * FROM automation_stops'))).toEqual([]);
    });

    test('that goes on while the device is away is read from the last number when it is back', async () => {
        const c = await cloudAutomations();
        const flag = join(tempDir('automation-flag'), 'go');
        const automation = await c.create({
            flow: [
                { script: 'first', run: `while [ ! -f '${flag}' ]; do sleep 0.05; done` },
                { script: 'second', run: 'echo second' },
            ],
        });
        const { id } = await c.start(automation.id);
        await c.until(id, run => run.currentSteps[0]?.stepId === 'first');
        c.leave();
        writeFileSync(flag, '');
        await waitFor(() => c.onDevice(id)?.state === 'succeeded', 'the device to finish', 15_000);
        expect((await c.run(id)).state).toBe('running');
        const after: number[] = [];
        const progress = c.device.progress.bind(c.device);
        c.device.progress = (machineId, spaceId, question, signal) => {
            after.push(question.runs[0]!.after);
            return progress(machineId, spaceId, question, signal);
        };
        await c.comeBack();
        expect(await c.until(id, 'succeeded')).toMatchObject({ stepsDone: 2 });
        expect(after[0]).toBeGreaterThan(0);
    });

    test('ends when access is taken away, and the stop still arrives', async () => {
        const c = await cloudAutomations();
        const automation = await c.create(long);
        const { id } = await c.start(automation.id);
        await c.until(id, 'running');
        await c.store.db.write(tx =>
            tx.execute('DELETE FROM organization_resource_access WHERE "resourceType"=$1', ['machine'])
        );
        c.runner.wake();
        expect(await c.until(id, 'failed')).toMatchObject({ failure: 'access_lost' });
        await waitFor(() => c.onDevice(id)?.state === 'cancelled', 'the device to stop it', 15_000);
        // What is left of the way to the device does nothing else.
        for (const what of ['progress', 'start', 'retry', 'stop'] as const) {
            const ask = (c.device as unknown as { ask: (...args: unknown[]) => Promise<unknown> }).ask.bind(c.device);
            const body = what === 'stop' ? { runs: [] } : { runs: [{ runId: id, after: 0 }], waitMs: 0 };
            if (what !== 'stop')
                expect(
                    await ask({ stop: true }, c.machineId, what, body, { parse: (each: unknown) => each }).catch(
                        error => error
                    )
                ).toBeInstanceOf(NoAnswer);
        }
    });

    test('that the engine cannot stop while it shuts down is not told as stopped', async () => {
        const c = await cloudAutomations();
        const automation = await c.create(long);
        const { id } = await c.start(automation.id);
        await c.until(id, 'running');
        const engine = c.h.daemon.services.automations as unknown as { stopped: boolean };
        const stop = () => c.device.stop(c.machineId, { runs: [{ runId: id, reason: 'over' }] });
        engine.stopped = true;
        expect(await stop()).toEqual([]);
        expect(c.onDevice(id)?.cancelRequestedAt).toBeUndefined();
        await c.request(c.admin, 'POST', `automation-runs/${id}/cancel`, {});
        await Bun.sleep(300);
        expect(await c.store.db.read(tx => tx.all('SELECT "runId" FROM automation_stops'))).toEqual([{ runId: id }]);
        engine.stopped = false;
        await c.until(id, 'cancelled');
        expect(await stop()).toEqual([id]);
    });

    test('tells why it failed in words without a place of the device, which keeps the whole error', async () => {
        const c = await cloudAutomations();
        const automation = await c.create();
        const first = await c.start(automation.id);
        await c.until(first.id, 'succeeded');
        const folder = c.onDevice(first.id)!.folderPath;
        rmSync(join(folder, '.git/worktrees'), { recursive: true, force: true });
        writeFileSync(join(folder, '.git/worktrees'), '');
        const second = await c.start(automation.id);
        const failed = await c.until(second.id, 'failed');
        expect(failed.error).toBe('The device could not prepare the folder');
        expect(c.onDevice(second.id)!.error).toContain('.git/worktrees');
    });

    test('of a Space that is deleted stops on the device', async () => {
        const c = await cloudAutomations();
        const automation = await c.create(long);
        const { id } = await c.start(automation.id);
        await c.until(id, 'running');
        expect((await c.f.call(c.admin, `/v1/spaces/${c.space.id}`, 'DELETE')).status).toBe(200);
        await waitFor(() => c.onDevice(id)?.state === 'cancelled', 'the device to stop it', 15_000);
        for (const table of ['automations', 'automation_versions', 'automation_schedules', 'automation_runs'])
            expect(await c.store.db.read(tx => tx.all(`SELECT * FROM ${table}`))).toEqual([]);
    });

    test('the device no longer knows ends with that reason', async () => {
        const c = await cloudAutomations();
        const automation = await c.create(long);
        const { id } = await c.start(automation.id);
        await c.until(id, 'running');
        c.h.store.db.query('DELETE FROM automation_cloud_runs WHERE run_id=?').run(id);
        c.leave();
        await c.comeBack();
        expect(await c.until(id, 'failed')).toMatchObject({ failure: 'run_lost' });
        await c.h.daemon.services.automations.cancel(id, 'over');
    });

    test('tells its tokens, cost and pull requests, those of the Usage page', async () => {
        const c = await cloudAutomations({
            script: async function* (turn) {
                yield { type: 'usage', inputTokens: 100, cache: { readTokens: 40 }, outputTokens: 20, costUsd: 0.5 };
                yield* turn.call('chat_output_add', { output: 'https://github.com/acme/app/pull/7' });
                yield { type: 'usage', inputTokens: 10, outputTokens: 2, costUsd: 0.25 };
                yield* turn.call('automation_done', { result: 'Done' });
                yield { type: 'done' };
            },
        });
        const automation = await c.create({
            flow: [
                { agent: 'one', do: 'Do it' },
                { agent: 'two', do: 'Do more' },
            ],
        });
        const { id } = await c.start(automation.id);
        const run = await c.until(id, 'succeeded');
        const totals = c.h.store.db
            .query(
                'SELECT SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(cost_usd) AS cost FROM usage_totals'
            )
            .get() as { input: number; output: number; cost: number };
        expect(run.usage).toMatchObject({
            inputTokens: totals.input,
            outputTokens: totals.output,
            costUsd: totals.cost,
        });
        expect(run.usage!.costUsd).toBeGreaterThan(0);
        expect(run.usage!.incomplete).toBeUndefined();
        const sum = run.steps.reduce((total, step) => total + (step.usage?.inputTokens ?? 0), 0);
        expect(sum).toBe(totals.input);
        expect(run.steps.every(step => step.usage && step.usage.inputTokens > 0)).toBe(true);
        expect(run.pullRequests).toEqual([expect.objectContaining({ url: 'https://github.com/acme/app/pull/7' })]);
    });

    test('marks a cost that an agent did not tell', async () => {
        const c = await cloudAutomations({
            script: async function* (turn) {
                yield { type: 'usage', inputTokens: 100, outputTokens: 20 };
                yield* turn.call('automation_done', { result: 'Done' });
                yield { type: 'done' };
            },
        });
        const automation = await c.create({ flow: [{ agent: 'one', do: 'Do it' }] });
        const { id } = await c.start(automation.id);
        expect((await c.until(id, 'succeeded')).usage).toMatchObject({ inputTokens: 100, incomplete: true });
    });
});

describe('what members reach on the device', () => {
    test('only Cloud starts, follows and stops its runs there', async () => {
        const c = await cloudAutomations();
        const automation = await c.create(long);
        const { id } = await c.start(automation.id);
        await c.until(id, 'running');
        const bodies = {
            start: { runId: 'atr_theirs', projectId: c.projectId, document: c.document(), roleIds: {} },
            retry: { runId: id },
            progress: { runs: [{ runId: id, after: 0 }], waitMs: 0 },
            stop: { runs: [{ runId: id, reason: 'Mine' }] },
        };
        for (const [what, body] of Object.entries(bodies)) {
            const target = `automations/cloud-runs/${what}`;
            for (const token of [c.admin, c.bob.credential.token]) {
                expect((await c.open(token, target, json(body))).ok).toBe(false);
                expect((await c.f.remote(token, target, 'POST', json(body))).ok).toBe(false);
            }
            expect((await c.h.fetch(`/v1/${target}`, json(body))).ok).toBe(false);
        }
        expect(c.onDevice(id)?.state).toBe('running');
        expect(c.onDevice('atr_theirs')).toBeUndefined();
    });

    test('the chat and the log of a step open to the Space, without the place of the log', async () => {
        const c = await cloudAutomations({
            script: async function* (turn) {
                yield { type: 'text', delta: 'Looked at it', done: true };
                yield* turn.call('automation_done', { result: 'Done' });
                yield { type: 'done' };
            },
        });
        const automation = await c.create({
            flow: [
                { script: 'work', run: 'echo from the script' },
                { agent: 'look', do: 'Do it' },
            ],
        });
        const { id } = await c.start(automation.id);
        const run = await c.until(id, 'succeeded');
        const log = `automation-runs/${id}/steps/work/log?tail=200`;
        const asBob = await c.open(c.bob.credential.token, log);
        expect(asBob.status).toBe(200);
        const body = (await asBob.json()) as Record<string, unknown>;
        expect(JSON.stringify(body)).toContain('from the script');
        expect(body.logPath).toBeUndefined();
        expect(JSON.stringify(body)).not.toContain(c.h.config.dataDir);
        expect((await c.open(c.dan.credential.token, log)).status).toBe(404);

        const chatId = run.steps.find(({ stepId }) => stepId === 'look')!.chatId!;
        const items = await c.open(c.bob.credential.token, `chats/${chatId}/items`);
        expect(await items.text()).toContain('Looked at it');
        expect((await c.open(c.dan.credential.token, `chats/${chatId}/items`)).status).toBe(404);
        // A run of the device itself is none of theirs.
        const { automations } = c.h.daemon.services;
        const own = await automations.start({
            runId: 'atr_own',
            projectId: run.projectId!,
            document: { ...c.document(), flow: [{ script: 'work', run: 'echo secret' }] },
            trigger: { type: 'manual', firedAt: Date.now() },
        });
        await waitFor(() => automations.getRun(own.id)?.state === 'succeeded', 'the own run');
        expect((await c.open(c.bob.credential.token, 'automation-runs/atr_own/steps/work/log')).status).toBe(404);
        const ownLog = (await (await c.h.fetch('/v1/automation-runs/atr_own/steps/work/log')).json()) as {
            logPath: string;
        };
        expect(existsSync(ownLog.logPath)).toBe(true);
    });

    test('a question is in Cloud, and an answer by a member goes on with the run', async () => {
        const c: CloudAutomations = await cloudAutomations({
            script: async function* (turn) {
                yield { type: 'session', sessionId: `s-${turn.number}` };
                if (turn.number === 1) {
                    yield* turn.call('ask_user', {
                        questions: [
                            {
                                id: 'way',
                                prompt: 'Which way?',
                                options: [
                                    { id: 'left', label: 'Left' },
                                    { id: 'right', label: 'Right' },
                                ],
                            },
                        ],
                    });
                    yield { type: 'done' };
                    return;
                }
                yield { type: 'text', delta: 'Went on', done: true };
                yield* turn.call('automation_done', { result: 'Done' });
                yield { type: 'done' };
            },
        });
        const automation = await c.create({ work: { ask: true }, flow: [{ agent: 'work', do: 'Go' }] });
        const { id } = await c.start(automation.id);
        const waiting = await c.until(id, 'waiting_user');
        expect(waiting.wait).toMatchObject({ for: 'person', stepId: 'work' });
        expect(waiting.wait).toMatchObject({
            question: { questions: [{ prompt: 'Which way?', options: ['Left', 'Right'] }] },
        });
        expect((await c.revision()).waitingRuns).toBe(1);
        const { chatId, question } = waiting.wait as { chatId: string; question: { questionId: string } };
        const { orchestratorRunId: runId } = getChat(c.h.store.db, chatId)!;
        expect(await (await c.open(c.bob.credential.token, `chats/${chatId}/items`)).text()).toContain(
            question.questionId
        );
        const answer = { type: 'run.answer', runId, questionId: question.questionId, answer: 'Left' };
        expect((await c.command(c.dan.credential.token, answer)).status).toBe(404);
        expect((await c.command(c.bob.credential.token, answer)).status).toBe(200);
        await c.until(id, 'succeeded');
        expect((await c.revision()).waitingRuns).toBe(0);
    });
});

test('a repository without a commit is worked on in its own folder', async () => {
    const c = await cloudAutomations({ repo: false });
    const empty = tempDir('empty-repository');
    Bun.spawnSync(['git', 'init', '-q', empty]);
    const { project } = c.h.ok('project.add', { name: 'Empty', folders: [empty] });
    const { automations } = c.h.daemon.services;
    await automations.start({
        runId: 'atr_empty',
        projectId: project.id,
        document: { ...c.document(), flow: [{ script: 'work', run: 'echo first > README.md' }] },
        trigger: { type: 'manual', firedAt: Date.now() },
    });
    await waitFor(() => automations.getRun('atr_empty')?.state === 'succeeded', 'the run', 10_000);
    expect(readFileSync(join(empty, 'README.md'), 'utf8')).toBe('first\n');
});

test('a thread that an agent opened counts for the step of that agent', async () => {
    const c: CloudAutomations = await cloudAutomations({
        script: async function* (turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            if (turn.options.prompt.includes('Side work')) yield { type: 'usage', inputTokens: 7, costUsd: 0.5 };
            else if (turn.number === 1) {
                yield { type: 'usage', inputTokens: 100, costUsd: 1 };
                yield* turn.call('thread_spawn', { title: 'Side', prompt: 'Side work' });
            } else {
                yield { type: 'usage', inputTokens: 1, costUsd: 0.25 };
                yield* turn.call('automation_done', { result: 'Done' });
            }
            yield { type: 'done' };
        },
    });
    const automation = await c.create({ flow: [{ agent: 'lead', do: 'Lead' }] });
    const { id } = await c.start(automation.id);
    const run = await c.until(id, 'succeeded');
    const total = c.engine.turns.reduce(
        (sum, { prompt }, index) => sum + (prompt.includes('Side work') ? 7 : index === 0 ? 100 : 1),
        0
    );
    expect(c.engine.prompts.some(prompt => prompt.includes('Side work'))).toBe(true);
    expect(run.usage!.inputTokens).toBe(total);
    expect(run.steps[0]!.usage).toMatchObject({ inputTokens: total });
});

test('the logs of scripts stay for 30 days after their run', async () => {
    let now = Date.now();
    const automations = { now: () => now };
    let h = await startHarness({}, { automations });
    const { id: projectId } = h.openRepo();
    await h.daemon.services.automations.start({
        runId: 'atr_logged',
        projectId,
        document: {
            name: 'Logged',
            triggers: [{ type: 'manual' }],
            where: { checkout: 'existing' },
            flow: [{ script: 'work', run: 'echo kept' }],
        },
        trigger: { type: 'manual', firedAt: now },
    });
    await waitFor(() => h.daemon.services.automations.getRun('atr_logged')?.state === 'succeeded', 'the run');
    const { logPath } = h.daemon.services.automations.getStepLog('atr_logged', 'work');
    for (const [days, kept] of [
        [29, true],
        [31, false],
    ] as const) {
        await h.stop();
        now = Date.now() + days * 24 * 60 * 60_000;
        h = await restartHarness(h, { automations });
        expect(existsSync(logPath!)).toBe(kept);
    }
    expect(h.daemon.services.automations.getRun('atr_logged')?.state).toBe('succeeded');
    await h.stop();
});
