import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { readDelegation, writeDelegation } from '../src/db/appSettings';
import { upsertChat } from '../src/db/chats';
import { openDatabase } from '../src/db/connection';
import {
    getWorkflowRun,
    getWorkflowSource,
    listWorkflowCalls,
    listWorkflowLogs,
    listWorkflowRuns,
} from '../src/db/workflowRuns';
import { readWorkflowConcurrency, writeWorkflowConcurrency } from '../src/db/workflowSettings';
import { Store } from '../src/store';
import { sandboxStats } from '../src/workflows/sandbox';
import { MAX_LOG_LINES, WorkflowService } from '../src/workflows/service';
import { NOTICE_RESULT_CHARS } from '../src/workflows/views';
import { cleanTempDirs, latch, tempDir, testConfig, waitFor } from './helpers';

import type { Database } from 'bun:sqlite';
import type { ClowdyEvent } from '@clowdy/protocol';
import type { Config } from '../src/config';
import type { ResolvedSelection, RunNotice, WorkerOutcome, WorkerRequest, WorkflowHost } from '../src/workflows/host';
import type { Delay } from '../src/workflows/service';
import type { JsonValue } from '../src/workflows/types';
import type { WorkflowStatus } from '../src/workflows/views';

afterAll(cleanTempDirs);

/**
 * A crash is simulated by dropping a service and its host, which leaves their evaluations hanging with an engine open each: the sandbox counts them and
 * its own tests, in the same process, expect none. So every service made here is shut down when its test ends. A shutdown records nothing, so what the
 * test saw of the database stands.
 */
const made: WorkflowService[] = [];

afterEach(async () => {
    await Promise.all(made.splice(0).map(service => service.shutdown()));
    expect(sandboxStats().open).toBe(0);
});

/* ----------------------------- A host that follows a script ----------------------------- */

type Behavior = (request: WorkerRequest, chatId: string) => WorkerOutcome | Promise<WorkerOutcome>;

const done =
    (value: JsonValue): Behavior =>
    (_request, chatId) => ({ kind: 'succeeded', value, chatId });

const failing =
    (error: string, transient = false): Behavior =>
    (_request, chatId) => ({ kind: 'failed', error, transient, chatId });

/** A worker that finishes when the test says so. */
class Gate {
    starts = 0;
    private settle!: (make: (chatId: string) => WorkerOutcome) => void;
    private readonly promise = new Promise<(chatId: string) => WorkerOutcome>(resolve => {
        this.settle = resolve;
    });

    readonly behavior: Behavior = async (_request, chatId) => {
        this.starts += 1;

        return (await this.promise)(chatId);
    };

    release(value: JsonValue): void {
        this.settle(chatId => ({ kind: 'succeeded', value, chatId }));
    }

    fail(error: string, transient = false): void {
        this.settle(chatId => ({ kind: 'failed', error, transient, chatId }));
    }
}

class ScriptedHost implements WorkflowHost {
    constructor(readonly prefix = 'cht_w') {}

    readonly executed: WorkerRequest[] = [];
    readonly aborted: string[] = [];
    readonly notices: RunNotice[] = [];
    readonly noticeHolds: boolean[] = [];
    readonly selected: unknown[] = [];
    /** What `notify` answers, in turn; `delivered` when it runs out. */
    verdicts: ('delivered' | 'abandoned' | 'retry')[] = [];
    /** The waits the service asked for, with a way to end each. A delay ends at once unless `holdDelays` is set. */
    readonly delays: { ms: number; release(): void }[] = [];
    holdDelays = false;
    live = 0;
    peak = 0;
    /** A worker that does not stop when it is told to: it ends when it ends, and answers late. */
    stubborn = false;
    selectFails: (options: { engine?: string }) => string | undefined = () => undefined;
    readonly folders = new Map<string, string>();
    private crashed = false;
    private chats = 0;
    private readonly rules: { match: string | RegExp; behavior: Behavior }[] = [];

    on(match: string | RegExp, behavior: Behavior): void {
        this.rules.push({ match, behavior });
    }

    /** Forgets what the workers were told to do, so a test can change its mind between two runs. */
    clearRules(): void {
        this.rules.length = 0;
    }

    /** The daemon dies: workers that were going never answer and nothing that comes after reaches the service. */
    crash(): void {
        this.crashed = true;
    }

    readonly delay: Delay = (ms, signal) =>
        new Promise((resolve, reject) => {
            const release = latch();

            this.delays.push({ ms, release: release.release });

            if (this.holdDelays) {
                release.wait(signal).then(resolve, reject);
            } else {
                resolve();
            }
        });

    select(_originChatId: string, options: { engine?: string; model?: string; effort?: string }): ResolvedSelection {
        this.selected.push(options);

        const failure = this.selectFails(options);

        if (failure) {
            throw new Error(failure);
        }

        return {
            engine: options.engine ?? 'fake',
            ...(options.model !== undefined && { model: options.model }),
            ...(options.effort !== undefined && { effort: options.effort }),
            mode: 'autopilot',
        };
    }

    originFolder(originChatId: string): string | undefined {
        return this.folders.get(originChatId);
    }

    notify(_originChatId: string, notice: RunNotice, hold = false): 'delivered' | 'abandoned' | 'retry' {
        this.notices.push(notice);
        this.noticeHolds.push(hold);

        return this.verdicts.shift() ?? 'delivered';
    }

    async execute(
        request: WorkerRequest,
        onChat: (chatId: string) => void,
        signal: AbortSignal
    ): Promise<WorkerOutcome> {
        if (this.crashed) {
            return new Promise(() => undefined);
        }

        this.executed.push(request);

        const chatId = `${this.prefix}${(this.chats += 1)}`;

        onChat(chatId);
        this.live += 1;
        this.peak = Math.max(this.peak, this.live);

        try {
            const rule = this.rules.find(({ match }) =>
                typeof match === 'string' ? match === request.prompt : match.test(request.prompt)
            );
            const behavior = rule?.behavior ?? done(`answer:${request.prompt}`);
            const stopped = new Promise<WorkerOutcome>(resolve => {
                const stop = () => {
                    this.aborted.push(request.prompt);
                    resolve({ kind: 'cancelled', chatId });
                };

                if (this.stubborn) {
                    return;
                }

                if (signal.aborted) {
                    stop();
                } else {
                    signal.addEventListener('abort', stop, { once: true });
                }
            });
            const outcome = await Promise.race([Promise.resolve(behavior(request, chatId)), stopped]);

            return this.crashed ? new Promise(() => undefined) : outcome;
        } finally {
            this.live -= 1;
        }
    }
}

/* ------------------------------------- A world to run in ------------------------------------- */

interface World {
    db: Database;
    store: Store;
    host: ScriptedHost;
    config: Config;
    service: WorkflowService;
    folder: string;
    events: ClowdyEvent[];
}

function seed(db: Database, folder: string, host: ScriptedHost): void {
    const project = db.query('INSERT INTO projects (id, name, task_prefix, created_at) VALUES (?, ?, ?, ?)');

    project.run('prj_1', 'One', 'ONE', 1);
    project.run('prj_2', 'Two', 'TWO', 2);

    for (const [id, projectId] of [
        ['cht_1', 'prj_1'],
        ['cht_2', 'prj_1'],
        ['cht_3', 'prj_2'],
    ]) {
        upsertChat(db, { id, projectId, title: id, mode: 'autopilot', createdAt: 1, updatedAt: 1 });
        host.folders.set(id, folder);
    }
}

function world(overrides: Partial<Config> = {}): World {
    const folder = tempDir();
    const db = openDatabase(join(tempDir(), 'clowdy.db'));
    const host = new ScriptedHost();

    seed(db, folder, host);

    return assemble(db, host, testConfig(overrides), folder);
}

function assemble(db: Database, host: ScriptedHost, config: Config, folder: string): World {
    const store = new Store(db);
    const events: ClowdyEvent[] = [];

    store.subscribe(batch => events.push(...batch));

    const service = new WorkflowService({ store, host, config, delay: host.delay });

    made.push(service);

    return { db, store, host, config, folder, events, service };
}

/** The daemon dies and starts again on the same database: the host and the service are dropped, a new pair is made, and the new service recovers. */
function restart(before: World, overrides: Partial<Config> = {}): World {
    before.host.crash();

    const host = new ScriptedHost(`${before.host.prefix}r`);

    for (const [chat, folder] of before.host.folders) {
        host.folders.set(chat, folder);
    }

    const after = assemble(before.db, host, { ...before.config, ...overrides }, before.folder);

    return after;
}

const META = "export const meta = { name: 'demo', description: 'A demo workflow' };\n";
const script = (body: string, meta = META) => `${meta}${body}`;

async function begin(w: World, source: string, extra: Record<string, unknown> = {}): Promise<string> {
    return (await w.service.start({ originChatId: 'cht_1', script: source, ...extra })).runId;
}

const isOver = (state: string) => state !== 'queued' && state !== 'running';

function ended(w: World, runId: string, timeoutMs = 4000): Promise<WorkflowStatus> {
    return waitFor(
        () => {
            const status = w.service.status(runId);

            return isOver(status.state) ? status : undefined;
        },
        `run ${runId} to end`,
        timeoutMs
    );
}

const rowsOf = (w: World, runId: string) => listWorkflowCalls(w.db, runId);
const resultOf = (status: WorkflowStatus): unknown => JSON.parse(status.result?.text ?? 'null');
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 20));

/** A cut that lands inside a surrogate pair leaves a lone code unit, which is not text. */
function hasLoneSurrogate(text: string): boolean {
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);

        if (code >= 0xd800 && code <= 0xdbff) {
            const next = text.charCodeAt(i + 1);

            if (next < 0xdc00 || next > 0xdfff) {
                return true;
            }

            i += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
            return true;
        }
    }

    return false;
}

/** The script a restart test runs: three calls one after the other through a single place, so the third has not started when the second is held. */
const THREE = script(`
    const results = await parallel([() => agent('A'), () => agent('B'), () => agent('C')]);
    return results.join('+');
`);

/* ------------------------------------------ Checks ------------------------------------------ */

describe('sequential and parallel (check 1)', () => {
    test('agent returns text, parallel keeps order and turns a throw into null, and the origin is told once', async () => {
        const w = world();
        const runId = await begin(
            w,
            script(`
                const first = await agent('one', { label: 'first' });
                const rest = await parallel([() => agent('two'), () => agent('three'), () => { throw new Error('nope') }]);
                phase('Wrap up');
                log('finished');
                return { first, rest };
            `)
        );
        const status = await ended(w, runId);

        expect(status.state).toBe('succeeded');
        expect(resultOf(status)).toEqual({ first: 'answer:one', rest: ['answer:two', 'answer:three', null] });
        expect(status.phase).toBe('Wrap up');
        expect(rowsOf(w, runId).map(call => [call.index, call.prompt, call.state, call.attempts])).toEqual([
            [0, 'one', 'succeeded', 1],
            [1, 'two', 'succeeded', 1],
            [2, 'three', 'succeeded', 1],
        ]);
        expect(rowsOf(w, runId)[0]).toMatchObject({ label: 'first', chats: ['cht_w1'] });
        expect(listWorkflowLogs(w.db, runId)).toMatchObject([{ message: 'finished', phase: 'Wrap up' }]);
        await waitFor(() => w.service.status(runId).notice === 'delivered', 'the notice to be recorded');
        expect(w.host.notices).toHaveLength(1);
        expect(w.host.notices[0]).toMatchObject({
            runId,
            name: 'demo',
            state: 'succeeded',
            calls: { total: 3, live: 3, replayed: 0, failed: 0 },
        });
        expect(JSON.parse(w.host.notices[0].result as string)).toEqual(resultOf(status));
    });

    test('a pipeline takes each item through its stages without a barrier', async () => {
        const w = world();
        const slow = new Gate();

        w.host.on('s1:a', slow.behavior);

        const runId = await begin(
            w,
            script(
                `return await pipeline(['a', 'b'], item => agent('s1:' + item), previous => agent('s2:' + previous))`
            )
        );

        // Item b is through both stages while item a is still in its first.
        await waitFor(
            () => w.host.executed.some(r => r.prompt === 's2:answer:s1:b'),
            'item b to reach its second stage'
        );
        expect(w.service.status(runId).state).toBe('running');
        slow.release('slow-a');

        const status = await ended(w, runId);

        expect(resultOf(status)).toEqual(['answer:s2:slow-a', 'answer:s2:answer:s1:b']);
    });

    test('every state change of a run and a call is published in the same commit as the row', async () => {
        const w = world();
        const runId = await begin(w, script(`return await agent('x')`));

        await ended(w, runId);

        const types = w.events.map(event => event.data.type);
        const states = w.events
            .filter(event => event.data.type === 'workflow.call.upserted')
            .map(event => (event.data as { call: { state: string } }).call.state);

        expect(types.filter(type => type === 'workflow.run.upserted').length).toBeGreaterThanOrEqual(2);
        // Queued when made, running with its worker (and again when the worker's chat is recorded on it), succeeded when it answers.
        expect(states[0]).toBe('queued');
        expect(states.at(-1)).toBe('succeeded');
        expect(new Set(states)).toEqual(new Set(['queued', 'running', 'succeeded']));
    });
});

describe('bounded concurrency (check 2)', () => {
    test('new runs capture the saved concurrency while existing runs retain theirs', async () => {
        const w = world({ workflowMaxConcurrentAgents: 3 });
        const gate = new Gate();
        w.host.on('hold', gate.behavior);
        const first = await begin(w, script(`return await agent('hold')`));
        await waitFor(() => gate.starts === 1, 'first worker to start');
        expect(getWorkflowRun(w.db, first)?.limits.maxConcurrentAgents).toBe(3);
        writeWorkflowConcurrency(w.db, 1);
        expect(readWorkflowConcurrency(w.db, 3)).toBe(1);
        const second = await begin(w, script(`return await agent('hold')`));
        expect(getWorkflowRun(w.db, second)?.limits.maxConcurrentAgents).toBe(1);
        expect(getWorkflowRun(w.db, first)?.limits.maxConcurrentAgents).toBe(3);
        gate.release('ok');
        await ended(w, first);
        await ended(w, second);
    });

    test('a saved limit bounds parallel workers in a new run', async () => {
        const w = world();
        writeWorkflowConcurrency(w.db, 2);
        w.host.on(/^p/, async (request, chatId) => {
            await new Promise(resolve => setTimeout(resolve, 10));
            return { kind: 'succeeded', value: request.prompt, chatId };
        });
        const run = await begin(w, script(`return await parallel([0, 1, 2, 3].map(i => () => agent('p' + i)))`));
        expect(resultOf(await ended(w, run))).toEqual(['p0', 'p1', 'p2', 'p3']);
        expect(w.host.peak).toBe(2);
    });

    test('with two workers at most, six calls never run more than two at once and all finish', async () => {
        const w = world({ workflowMaxConcurrentAgents: 2 });

        w.host.on(/^p/, async (request, chatId) => {
            await new Promise(resolve => setTimeout(resolve, 10));

            return { kind: 'succeeded', value: request.prompt.toUpperCase(), chatId };
        });

        const runId = await begin(
            w,
            script(`return await parallel([0, 1, 2, 3, 4, 5].map(i => () => agent('p' + i)))`)
        );
        const status = await ended(w, runId);

        expect(resultOf(status)).toEqual(['P0', 'P1', 'P2', 'P3', 'P4', 'P5']);
        expect(w.host.peak).toBe(2);
        expect(status.calls).toMatchObject({ total: 6, succeeded: 6 });
    });

    test('a run past maxAgentCalls fails with that reason and no call past it starts', async () => {
        const w = world({ workflowMaxAgentCalls: 3 });
        const runId = await begin(w, script(`for (let i = 0; i < 5; i++) await agent('p' + i); return 'unreachable'`));
        const status = await ended(w, runId);

        expect(status.state).toBe('failed');
        expect(status.error).toMatch(/more than the 3 agent calls/);
        expect(w.host.executed).toHaveLength(3);
    });

    test('runs above maxActiveRuns wait queued in order and start when a run ends; the cap is read live', async () => {
        const w = world({ workflowMaxActiveRuns: 1 });
        const first = new Gate();
        const second = new Gate();

        w.host.on('first', first.behavior);
        w.host.on('second', second.behavior);

        const a = await w.service.start({ originChatId: 'cht_1', script: script(`return await agent('first')`) });
        const b = await w.service.start({ originChatId: 'cht_1', script: script(`return await agent('second')`) });
        const c = await w.service.start({ originChatId: 'cht_1', script: script(`return await agent('third')`) });

        expect([a.state, b.state, c.state]).toEqual(['running', 'queued', 'queued']);
        expect(w.service.status(b.runId)).toMatchObject({ state: 'queued', calls: { total: 0 } });
        expect(getWorkflowRun(w.db, b.runId)?.startedAt).toBeUndefined();

        first.release('1');
        await waitFor(() => w.host.executed.length === 2, 'the second run to start its worker');
        expect(w.service.status(b.runId).state).toBe('running');
        expect(w.service.status(c.runId).state).toBe('queued');
        expect(w.host.executed.map(r => r.prompt)).toEqual(['first', 'second']);

        // Raising the cap lets the third in when the next run ends, without a restart.
        w.config.workflowMaxActiveRuns = 2;
        second.release('2');
        expect((await ended(w, b.runId)).state).toBe('succeeded');
        expect((await ended(w, c.runId)).state).toBe('succeeded');
        expect(resultOf(await ended(w, c.runId))).toBe('answer:third');
    });

    test('a child workflow shares its parent cap, so a parent worker holds the only slot until it finishes', async () => {
        const w = world({ workflowMaxConcurrentAgents: 1 });
        const held = new Gate();

        w.host.on('parent', held.behavior);

        const child = script(
            `return await agent('child')`,
            "export const meta = { name: 'kid', description: 'A child' };\n"
        );
        const runId = await begin(
            w,
            script(`
                const pending = agent('parent');
                const inner = await workflow({ script: ${JSON.stringify(child)} }, null);
                return [await pending, inner];
            `)
        );

        await waitFor(() => held.starts === 1, 'the parent worker to start');
        await tick();
        expect(w.host.executed.map(request => request.prompt)).toEqual(['parent']);
        expect(w.host.peak).toBe(1);
        held.release('p');
        expect(resultOf(await ended(w, runId))).toEqual(['p', 'answer:child']);
        expect(w.host.peak).toBe(1);
    });
});

describe('failure and retry (check 4)', () => {
    test('a failing call rejects agent(), is null in parallel, and the siblings finish', async () => {
        const w = world();

        w.host.on('bad', failing('boom'));

        const runId = await begin(
            w,
            script(`
                let caught = null;
                try { await agent('bad') } catch (error) { caught = error.message }
                const mixed = await parallel([() => agent('bad'), () => agent('good')]);
                return { caught, mixed };
            `)
        );
        const status = await ended(w, runId);

        expect(status.state).toBe('succeeded');
        expect(resultOf(status)).toEqual({ caught: 'boom', mixed: [null, 'answer:good'] });
        expect(rowsOf(w, runId).map(call => [call.prompt, call.state, call.error])).toEqual([
            ['bad', 'failed', 'boom'],
            ['bad', 'failed', 'boom'],
            ['good', 'succeeded', undefined],
        ]);
        expect(w.host.notices[0].calls).toEqual({ total: 3, live: 3, replayed: 0, failed: 2 });
    });

    test('an uncaught failure fails the run with the worker error, and the origin hears it', async () => {
        const w = world();

        w.host.on('bad', failing('the model is gone'));

        const runId = await begin(w, script(`return await agent('bad')`));
        const status = await ended(w, runId);

        expect(status).toMatchObject({ state: 'failed', error: 'the model is gone' });
        expect(status).not.toHaveProperty('result');
        expect(w.host.notices[0]).toMatchObject({ state: 'failed', error: 'the model is gone' });
        expect(w.host.notices[0]).not.toHaveProperty('result');
    });

    test('a transient failure is retried after 5 s then 20 s and succeeds on the third attempt', async () => {
        const w = world();
        let attempts = 0;

        w.host.on('flaky', (_request, chatId) =>
            (attempts += 1) < 3
                ? { kind: 'failed', error: 'overloaded', transient: true, chatId }
                : { kind: 'succeeded', value: 'finally', chatId }
        );

        const runId = await begin(w, script(`return await agent('flaky')`));
        const status = await ended(w, runId);

        expect(resultOf(status)).toBe('finally');
        expect(w.host.delays.map(d => d.ms)).toEqual([5000, 20_000]);
        expect(w.host.executed.map(r => r.attempt)).toEqual([1, 2, 3]);
        expect(rowsOf(w, runId)[0]).toMatchObject({
            state: 'succeeded',
            attempts: 3,
            chats: ['cht_w1', 'cht_w2', 'cht_w3'],
        });
        expect(rowsOf(w, runId)[0]).not.toHaveProperty('error');
    });

    test('a transient failure that never ends is retried twice, and then the call fails', async () => {
        const w = world();

        w.host.on('flaky', failing('overloaded', true));

        const runId = await begin(w, script(`return await parallel([() => agent('flaky')])`));
        const status = await ended(w, runId);

        expect(resultOf(status)).toEqual([null]);
        expect(w.host.executed).toHaveLength(3);
        expect(rowsOf(w, runId)[0]).toMatchObject({ state: 'failed', attempts: 3, error: 'overloaded' });
    });

    test('a failure that is not transient, and a worker that was cancelled, are not retried', async () => {
        const w = world();

        w.host.on('hard', failing('not allowed'));
        w.host.on('stopped', (_request, chatId) => ({ kind: 'cancelled', chatId }));

        const runId = await begin(w, script(`return await parallel([() => agent('hard'), () => agent('stopped')])`));

        await ended(w, runId);
        expect(w.host.executed).toHaveLength(2);
        expect(w.host.delays).toHaveLength(0);
        expect(rowsOf(w, runId).map(call => call.error)).toEqual(['not allowed', 'The worker was cancelled']);
    });

    test('the retry count is stored with the call, so a restart in the wait does not reset it', async () => {
        const first = world();

        first.host.holdDelays = true;
        first.host.on('flaky', failing('overloaded', true));

        const runId = await begin(first, script(`return await parallel([() => agent('flaky')])`));

        await waitFor(() => first.host.delays.length === 1, 'the first wait');
        expect(rowsOf(first, runId)[0]).toMatchObject({ state: 'queued', attempts: 1, error: 'overloaded' });

        writeDelegation(first.db, { clowdyWorkflows: false });
        const second = restart(first);

        second.host.on('flaky', failing('overloaded', true));
        second.service.recover();

        const status = await ended(second, runId);

        // Three workers in all, as without the restart: the second ran after it, the third was the last.
        expect(resultOf(status)).toEqual([null]);
        expect(second.host.executed.map(r => r.attempt)).toEqual([2, 3]);
        expect(second.host.delays.map(d => d.ms)).toEqual([20_000]);
        expect(rowsOf(second, runId)[0]).toMatchObject({ state: 'failed', attempts: 3 });
        expect(rowsOf(second, runId)[0].chats).toHaveLength(3);
    });

    test('a worker that takes longer than callTimeoutMs fails its call at once, without a retry', async () => {
        const w = world({ workflowCallTimeoutMs: 40 });

        w.host.on('slow', () => new Promise<WorkerOutcome>(() => undefined));

        const runId = await begin(w, script(`return await parallel([() => agent('slow'), () => agent('quick')])`));
        const status = await ended(w, runId);

        expect(resultOf(status)).toEqual([null, 'answer:quick']);
        expect(rowsOf(w, runId)[0]).toMatchObject({ state: 'failed', attempts: 1 });
        expect(rowsOf(w, runId)[0].error).toMatch(/did not finish within 40 ms/);
        expect(w.host.aborted).toEqual(['slow']);
    });

    test('a success that arrives after callTimeoutMs is ignored and the call is not retried', async () => {
        const w = world({ workflowCallTimeoutMs: 30 });

        w.host.stubborn = true;
        w.host.on(
            'slow',
            (_request, chatId) =>
                new Promise(resolve => {
                    setTimeout(() => resolve({ kind: 'succeeded', value: 'late', chatId }), 80);
                })
        );

        const runId = await begin(w, script(`return await agent('slow')`));
        const status = await ended(w, runId);

        expect(status.state).toBe('failed');
        expect(status.error).toMatch(/did not finish within 30 ms/);
        expect(rowsOf(w, runId)[0]).toMatchObject({ state: 'failed', attempts: 1 });
        expect(rowsOf(w, runId)[0]).not.toHaveProperty('result');
        expect(w.host.executed).toHaveLength(1);
        expect(w.host.delays).toHaveLength(0);
    });

    test('a run that outlives runTimeoutMs fails and its workers are stopped', async () => {
        const w = world({ workflowRunTimeoutMs: 80 });
        const held = new Gate();

        w.host.on('held', held.behavior);

        const runId = await begin(w, script(`return await agent('held')`));
        const status = await ended(w, runId);

        expect(status.state).toBe('failed');
        expect(status.error).toMatch(/ran longer than its limit of 80 ms/);
        expect(w.host.aborted).toEqual(['held']);
        expect(rowsOf(w, runId)[0].state).toBe('cancelled');
        expect(w.host.notices[0].state).toBe('failed');
    });
});

describe('cancellation (check 5)', () => {
    test('a run that waits for a place is cancelled without ever starting, and the queue goes on without it', async () => {
        const w = world({ workflowMaxActiveRuns: 1 });
        const held = new Gate();

        w.host.on('held', held.behavior);

        const a = await w.service.start({ originChatId: 'cht_1', script: script(`return await agent('held')`) });
        const b = await w.service.start({ originChatId: 'cht_1', script: script(`return await agent('b')`) });
        const c = await w.service.start({ originChatId: 'cht_1', script: script(`return await agent('c')`) });

        expect(w.service.stop(b.runId, 'not needed')).toMatchObject({ changed: true, state: 'cancelled' });
        expect(getWorkflowRun(w.db, b.runId)).toMatchObject({ state: 'cancelled', error: 'Cancelled: not needed' });
        expect(getWorkflowRun(w.db, b.runId)?.cancelRequestedAt).toBeDefined();

        held.release('a');
        expect((await ended(w, a.runId)).state).toBe('succeeded');
        expect((await ended(w, c.runId)).state).toBe('succeeded');
        expect(w.host.executed.map(r => r.prompt)).toEqual(['held', 'c']);
    });

    test('stopping a run with calls running and calls waiting cancels them all, stops the workers and starts nothing more', async () => {
        const w = world({ workflowMaxConcurrentAgents: 1 });
        const held = new Gate();

        w.host.on('a', held.behavior);

        const runId = await begin(
            w,
            script(`await parallel([() => agent('a'), () => agent('b')]); return 'unreachable'`)
        );

        await waitFor(() => held.starts === 1, 'the first worker to start');

        writeDelegation(w.db, { clowdyWorkflows: false });
        const stopped = w.service.stop(runId, 'the user asked');

        expect(stopped).toMatchObject({ changed: true, state: 'cancelled' });
        // The record comes first: the run and its calls are cancelled before anything else happens.
        expect(getWorkflowRun(w.db, runId)).toMatchObject({ state: 'cancelled', error: 'Cancelled: the user asked' });
        expect(rowsOf(w, runId).map(call => call.state)).toEqual(['cancelled']);

        await waitFor(() => w.host.live === 0, 'the worker to stop');
        await tick();
        expect(w.host.aborted).toEqual(['a']);
        expect(rowsOf(w, runId).map(call => [call.prompt, call.state])).toEqual([['a', 'cancelled']]);
        expect(w.host.executed.map(r => r.prompt)).toEqual(['a']);
        expect(getWorkflowRun(w.db, runId)).not.toHaveProperty('result');
        expect(w.host.notices).toHaveLength(1);
        expect(w.host.notices[0]).toMatchObject({ state: 'cancelled', error: 'Cancelled: the user asked' });
        expect(w.service.status(runId).calls).toMatchObject({ total: 1, cancelled: 1 });
    });

    test('a worker that answers after the stop has its answer kept on its call, and the answer never reaches the script or changes the run', async () => {
        const w = world();
        const held = new Gate();

        w.host.stubborn = true;
        w.host.on('a', held.behavior);

        const runId = await begin(w, script(`const a = await agent('a'); await agent('after'); return a`));

        await waitFor(() => held.starts === 1, 'the worker to start');
        w.service.stop(runId);
        expect(rowsOf(w, runId)[0]).toMatchObject({ state: 'cancelled' });
        held.release('late');
        await waitFor(() => rowsOf(w, runId)[0].state === 'succeeded', 'the late answer to be kept');
        await tick();

        expect(rowsOf(w, runId)[0]).toMatchObject({ state: 'succeeded', result: 'late' });
        expect(rowsOf(w, runId)).toHaveLength(1);
        expect(getWorkflowRun(w.db, runId)).toMatchObject({ state: 'cancelled' });
        expect(getWorkflowRun(w.db, runId)).not.toHaveProperty('result');
        expect(w.host.executed.map(r => r.prompt)).toEqual(['a']);
        expect(w.host.notices).toHaveLength(1);
    });

    test('stopping a run inside a nested workflow() stops that worker too', async () => {
        const w = world();
        const held = new Gate();

        w.host.on('child', held.behavior);

        const child = script(
            `return await agent('child')`,
            "export const meta = { name: 'kid', description: 'A child' };\n"
        );
        const runId = await begin(w, script(`return await workflow({ script: ${JSON.stringify(child)} }, null)`));

        await waitFor(() => held.starts === 1, 'the child worker to start');
        w.service.stop(runId);
        await waitFor(() => w.host.live === 0, 'the worker to stop');
        expect(w.host.aborted).toEqual(['child']);
        expect(getWorkflowRun(w.db, runId)?.state).toBe('cancelled');
        expect(rowsOf(w, runId)[0].state).toBe('cancelled');
    });

    test('a completion that races a stop never starts the next call, and the run ends cancelled', async () => {
        const w = world();
        const held = new Gate();

        w.host.on('a', held.behavior);

        const runId = await begin(w, script(`const a = await agent('a'); const b = await agent('b'); return [a, b]`));

        await waitFor(() => held.starts === 1, 'the first worker to start');
        // The answer and the stop in the same turn: the stop is recorded first, so the answer is late.
        held.release('x');
        w.service.stop(runId);
        await tick();

        expect(getWorkflowRun(w.db, runId)).toMatchObject({ state: 'cancelled' });
        expect(getWorkflowRun(w.db, runId)).not.toHaveProperty('result');
        expect(w.host.executed.map(r => r.prompt)).toEqual(['a']);
        expect(w.host.live).toBe(0);
        expect(rowsOf(w, runId).map(call => call.state)).toEqual(['succeeded']);
    });

    test('a stop that comes just after the answer leaves no worker running and no result', async () => {
        const w = world();
        const second = new Gate();

        w.host.on('b', second.behavior);

        const runId = await begin(w, script(`const a = await agent('a'); const b = await agent('b'); return [a, b]`));

        await waitFor(() => second.starts === 1, 'the second worker to start');
        w.service.stop(runId);
        await tick();
        second.release('too late');
        await tick();

        expect(w.host.live).toBe(0);
        expect(getWorkflowRun(w.db, runId)).toMatchObject({ state: 'cancelled' });
        expect(getWorkflowRun(w.db, runId)).not.toHaveProperty('result');
    });

    test('stopping a run that is over changes nothing and says so', async () => {
        const w = world();
        const runId = await begin(w, script(`return 1`));

        await ended(w, runId);

        const before = getWorkflowRun(w.db, runId);
        const stopped = w.service.stop(runId, 'late');

        expect(stopped).toMatchObject({ changed: false, state: 'succeeded' });
        expect(stopped.message).toMatch(/over already/);
        expect(getWorkflowRun(w.db, runId)).toEqual(before);
        expect(() => w.service.stop('wfr_missing')).toThrow(/does not exist/);
    });

    test('cancelForChat cancels the runs of one chat without telling it, and leaves the runs of other chats', async () => {
        const w = world({ workflowMaxActiveRuns: 1 });
        const held = new Gate();

        w.host.on('held', held.behavior);

        const mine = await w.service.start({ originChatId: 'cht_1', script: script(`return await agent('held')`) });
        const queued = await w.service.start({ originChatId: 'cht_1', script: script(`return await agent('q')`) });
        const other = await w.service.start({ originChatId: 'cht_2', script: script(`return await agent('o')`) });

        expect(w.service.cancelForChat('cht_1', 'the chat was archived')).toBe(2);
        expect(getWorkflowRun(w.db, mine.runId)).toMatchObject({ state: 'cancelled', notice: 'abandoned' });
        expect(getWorkflowRun(w.db, queued.runId)).toMatchObject({ state: 'cancelled', notice: 'abandoned' });
        expect((await ended(w, other.runId)).state).toBe('succeeded');
        expect(w.host.notices.map(notice => notice.runId)).toEqual([other.runId]);
        expect(w.service.cancelForChat('cht_1', 'again')).toBe(0);
    });
});

describe('restart (check 6)', () => {
    async function baseline(): Promise<unknown> {
        const w = world({ workflowMaxConcurrentAgents: 1 });

        return resultOf(await ended(w, await begin(w, THREE)));
    }

    test('after a crash the finished calls are replayed, the running one runs again with the note, the rest run live, and the result is the same', async () => {
        const first = world({ workflowMaxConcurrentAgents: 1 });
        const held = new Gate();

        first.host.on('B', held.behavior);

        const runId = await begin(first, THREE);

        await waitFor(() => held.starts === 1, 'B to be running');
        expect(rowsOf(first, runId).map(call => [call.prompt, call.state])).toEqual([
            ['A', 'succeeded'],
            ['B', 'running'],
        ]);

        const second = restart(first);
        const report = second.service.recover();

        expect(report).toEqual({ continued: 1, queued: 0, interrupted: 0, notices: 0 });

        const status = await ended(second, runId);

        expect(status.state).toBe('succeeded');
        expect(resultOf(status)).toEqual(await baseline());
        expect(second.host.executed.map(r => [r.prompt, r.attempt, r.afterRestart])).toEqual([
            ['B', 2, true],
            ['C', 1, undefined],
        ]);
        expect(rowsOf(second, runId).map(call => [call.index, call.state, call.attempts, call.chats.length])).toEqual([
            [0, 'succeeded', 1, 1],
            [1, 'succeeded', 2, 2],
            [2, 'succeeded', 1, 1],
        ]);
        expect(status.recoveries).toBe(1);
        expect(second.host.notices).toHaveLength(1);
        expect(second.host.notices[0].calls).toEqual({ total: 3, live: 2, replayed: 1, failed: 0 });
        expect(first.host.notices).toHaveLength(0);
    });

    test('a call marked onRestart fail does not run again: it fails with the reason and the script handles it', async () => {
        const first = world();
        const held = new Gate();

        first.host.on('B', held.behavior);

        const source = script(`return await parallel([() => agent('A'), () => agent('B', { onRestart: 'fail' })])`);
        const runId = await begin(first, source);

        await waitFor(() => held.starts === 1, 'B to be running');

        const second = restart(first);

        second.service.recover();

        const status = await ended(second, runId);

        expect(resultOf(status)).toEqual(['answer:A', null]);
        expect(second.host.executed).toHaveLength(0);
        expect(rowsOf(second, runId)[1]).toMatchObject({
            state: 'failed',
            error: 'interrupted by a restart, outcome unknown',
            attempts: 1,
        });
    });

    test('after maxRecoveries restarts the run is interrupted for good, and the origin is told', async () => {
        const first = world({ workflowMaxRecoveries: 1 });
        const held = new Gate();

        first.host.on('B', held.behavior);

        const runId = await begin(first, script(`return await parallel([() => agent('A'), () => agent('B')])`));

        await waitFor(() => held.starts === 1, 'B to be running');

        const second = restart(first);
        const stuck = new Gate();

        second.host.on('B', stuck.behavior);
        expect(second.service.recover()).toMatchObject({ continued: 1, interrupted: 0 });
        await waitFor(() => stuck.starts === 1, 'B to run again');
        expect(getWorkflowRun(second.db, runId)).toMatchObject({ state: 'running', recoveries: 1 });

        const third = restart(second);

        expect(third.service.recover()).toMatchObject({ continued: 0, interrupted: 1 });

        const run = getWorkflowRun(third.db, runId);

        expect(run).toMatchObject({ state: 'interrupted', recoveries: 1 });
        expect(run?.finishedAt).toBeDefined();
        expect(rowsOf(third, runId).map(call => call.state)).toEqual(['succeeded', 'interrupted']);
        expect(third.host.notices).toHaveLength(1);
        expect(third.host.notices[0]).toMatchObject({ runId, state: 'interrupted' });
        expect(third.host.executed).toHaveLength(0);
    });

    test('holds a workflow report when direct delivery throws on every attempt', async () => {
        const w = world();
        const attempts: boolean[] = [];
        spyOn(w.host, 'notify').mockImplementation((_chatId, _notice, hold = false) => {
            attempts.push(hold);
            if (!hold) throw new Error('delivery failed');
            return 'delivered';
        });
        const runId = await begin(w, script(`return 'done'`));
        await waitFor(() => getWorkflowRun(w.db, runId)?.notice === 'delivered', 'the report to be held');
        expect(attempts).toEqual([false, false, false, false, false, true]);
    });

    test('keeps the reason when the final attempt to hold a report fails', async () => {
        const w = world();
        const error = new Error('queue unavailable');
        const log = spyOn(console, 'error').mockImplementation(() => {});
        try {
            spyOn(w.host, 'notify').mockImplementation((_chatId, _notice, hold = false) => {
                if (hold) throw error;
                return 'retry';
            });
            const runId = await begin(w, script(`return 'done'`));
            await waitFor(() => log.mock.calls.length > 0, 'the failure to be reported');
            expect(log).toHaveBeenCalledWith(expect.stringContaining('remains pending for recovery'), error);
            expect(getWorkflowRun(w.db, runId)?.notice).toBe('pending');
        } finally {
            log.mockRestore();
        }
    });

    test('a run that ended without its origin being told tells it after a restart', async () => {
        const first = world();

        first.host.verdicts = ['retry'];
        first.host.holdDelays = true;

        const runId = await begin(first, script(`return 'x'`));

        await ended(first, runId);
        expect(getWorkflowRun(first.db, runId)?.notice).toBe('pending');

        const second = restart(first);

        expect(second.service.recover()).toMatchObject({ notices: 1 });
        expect(second.host.notices.map(notice => notice.runId)).toEqual([runId]);
        expect(getWorkflowRun(second.db, runId)?.notice).toBe('delivered');
        expect(second.service.recover()).toMatchObject({ notices: 0 });
    });

    test('runs that waited for a place before the restart keep waiting in order, and are not counted as restarted', async () => {
        const first = world({ workflowMaxActiveRuns: 1 });
        const held = new Gate();

        first.host.on('held', held.behavior);

        const a = await first.service.start({ originChatId: 'cht_1', script: script(`return await agent('held')`) });
        const b = await first.service.start({ originChatId: 'cht_1', script: script(`return await agent('b')`) });
        const c = await first.service.start({ originChatId: 'cht_1', script: script(`return await agent('c')`) });

        await waitFor(() => held.starts === 1, 'the first run to start its worker');

        const second = restart(first);

        expect(second.service.recover()).toMatchObject({ continued: 1, queued: 2 });
        expect(getWorkflowRun(second.db, b.runId)).toMatchObject({ state: 'queued', recoveries: 0 });

        for (const id of [a.runId, b.runId, c.runId]) {
            expect((await ended(second, id)).state).toBe('succeeded');
        }

        expect(second.host.executed.map(r => r.prompt)).toEqual(['held', 'b', 'c']);
        expect(getWorkflowRun(second.db, a.runId)).toMatchObject({ recoveries: 1 });
        expect(getWorkflowRun(second.db, c.runId)).toMatchObject({ recoveries: 0 });
    });

    test('recover while a run is already live does not start it again or count another restart', async () => {
        const w = world({ workflowMaxActiveRuns: 1 });
        const held = new Gate();

        w.host.on('held', held.behavior);

        const running = await w.service.start({
            originChatId: 'cht_1',
            script: script(`return await agent('held')`),
        });
        const queued = await w.service.start({ originChatId: 'cht_1', script: script(`return await agent('b')`) });

        await waitFor(() => held.starts === 1, 'the first worker to start');
        expect(w.service.recover()).toEqual({ continued: 0, queued: 0, interrupted: 0, notices: 0 });
        held.release('a');
        expect(resultOf(await ended(w, running.runId))).toBe('a');
        expect(resultOf(await ended(w, queued.runId))).toBe('answer:b');
        expect(w.host.executed.map(request => request.prompt)).toEqual(['held', 'b']);
        expect(getWorkflowRun(w.db, running.runId)).toMatchObject({ recoveries: 0 });
        expect(getWorkflowRun(w.db, queued.runId)).toMatchObject({ recoveries: 0 });
    });

    test('maxRecoveries of 0 ends a running run on the first restart and does not start its workers', async () => {
        const first = world({ workflowMaxRecoveries: 0 });
        const held = new Gate();

        first.host.on('held', held.behavior);

        const runId = await begin(first, script(`return await agent('held')`));

        await waitFor(() => held.starts === 1, 'the worker to start');

        const second = restart(first);

        expect(second.service.recover()).toMatchObject({ continued: 0, interrupted: 1 });
        expect(getWorkflowRun(second.db, runId)).toMatchObject({ state: 'interrupted', recoveries: 0 });
        expect(rowsOf(second, runId).map(call => call.state)).toEqual(['interrupted']);
        expect(second.host.executed).toHaveLength(0);
        expect(second.host.notices).toHaveLength(1);
    });

    test('shutdown stops the evaluations without recording a cancellation, so the run is found as a crash would leave it', async () => {
        const first = world();
        const held = new Gate();

        first.host.on('held', held.behavior);

        const runId = await begin(first, script(`return await agent('held')`));

        await waitFor(() => held.starts === 1, 'the worker to start');
        await first.service.shutdown();
        held.release('after the end');
        await tick();

        expect(getWorkflowRun(first.db, runId)).toMatchObject({ state: 'running', recoveries: 0 });
        expect(getWorkflowRun(first.db, runId)).not.toHaveProperty('cancelRequestedAt');
        expect(rowsOf(first, runId).map(call => call.state)).toEqual(['running']);
        expect(first.host.notices).toHaveLength(0);
        await expect(first.service.start({ originChatId: 'cht_1', script: script('return 1') })).rejects.toThrow(
            /shutting down/
        );

        const second = restart(first);

        second.service.recover();
        expect(resultOf(await ended(second, runId))).toBe('answer:held');
    });

    test('a start that is reading its script when the shutdown comes refuses and leaves no run behind', async () => {
        const w = world();
        const starting = w.service.start({ originChatId: 'cht_1', script: script('return 1') }).catch(error => error);

        await w.service.shutdown();
        expect(String(await starting)).toMatch(/shutting down/);
        expect(listWorkflowRuns(w.db, {})).toHaveLength(0);
        expect(w.host.executed).toHaveLength(0);
    });

    test('retries recording a delivered notice after the write fails', async () => {
        const w = world();
        w.host.holdDelays = true;
        w.db.run(`CREATE TRIGGER fail_delivered_notice BEFORE UPDATE OF notice ON workflow_runs
            WHEN NEW.notice = 'delivered' BEGIN SELECT RAISE(ABORT, 'temporary failure'); END`);
        const runId = await begin(w, script('return 1'));
        await waitFor(() => w.host.delays.length === 1, 'the retry to be scheduled');
        expect(w.service.status(runId).notice).toBe('pending');
        expect(w.host.delays[0].ms).toBe(30_000);
        w.db.run('DROP TRIGGER fail_delivered_notice');
        w.host.delays[0].release();
        await waitFor(() => w.service.status(runId).notice === 'delivered', 'the delivery to be recorded');
        expect(w.host.notices).toHaveLength(2);
    });

    test('a notice that cannot be delivered is retried until delivered or explicitly abandoned', async () => {
        const w = world();

        w.host.verdicts = ['retry', 'retry', 'delivered'];

        const runId = await begin(w, script(`return 1`));

        await waitFor(() => w.service.status(runId).notice === 'delivered', 'the third try to deliver');
        expect(w.host.delays.map(d => d.ms)).toEqual([30_000, 30_000]);
        expect(w.host.notices).toHaveLength(3);

        const hopeless = world();

        hopeless.host.verdicts = [...Array(5).fill('retry'), 'delivered'];

        const other = await begin(hopeless, script(`return 1`));

        await waitFor(() => hopeless.service.status(other).notice === 'delivered', 'the notice to be held');
        expect(hopeless.host.notices).toHaveLength(6);
        expect(hopeless.host.noticeHolds).toEqual([false, false, false, false, false, true]);
        expect(hopeless.host.delays).toHaveLength(4);

        const unavailable = world();
        unavailable.host.verdicts = [...Array(6).fill('retry')];
        const stuck = await begin(unavailable, script(`return 1`));
        await waitFor(() => unavailable.host.notices.length === 6, 'the held delivery attempt');
        await Bun.sleep(20);
        expect(unavailable.service.status(stuck).notice).toBe('pending');
        expect(unavailable.host.delays).toHaveLength(4);
        expect(unavailable.host.noticeHolds).toEqual([false, false, false, false, false, true]);

        const gone = world();

        gone.host.verdicts = ['abandoned'];

        const lost = await begin(gone, script(`return 1`));

        await waitFor(() => gone.service.status(lost).notice === 'abandoned', 'the notice to be abandoned');
        expect(gone.host.notices).toHaveLength(1);
    });
});

describe('replay by identity', () => {
    /** Stage two of each item asks for the answer of stage one, so the order of its calls follows the order of the answers. */
    const PIPELINE = script(
        `return await pipeline(['x', 'y', 'z'], item => agent('s1:' + item), previous => agent('s2:' + previous))`
    );

    test('after a restart, a pipeline whose later stage is invoked in another order replays by content, never by position', async () => {
        const first = world();
        const gates = { x: new Gate(), y: new Gate(), z: new Gate() };
        const stageTwo = { y: new Gate(), x: new Gate() };

        for (const [item, gate] of Object.entries(gates)) {
            first.host.on(`s1:${item}`, gate.behavior);
        }

        first.host.on('s2:answer:s1:y', stageTwo.y.behavior);
        first.host.on('s2:answer:s1:x', stageTwo.x.behavior);

        const runId = await begin(first, PIPELINE);

        await waitFor(() => first.host.executed.length === 3, 'the first stage to start');
        // The answers come back z, y, x: the second stage is invoked in that order, z first.
        gates.z.release('answer:s1:z');
        await waitFor(
            () => first.host.executed.some(r => r.prompt === 's2:answer:s1:z'),
            'z to reach its second stage'
        );
        gates.y.release('answer:s1:y');
        gates.x.release('answer:s1:x');
        await waitFor(() => stageTwo.y.starts === 1 && stageTwo.x.starts === 1, 'y and x to reach their second stage');
        await waitFor(
            () => rowsOf(first, runId).filter(call => call.state === 'succeeded').length === 4,
            'z to finish'
        );

        expect(rowsOf(first, runId).map(call => call.prompt)).toEqual([
            's1:x',
            's1:y',
            's1:z',
            's2:answer:s1:z',
            's2:answer:s1:y',
            's2:answer:s1:x',
        ]);

        // The daemon dies with y and x in their second stage. The replay asks for x, y, z in that order.
        const second = restart(first);

        second.service.recover();

        const status = await ended(second, runId);

        expect(resultOf(status)).toEqual(['answer:s2:answer:s1:x', 'answer:s2:answer:s1:y', 'answer:s2:answer:s1:z']);
        // Only the two that were unfinished ran: z's second stage is found by its content, wherever it falls.
        expect(second.host.executed.map(r => r.prompt).sort()).toEqual(['s2:answer:s1:x', 's2:answer:s1:y']);
        expect(rowsOf(second, runId)).toHaveLength(6);
        expect(second.host.notices[0].calls).toMatchObject({ total: 6, live: 2, replayed: 4 });
    });

    test('a resume of a pipeline whose later stage is invoked in another order replays every call by content', async () => {
        const first = world();
        const gates = { x: new Gate(), y: new Gate(), z: new Gate() };

        for (const [item, gate] of Object.entries(gates)) {
            first.host.on(`s1:${item}`, gate.behavior);
        }

        const runId = await begin(first, PIPELINE);

        await waitFor(() => first.host.executed.length === 3, 'the first stage to start');
        gates.z.release('answer:s1:z');
        await waitFor(
            () => first.host.executed.some(r => r.prompt === 's2:answer:s1:z'),
            'z to reach its second stage'
        );
        gates.y.release('answer:s1:y');
        gates.x.release('answer:s1:x');

        const firstStatus = await ended(first, runId);

        expect(first.host.executed.map(r => r.prompt).slice(3)).toEqual([
            's2:answer:s1:z',
            's2:answer:s1:y',
            's2:answer:s1:x',
        ]);

        // The same daemon, a new run from the finished one: its stage-one answers come back at once, in the order x, y, z.
        const resumed = await first.service.start({ originChatId: 'cht_1', script: PIPELINE, resume: runId });
        const status = await ended(first, resumed.runId);

        expect(resultOf(status)).toEqual(resultOf(firstStatus));
        expect(first.host.executed).toHaveLength(6);
        expect(status.calls).toMatchObject({ total: 6, replayed: 6, live: 0 });

        const rows = rowsOf(first, resumed.runId);

        // Each copy points at the call of the old run with the same prompt, whatever number the new run gave it.
        const old = new Map(rowsOf(first, runId).map(call => [call.prompt, call.index]));

        expect(rows.map(call => call.prompt)).toEqual([
            's1:x',
            's1:y',
            's1:z',
            's2:answer:s1:x',
            's2:answer:s1:y',
            's2:answer:s1:z',
        ]);

        for (const call of rows) {
            expect(call.replayedFrom).toEqual({ runId, index: old.get(call.prompt) as number });
        }
    });

    test('identical requests are interchangeable: the k-th call with a key is the k-th record with it', async () => {
        const first = world();
        const second = new Gate();

        // Two identical calls; the second of them is the one that is running when the daemon dies.
        first.host.on('same', (request, chatId) =>
            request.index === 0 ? done('first')(request, chatId) : second.behavior(request, chatId)
        );

        const source = script(`return await parallel([() => agent('same'), () => agent('same')])`);
        const runId = await begin(first, source);

        await waitFor(() => second.starts === 1, 'the second worker to start');

        const restarted = restart(first);

        restarted.service.recover();

        const status = await ended(restarted, runId);

        expect(resultOf(status)).toEqual(['first', 'answer:same']);
        expect(restarted.host.executed.map(r => r.index)).toEqual([1]);
    });
});

describe('resume (check 7)', () => {
    const STEPS = (a = 'step1', b = 'step2', c = 'step3') =>
        script(`
        const first = await agent('${a}');
        const second = await agent('${b}');
        const third = await agent('${c}');
        return [first, second, third].join(',');
    `);

    async function failedAtTwo(): Promise<{ w: World; runId: string }> {
        const w = world();

        w.host.on('step2', failing('the check failed'));

        const runId = await begin(w, STEPS());

        expect((await ended(w, runId)).state).toBe('failed');

        return { w, runId };
    }

    test('calls before the one that failed are replayed, it and the ones after run live', async () => {
        const { w, runId } = await failedAtTwo();
        const run = getWorkflowRun(w.db, runId);

        w.host.executed.length = 0;
        w.host.clearRules();
        w.host.on('step2', done('fixed'));

        const resumed = await w.service.start({ originChatId: 'cht_1', script: STEPS(), resume: runId });
        const status = await ended(w, resumed.runId);

        expect(status.state).toBe('succeeded');
        expect(resultOf(status)).toBe('answer:step1,fixed,answer:step3');
        expect(w.host.executed.map(r => r.prompt)).toEqual(['step2', 'step3']);
        expect(
            rowsOf(w, resumed.runId).map(call => [call.prompt, call.state, call.replayedFrom?.index, call.attempts])
        ).toEqual([
            ['step1', 'succeeded', 0, 0],
            ['step2', 'succeeded', undefined, 1],
            ['step3', 'succeeded', undefined, 1],
        ]);
        expect(getWorkflowRun(w.db, resumed.runId)).toMatchObject({
            resumedFrom: runId,
            folder: run?.folder,
            recoveries: 0,
        });
        expect(w.host.notices.at(-1)?.calls).toEqual({ total: 3, live: 2, replayed: 1, failed: 0 });
    });

    test('an edit after call k replays the calls before it; an edit of an early prompt replays nothing after it', async () => {
        const w = world();
        const runId = await begin(
            w,
            script(`
            await agent('step1'); await agent('step2'); await agent('step3');
            throw new Error('the script gave up');
        `)
        );

        expect((await ended(w, runId)).state).toBe('failed');
        w.host.executed.length = 0;

        const late = await w.service.start({
            originChatId: 'cht_1',
            script: STEPS('step1', 'step2', 'step3 edited'),
            resume: runId,
        });

        await ended(w, late.runId);
        expect(w.host.executed.map(r => r.prompt)).toEqual(['step3 edited']);
        w.host.executed.length = 0;

        // Step 1 changed: steps 2 and 3 are unchanged and have records, and still run, because what step 1 did may change what they see.
        const early = await w.service.start({ originChatId: 'cht_1', script: STEPS('step1 edited'), resume: runId });
        const status = await ended(w, early.runId);

        expect(w.host.executed.map(r => r.prompt)).toEqual(['step1 edited', 'step2', 'step3']);
        expect(status.calls).toMatchObject({ replayed: 0, live: 3 });
    });

    test('a resume without a script takes the script and the arguments of the run it resumes', async () => {
        const w = world();
        const source = script(`return [args.name, await agent('hello ' + args.name)]`);
        const runId = await begin(w, source, { args: { name: 'Ada' } });

        await ended(w, runId);
        w.host.executed.length = 0;

        const resumed = await w.service.start({ originChatId: 'cht_1', resume: runId });
        const status = await ended(w, resumed.runId);

        expect(resultOf(status)).toEqual(['Ada', 'answer:hello Ada']);
        expect(w.host.executed).toHaveLength(0);
        expect(getWorkflowRun(w.db, resumed.runId)?.args).toEqual({ name: 'Ada' });
        expect(getWorkflowSource(w.db, resumed.runId)).toBe(source);

        const again = await w.service.start({ originChatId: 'cht_1', resume: runId, args: { name: 'Grace' } });

        expect(resultOf(await ended(w, again.runId))).toEqual(['Grace', 'answer:hello Grace']);
    });

    test('a resume is refused when the run is not over, belongs to another project, or ran in another folder', async () => {
        const w = world();
        const held = new Gate();

        w.host.on('held', held.behavior);

        const running = await begin(w, script(`return await agent('held')`));

        await expect(w.service.start({ originChatId: 'cht_1', resume: running })).rejects.toThrow(/still running/);
        held.release('ok');
        await ended(w, running);

        await expect(w.service.start({ originChatId: 'cht_3', resume: running })).rejects.toThrow(/another project/);
        await expect(w.service.start({ originChatId: 'cht_1', resume: 'wfr_missing' })).rejects.toThrow(
            /does not exist/
        );

        w.host.folders.set('cht_1', tempDir());
        await expect(w.service.start({ originChatId: 'cht_1', resume: running })).rejects.toThrow(
            /worked in .* works in/
        );
        expect(listWorkflowRuns(w.db, { projectId: 'prj_1' })).toHaveLength(1);
    });

    test('a cancelled run can be resumed, and the answer a worker gave after the stop is replayed', async () => {
        const w = world();
        const held = new Gate();

        w.host.stubborn = true;
        w.host.on('a', held.behavior);

        const runId = await begin(w, STEPS('a', 'b', 'c'));

        await waitFor(() => held.starts === 1, 'the worker to start');
        w.service.stop(runId);
        held.release('late answer');
        await waitFor(() => rowsOf(w, runId)[0].state === 'succeeded', 'the late answer to be kept');
        w.host.stubborn = false;
        w.host.clearRules();

        const resumed = await w.service.start({ originChatId: 'cht_1', script: STEPS('a', 'b', 'c'), resume: runId });
        const status = await ended(w, resumed.runId);

        expect(resultOf(status)).toBe('late answer,answer:b,answer:c');
        // The worker of 'a' was started by the first run; the resume started the other two and not a second one for 'a'.
        expect(w.host.executed.map(r => r.prompt)).toEqual(['a', 'b', 'c']);
        expect(w.host.executed.map(r => r.runId)).toEqual([runId, resumed.runId, resumed.runId]);
        expect(rowsOf(w, resumed.runId)[0]).toMatchObject({ replayedFrom: { runId, index: 0 } });
    });

    test('a daemon restart in the middle of a resume goes on with the same replay', async () => {
        const first = world();

        first.host.on('step2', failing('the check failed'));

        const runId = await begin(first, STEPS());

        await ended(first, runId);

        const held = new Gate();

        first.host.clearRules();
        first.host.on('step2', held.behavior);

        const resumed = await first.service.start({ originChatId: 'cht_1', script: STEPS(), resume: runId });

        await waitFor(() => held.starts === 1, 'step 2 to run in the resume');

        const second = restart(first);

        second.service.recover();

        const status = await ended(second, resumed.runId);

        expect(resultOf(status)).toBe('answer:step1,answer:step2,answer:step3');
        expect(second.host.executed.map(r => [r.prompt, r.afterRestart])).toEqual([
            ['step2', true],
            ['step3', undefined],
        ]);
        expect(rowsOf(second, resumed.runId)[0].replayedFrom).toEqual({ runId, index: 0 });
    });

    test('a restart that copied only the first of two identical calls replays the second record, not the first again', async () => {
        const source = script(`return [await agent('same'), await agent('same')]`);
        const w = world();

        w.host.on('same', (request, chatId) => ({
            kind: 'succeeded',
            value: request.index === 0 ? 'one' : 'two',
            chatId,
        }));

        const runId = await begin(w, source);

        await ended(w, runId);

        let snapshot: Uint8Array | undefined;

        w.store.subscribe(events => {
            if (snapshot !== undefined) {
                return;
            }

            if (events.some(event => event.data.type === 'workflow.call.upserted' && event.data.runId !== runId)) {
                snapshot = Buffer.from(w.db.serialize());
            }
        });

        const resumed = await w.service.start({ originChatId: 'cht_1', script: source, resume: runId });

        await ended(w, resumed.runId);

        const path = join(tempDir(), 'resume-at-one.db');

        writeFileSync(path, snapshot as Uint8Array);

        const db = openDatabase(path);

        expect(listWorkflowCalls(db, resumed.runId)).toHaveLength(1);

        const host = new ScriptedHost('same');

        for (const [chat, folder] of w.host.folders) {
            host.folders.set(chat, folder);
        }

        const restored = assemble(db, host, w.config, w.folder);

        restored.service.recover();

        const status = await ended(restored, resumed.runId);

        expect(resultOf(status)).toEqual(['one', 'two']);
        expect(host.executed).toHaveLength(0);
        expect(rowsOf(restored, resumed.runId).map(call => call.replayedFrom)).toEqual([
            { runId, index: 0 },
            { runId, index: 1 },
        ]);
    });

    test('a call that is not a replay, even one refused before a worker, stops replay for every call after it', async () => {
        const w = world();
        const runId = await begin(w, script(`return [await agent('ok'), await agent('next')]`));

        await ended(w, runId);
        w.host.executed.length = 0;

        const resumed = await w.service.start({
            originChatId: 'cht_1',
            script: script(`
                let refused = null;
                try { await agent('brand new', { label: '${'x'.repeat(201)}' }) } catch (error) { refused = error.message }
                return [refused, await agent('next')];
            `),
            resume: runId,
        });
        const status = await ended(w, resumed.runId);

        expect(resultOf(status)).toEqual([expect.stringMatching(/201 characters/), 'answer:next']);
        expect(w.host.executed.map(request => request.prompt)).toEqual(['next']);
    });

    test('a longer label does not stop a resume from replaying the same request', async () => {
        const w = world();
        const runId = await begin(w, script(`return [await agent('ok'), await agent('next')]`));

        await ended(w, runId);
        w.host.executed.length = 0;

        const resumed = await w.service.start({
            originChatId: 'cht_1',
            script: script(`
                const first = await agent('ok', { label: '${'y'.repeat(201)}' });
                return [first, await agent('next')];
            `),
            resume: runId,
        });

        expect(resultOf(await ended(w, resumed.runId))).toEqual(['answer:ok', 'answer:next']);
        expect(w.host.executed).toHaveLength(0);
        expect(rowsOf(w, resumed.runId)[0].label).toBeUndefined();
    });

    test('a recorded null and an empty string are replayed as those values', async () => {
        const w = world();

        w.host.on('empty', done(''));
        w.host.on('nil', done(null));

        const source = script(`return [await agent('empty'), await agent('nil')]`);
        const runId = await begin(w, source);

        expect(resultOf(await ended(w, runId))).toEqual(['', null]);
        w.host.executed.length = 0;

        const resumed = await w.service.start({ originChatId: 'cht_1', script: source, resume: runId });

        expect(resultOf(await ended(w, resumed.runId))).toEqual(['', null]);
        expect(w.host.executed).toHaveLength(0);
    });
});

describe('what the service holds a script to', () => {
    test('a prompt over 1 MiB, a label or a phase over 200 characters fail their call and start no worker', async () => {
        const w = world();
        const runId = await begin(
            w,
            script(`
                const problems = [];
                for (const options of [{}, { label: 'x'.repeat(201) }, { title: 'y'.repeat(201) }, { phase: 'z'.repeat(201) }]) {
                    try { await agent(options.big ? '' : 'p' + JSON.stringify(Object.keys(options)), options) } catch (error) { problems.push(error.message) }
                }
                try { await agent('x'.repeat(1024 * 1024 + 1)) } catch (error) { problems.push(error.message) }
                return problems;
            `)
        );
        const status = await ended(w, runId);

        expect(status.state).toBe('succeeded');
        expect(resultOf(status)).toEqual([
            'The label is 201 characters, over the limit of 200',
            'The label is 201 characters, over the limit of 200',
            'The phase is 201 characters, over the limit of 200',
            expect.stringMatching(/The prompt is 1048577 bytes, over the limit of 1048576/),
        ]);
        expect(w.host.executed.map(r => r.prompt)).toEqual(['p[]']);
        expect(rowsOf(w, runId).map(call => call.state)).toEqual(['succeeded', 'failed', 'failed', 'failed', 'failed']);
        // The refused prompt is not stored whole.
        expect(rowsOf(w, runId)[4].prompt.length).toBeLessThanOrEqual(1000);
    });

    test('a phase title is kept at 200 characters on the run and on its log lines', async () => {
        const w = world();
        const runId = await begin(w, script(`phase('p'.repeat(300)); log('here'); return 1`));
        const status = await ended(w, runId);

        expect(status.state).toBe('succeeded');
        expect(status.phase).toHaveLength(200);
        expect(listWorkflowLogs(w.db, runId)[0].phase).toHaveLength(200);
    });

    test('a worker result over 1 MiB fails its call and is not stored', async () => {
        const w = world();

        w.host.on('big', done('y'.repeat(1024 * 1024 + 1)));

        const runId = await begin(w, script(`return await parallel([() => agent('big')])`));

        expect(resultOf(await ended(w, runId))).toEqual([null]);
        expect(rowsOf(w, runId)[0]).toMatchObject({ state: 'failed' });
        expect(rowsOf(w, runId)[0].error).toMatch(/over the limit of 1048576/);
        expect(rowsOf(w, runId)[0]).not.toHaveProperty('result');
    });

    test('a call whose agent is refused fails at once with the message and starts no worker', async () => {
        const w = world();

        w.host.selectFails = options =>
            options.engine === 'nowhere' ? 'The agent nowhere is not installed' : undefined;

        const runId = await begin(
            w,
            script(`
                let message = null;
                try { await agent('x', { engine: 'nowhere' }) } catch (error) { message = error.message }
                return [message, await agent('y')];
            `)
        );
        const status = await ended(w, runId);

        expect(resultOf(status)).toEqual(['The agent nowhere is not installed', 'answer:y']);
        expect(w.host.executed.map(r => r.prompt)).toEqual(['y']);
        expect(rowsOf(w, runId)[0]).toMatchObject({ state: 'failed', error: 'The agent nowhere is not installed' });
    });

    test('the 101st workflow() of a run rejects', async () => {
        const w = world();
        const child = "export const meta = { name: 'kid', description: 'A child' };\nreturn 1;";
        const runId = await begin(
            w,
            script(`
                let done = 0;
                let last = null;
                for (let i = 0; i < 102; i++) {
                    try { await workflow({ script: ${JSON.stringify(child)} }, null); done += 1 } catch (error) { last = error.message }
                }
                return { done, last };
            `)
        );
        const status = await ended(w, runId, 25_000);

        expect(resultOf(status)).toEqual({ done: 100, last: 'A run may start at most 100 child workflows' });
    }, 30_000);

    test('a child workflow shares the calls and the numbering of its parent and checks its meta', async () => {
        const w = world({ workflowMaxAgentCalls: 3 });
        const child = script(
            `return await agent('in child')`,
            "export const meta = { name: 'kid', description: 'A child' };\n"
        );
        const runId = await begin(
            w,
            script(`
                const a = await agent('before');
                const b = await workflow({ script: ${JSON.stringify(child)} }, null);
                let broken = null;
                try { await workflow({ script: 'return 1' }, null) } catch (error) { broken = error.message }
                return [a, b, broken];
            `)
        );
        const status = await ended(w, runId);

        expect(status.state).toBe('succeeded');
        expect(resultOf(status)).toEqual(['answer:before', 'answer:in child', expect.stringMatching(/meta/i)]);
        expect(rowsOf(w, runId).map(call => call.prompt)).toEqual(['before', 'in child']);
    });

    test('a run keeps 500 log lines and counts the rest without writing a row for each', async () => {
        const w = world();
        const runId = await begin(w, script(`for (let i = 0; i < 510; i++) log('line ' + i); return 'done'`));

        await ended(w, runId);

        const lines = listWorkflowLogs(w.db, runId);

        expect(lines).toHaveLength(MAX_LOG_LINES + 1);
        expect(lines[MAX_LOG_LINES - 1].message).toBe('line 499');
        expect(lines[MAX_LOG_LINES].message).toMatch(/^10 more log lines were dropped/);
        expect(w.service.status(runId).logLines).toBe(MAX_LOG_LINES + 1);
    });

    test('after a restart the script logs its lines again, and a line that was written is not written twice', async () => {
        const first = world();
        const held = new Gate();

        first.host.on('held', held.behavior);

        const runId = await begin(
            first,
            script(`log('start'); phase('Work'); log('working'); await agent('held'); log('end'); return 1`)
        );

        await waitFor(() => held.starts === 1, 'the worker to start');

        const second = restart(first);

        second.service.recover();
        await ended(second, runId);
        expect(listWorkflowLogs(second.db, runId).map(line => line.message)).toEqual(['start', 'working', 'end']);
    });

    test('a script that returns while a call is still running cancels it, and its late result is ignored', async () => {
        const w = world();
        const held = new Gate();

        w.host.on('slow', held.behavior);

        const runId = await begin(w, script(`agent('slow'); await agent('quick'); return 'early'`));
        const status = await ended(w, runId);

        expect(resultOf(status)).toBe('early');
        await waitFor(() => w.host.live === 0, 'the worker to stop');
        expect(rowsOf(w, runId).map(call => [call.prompt, call.state])).toEqual([
            ['slow', 'cancelled'],
            ['quick', 'succeeded'],
        ]);
        held.release('late');
        await tick();
        expect(rowsOf(w, runId)[0]).toMatchObject({ state: 'cancelled' });
        expect(rowsOf(w, runId)[0]).not.toHaveProperty('result');
        expect(getWorkflowRun(w.db, runId)).toMatchObject({ state: 'succeeded', result: 'early' });
    });

    test('a returned value that does not fit the outputSchema fails the run; one that fits succeeds', async () => {
        const meta =
            "export const meta = { name: 'typed', description: 'Typed', outputSchema: { type: 'array', maxItems: 1 } };\n";
        const w = world();
        const bad = await begin(w, script(`return [1, 2]`, meta));
        const good = await begin(w, script(`return [1]`, meta));

        expect(await ended(w, bad)).toMatchObject({ state: 'failed' });
        expect(w.service.status(bad).error).toMatch(/outputSchema/);
        expect(w.service.status(bad)).not.toHaveProperty('result');
        expect(resultOf(await ended(w, good))).toEqual([1]);
    });

    test('a script that throws fails the run with its message and the line', async () => {
        const w = world();
        const runId = await begin(w, script(`await agent('a');\nthrow new Error('it broke');`));
        const status = await ended(w, runId);

        expect(status.state).toBe('failed');
        expect(status.error).toMatch(/it broke/);
    });
});

describe('start and validate', () => {
    test('exactly one of script, scriptPath and name is taken from the chat folder, and nothing outside it', async () => {
        const w = world();
        const folder = join(w.folder, '.clowdy', 'workflows');

        mkdirSync(folder, { recursive: true });
        writeFileSync(
            join(folder, 'review.js'),
            script(`return 'from a file'`, "export const meta = { name: 'review', description: 'Review' };\n")
        );

        const byName = await w.service.start({ originChatId: 'cht_1', name: 'review' });
        const byPath = await w.service.start({ originChatId: 'cht_1', scriptPath: '.clowdy/workflows/review.js' });

        expect(resultOf(await ended(w, byName.runId))).toBe('from a file');
        expect(resultOf(await ended(w, byPath.runId))).toBe('from a file');
        expect(getWorkflowRun(w.db, byName.runId)).toMatchObject({ name: 'review', folder: w.folder });
        expect(getWorkflowSource(w.db, byName.runId)).toContain("'from a file'");

        await expect(w.service.start({ originChatId: 'cht_1' })).rejects.toThrow(/exactly one/);
        await expect(w.service.start({ originChatId: 'cht_1', name: 'review', scriptPath: 'x.js' })).rejects.toThrow(
            /exactly one/
        );
        await expect(w.service.start({ originChatId: 'cht_1', scriptPath: '../outside.js' })).rejects.toThrow(
            /outside the folder/
        );
        await expect(w.service.start({ originChatId: 'cht_1', name: 'a/b' })).rejects.toThrow(/kebab-case/);
    });

    test('a script with a bad meta or a bad body is refused with its line, and nothing is stored', async () => {
        const w = world();

        await expect(
            w.service.start({
                originChatId: 'cht_1',
                script: "export const meta = { name: 'Bad Name', description: 'x' };\nreturn 1",
            })
        ).rejects.toThrow(/name/);
        await expect(
            w.service.start({ originChatId: 'cht_1', script: script(`const a = 1;\nconst = ;`) })
        ).rejects.toThrow(/line 3/);
        await expect(w.service.start({ originChatId: 'cht_9', script: script('return 1') })).rejects.toThrow(
            /does not exist/
        );

        w.host.folders.delete('cht_1');
        await expect(w.service.start({ originChatId: 'cht_1', script: script('return 1') })).rejects.toThrow(
            /gone or archived/
        );
        expect(listWorkflowRuns(w.db, {})).toHaveLength(0);
    });

    test('arguments are checked against the inputSchema, and the run keeps them with the source and the limits it started with', async () => {
        const w = world({ workflowMaxAgentCalls: 7 });
        const meta =
            "export const meta = { name: 'sized', description: 'Sized', inputSchema: { type: 'object', required: ['n'], properties: { n: { type: 'number' } } } };\n";

        await expect(w.service.start({ originChatId: 'cht_1', script: script(`return args.n`, meta) })).rejects.toThrow(
            /inputSchema/
        );
        await expect(
            w.service.start({ originChatId: 'cht_1', script: script(`return args.n`, meta), args: { n: 'many' } })
        ).rejects.toThrow(/inputSchema/);

        const source = script(`return args.n * 2`, meta);
        const runId = await begin(w, source, { args: { n: 21 } });

        w.config.workflowMaxAgentCalls = 1;
        expect(resultOf(await ended(w, runId))).toBe(42);

        const run = getWorkflowRun(w.db, runId);

        expect(run).toMatchObject({
            args: { n: 21 },
            name: 'sized',
            limits: { maxAgentCalls: 7, maxConcurrentAgents: 8, maxRecoveries: 3 },
        });
        expect(run?.sourceHash).toMatch(/^[0-9a-f]{64}$/);
        expect(getWorkflowSource(w.db, runId)).toBe(source);
    });

    test('validate answers with the shape of the script and every problem, without starting anything', async () => {
        const w = world();

        w.host.selectFails = options =>
            options.engine === 'nowhere' ? 'The agent nowhere is not installed' : undefined;

        const meta =
            "export const meta = { name: 'checked', description: 'Checked', phases: [{ title: 'One' }, { title: 'Two', detail: 'More' }], inputSchema: { type: 'object', required: ['n'] } };\n";
        const fine = await w.service.validate({
            originChatId: 'cht_1',
            script: script(`await agent('x', { engine: 'claude' }); return 1`, meta),
        });

        expect(fine).toEqual({
            ok: true,
            name: 'checked',
            description: 'Checked',
            phases: [{ title: 'One' }, { title: 'Two', detail: 'More' }],
            errors: [],
        });

        const wrong = await w.service.validate({
            originChatId: 'cht_1',
            args: {},
            script: script(
                `await agent('x');\n// agent('commented', { engine: 'nowhere' })\nconst e = engine => agent('y', { engine });\nawait agent('z', { model: 'm', engine: 'nowhere' });`,
                meta
            ),
        });

        expect(wrong.ok).toBe(false);
        expect(wrong.errors).toEqual([
            { message: expect.stringMatching(/inputSchema/) },
            { line: 5, message: 'The agent nowhere is not installed' },
        ]);
        expect(w.host.selected).toContainEqual({ engine: 'claude' });

        const broken = await w.service.validate({ originChatId: 'cht_1', script: 'export const meta = { name: 1 };' });

        expect(broken).toMatchObject({ ok: false, phases: [] });
        expect(broken.errors[0].line).toBe(1);
        expect(
            (await w.service.validate({ originChatId: 'cht_1', scriptPath: 'missing.js' })).errors[0].message
        ).toMatch(/No file/);
        expect(listWorkflowRuns(w.db, {})).toHaveLength(0);
    });
});

describe('what the surfaces read', () => {
    test('status cuts the result at 4,000 characters and says how long it was; history pages the calls with previews; one call is cut at 20,000', async () => {
        const w = world();

        w.host.on('long', done('r'.repeat(25_000)));

        const runId = await begin(
            w,
            script(`
                const long = await agent('long');
                for (let i = 0; i < 24; i++) await agent('item ' + i, { label: 'call ' + i });
                await agent('q'.repeat(30000));
                return 'v'.repeat(5000);
            `)
        );
        const status = await ended(w, runId);

        expect(status.result).toMatchObject({ chars: 5002, truncated: true });
        expect(status.result?.text).toHaveLength(4000);
        expect(status.calls).toMatchObject({ total: 26, succeeded: 26, failed: 0 });

        const page = w.service.history(runId, { limit: 10 });

        expect(page.calls.map(call => call.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
        expect(page.total).toBe(26);
        expect(page.calls[0].preview).toHaveLength(300);
        expect(page.calls[1]).toMatchObject({
            label: 'call 0',
            state: 'succeeded',
            replayed: false,
            attempts: 1,
            preview: 'answer:item 0',
        });
        expect(page.nextCursor).toBe('9');
        expect(w.service.history(runId, { cursor: page.nextCursor, limit: 100 }).calls).toHaveLength(16);
        expect(w.service.history(runId, { limit: 1000 }).calls).toHaveLength(26);
        expect(() => w.service.history(runId, { cursor: 'x' })).toThrow(/not a cursor/);

        const detail = w.service.call(runId, 0);

        expect(detail.prompt).toEqual({ text: 'long', chars: 4, truncated: false });
        expect(detail.result).toMatchObject({ chars: 25_000, truncated: true });
        expect(detail.result?.text).toHaveLength(20_000);
        expect(detail.resultKind).toBe('text');
        expect(w.service.call(runId, 25).prompt).toMatchObject({ chars: 30_000, truncated: true });
        expect(() => w.service.call(runId, 99)).toThrow(/does not exist/);
    });

    test('list gives the runs of a chat or a project newest first, compact, a page at a time', async () => {
        const w = world();
        const a = await begin(w, script(`return 1`));
        const b = await w.service.start({ originChatId: 'cht_2', script: script(`return await agent('x')`) });
        const c = await begin(w, script(`throw new Error('no')`));

        await Promise.all([a, b.runId, c].map(id => ended(w, id)));

        const mine = w.service.list({ chatId: 'cht_1' });

        expect(mine.runs.map(run => run.runId).sort()).toEqual([a, c].sort());
        expect(mine.total).toBe(2);
        expect(mine.runs.find(run => run.runId === c)).toMatchObject({
            state: 'failed',
            error: expect.stringMatching(/no/),
        });
        expect(w.service.list({ projectId: 'prj_1' }).total).toBe(3);
        expect(w.service.list({ projectId: 'prj_2' })).toEqual({ runs: [], total: 0 });

        const page = w.service.list({ projectId: 'prj_1', limit: 2 });

        expect(page.runs).toHaveLength(2);
        expect(w.service.list({ projectId: 'prj_1', limit: 2, cursor: page.nextCursor }).runs).toHaveLength(1);
        expect(() => w.service.list({})).toThrow(/whose runs/);
    });

    test('a cut never splits a character, and a notice stays inside its cap', async () => {
        const emoji = '🙂';
        const preview = `${'a'.repeat(298)}${emoji}b`;
        const returned = `${'a'.repeat(3998)}${emoji}`;
        const detail = `${'a'.repeat(19_999)}${emoji}`;
        const w = world();

        w.host.on('wide', done(preview));
        w.host.on('huge', done(detail));

        const runId = await begin(
            w,
            script(`
                await agent('wide');
                await agent('huge');
                return ${JSON.stringify(returned)};
            `)
        );
        const status = await ended(w, runId);
        const page = w.service.history(runId, { limit: 2 });
        const full = w.service.call(runId, 1);

        expect(status.result?.text.length).toBeLessThanOrEqual(4000);
        expect(status.result?.truncated).toBe(true);
        expect(hasLoneSurrogate(status.result?.text ?? '')).toBe(false);
        expect(page.calls[0].preview?.length).toBeLessThanOrEqual(300);
        expect(hasLoneSurrogate(page.calls[0].preview ?? '')).toBe(false);
        expect(full.result?.text.length).toBeLessThanOrEqual(20_000);
        expect(hasLoneSurrogate(full.result?.text ?? '')).toBe(false);

        const big = world();
        const told = await begin(big, script(`return ${JSON.stringify('n'.repeat(20_000))}`));

        await ended(big, told);
        expect(big.host.notices[0].result?.length).toBeLessThanOrEqual(NOTICE_RESULT_CHARS);
        expect(big.host.notices[0].result).toContain('characters in all');
        expect(hasLoneSurrogate(big.host.notices[0].result ?? '')).toBe(false);
    });
});

describe('a crash after every persisted change', () => {
    test('each snapshot finishes like the uninterrupted run, and a succeeded call is not run again', async () => {
        const source = script(`return [await agent('same'), await agent('same')]`);
        const answer: Behavior = (request, chatId) => ({
            kind: 'succeeded',
            value: request.index === 0 ? 'one' : 'two',
            chatId,
        });
        const baseline = world();

        baseline.host.on('same', answer);

        const baseId = await begin(baseline, source);

        expect(resultOf(await ended(baseline, baseId))).toEqual(['one', 'two']);

        const crashing = world();
        const snapshots: Uint8Array[] = [];

        crashing.host.on('same', answer);
        crashing.store.subscribe(events => {
            if (events.some(event => event.data.type.startsWith('workflow.'))) {
                snapshots.push(Buffer.from(crashing.db.serialize()));
            }
        });

        const runId = await begin(crashing, source);

        await ended(crashing, runId);
        expect(snapshots.length).toBeGreaterThan(5);

        const dir = tempDir();
        let sawOpen = false;
        let sawFinal = false;

        for (let n = 0; n < snapshots.length; n++) {
            const path = join(dir, `${n}.db`);

            writeFileSync(path, snapshots[n]);

            const db = openDatabase(path);
            const run = getWorkflowRun(db, runId);
            const atCrash = listWorkflowCalls(db, runId).map(call => ({ index: call.index, state: call.state }));
            const host = new ScriptedHost(`snap-${n}`);

            for (const [chat, folder] of crashing.host.folders) {
                host.folders.set(chat, folder);
            }

            host.on('same', answer);

            const restored = assemble(db, host, crashing.config, crashing.folder);

            if (run?.state === 'queued' || run?.state === 'running') {
                sawOpen = true;
                restored.service.recover();
            } else if (run?.state === 'succeeded') {
                sawFinal = true;
            }

            expect(resultOf(await ended(restored, runId))).toEqual(['one', 'two']);

            const ran = host.executed.map(request => request.index);

            expect(new Set(ran).size).toBe(ran.length);

            for (const call of atCrash) {
                const times = ran.filter(index => index === call.index).length;

                // A call that had already succeeded stays recorded. One that was still going runs once more, and only once.
                expect(times).toBe(call.state === 'succeeded' ? 0 : 1);
            }
        }

        // The copies were taken as the run went, not one image of the end repeated.
        expect(sawOpen).toBe(true);
        expect(sawFinal).toBe(true);
    }, 60_000);
});

test('disabling Clowdy workflows denies new starts while existing runs remain inspectable', async () => {
    const w = world();
    expect(readDelegation(w.db).clowdyWorkflows ?? true).toBe(true);
    const runId = await begin(w, script('return 1'));
    writeDelegation(w.db, { clowdyWorkflows: false });
    await expect(begin(w, script('return 2'))).rejects.toMatchObject({ code: 'conflict' });
    expect(resultOf(await ended(w, runId))).toBe(1);
    writeDelegation(w.db, { clowdyWorkflows: true });
    expect(await begin(w, script('return 3'))).not.toBe(runId);
});
