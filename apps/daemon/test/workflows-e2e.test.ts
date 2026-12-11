import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

import { getChat, listChats } from '../src/db/chats';
import { listItems } from '../src/db/items';
import { getWorkflowRun } from '../src/db/workflowRuns';
import { ToolBridge } from '../src/engine/acp/bridge';
import { toolsFor } from '../src/runs/tools';
import { defaultSystemSkillsSource } from '../src/skills/materialize';
import {
    cleanTempDirs,
    latch,
    restartHarness,
    ScriptEngine,
    scriptEngines,
    startHarness,
    tempDir,
    toolDeps,
    waitFor,
} from './helpers';

import type { Chat, StreamItemBody } from '@clowdy/protocol';
import type { EngineEvent } from '../src/engine/types';
import type { Harness, Script, Turn } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

const bridges: ToolBridge[] = [];

afterEach(async () => {
    bridges.splice(0).forEach(bridge => bridge.stop());
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

/** A turn that says each text as a message of its own and ends. */
function says(...texts: string[]): Script {
    return async function* ({ number }) {
        yield { type: 'session', sessionId: `s-${number}` };

        for (const text of texts) {
            yield { type: 'text', delta: text, done: true };
        }

        yield { type: 'done', result: texts.at(-1) };
    };
}

/** A turn that says `say`, then holds until the latch is released (or the run is stopped), then ends. */
function held(gate: ReturnType<typeof latch>, say = 'working'): Script {
    return async function* ({ number, signal }) {
        yield { type: 'session', sessionId: `s-${number}` };
        yield { type: 'text', delta: say, done: true };
        await gate.wait(signal);
        yield { type: 'done', result: say };
    };
}

/** A turn that fails the way an overloaded agent does: a failure worth another attempt. */
const overloaded: Script = async function* ({ number }) {
    yield { type: 'session', sessionId: `s-${number}` };
    yield { type: 'error', message: 'Overloaded', retryable: false, code: 'overloaded' };
};

/** What a tool answered: the value, or the message of its refusal. */
type Answer = { ok: true; value: any } | { ok: false; error: string };

/** Calls a tool of the turn's session as its model would, and gives back what it answered, or the refusal, instead of throwing. */
async function* use(turn: Turn, name: string, input: unknown = {}): AsyncGenerator<EngineEvent, Answer> {
    try {
        return { ok: true, value: yield* turn.call(name, input) };
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
}

/** A turn of a worker of a structured call: submits each value with `workflow_result` until one is accepted, keeping what the tool said. */
function submits(values: unknown[], said: Answer[] = []): Script {
    return async function* (turn) {
        yield { type: 'session', sessionId: `s-${turn.number}` };

        for (const value of values) {
            const answer = yield* use(turn, 'workflow_result', { value });

            said.push(answer);

            if (answer.ok) {
                break;
            }
        }

        yield { type: 'text', delta: 'Submitted', done: true };
        yield { type: 'done', result: 'Submitted' };
    };
}

/** A script for the tests, with the front matter every workflow needs. */
const script = (name: string, body: string, meta = '') =>
    `export const meta = { name: '${name}', description: 'The ${name} workflow'${meta} };\n\n${body}\n`;

const TWO_STAGES = script(
    'two-stage',
    `phase('Count');
const counted = await agent('Count the files in src', { label: 'count' });
phase('Report');
const report = await agent(\`Report the count: \${counted}\`, {
    label: 'report',
    schema: { type: 'object', properties: { total: { type: 'number' } }, required: ['total'], additionalProperties: false },
});
log('both calls are done');
return { counted, total: report.total };`,
    ", phases: [{ title: 'Count' }, { title: 'Report' }]"
);

/** The engine of a test daemon: the turn whose prompt holds a route's text runs that route, any other turn answers "Done". */
function makeEngine() {
    const routes: [string, Script][] = [];
    const engine = new ScriptEngine(async function* (turn) {
        const route = routes.find(([text]) => turn.options.prompt.includes(text));

        yield* (route ? route[1] : says('Done'))(turn);
    });

    return { engine, on: (text: string, route: Script) => routes.push([text, route]) };
}

/** What a test reads and does on a daemon, bound to it: bound again to the daemon a restart makes. */
function bind(h: Harness, projectId: string) {
    const { store, runs } = h.daemon.services;
    const chatOf = (chatId: string) => getChat(store.db, chatId) as Chat;
    const runOf = (chatId: string) => h.run(chatOf(chatId).orchestratorRunId as string);
    const bodies = (chatId: string): StreamItemBody[] =>
        listItems(store.db, runOf(chatId).id, 0).map(item => item.body);
    /** Runs a tool of a chat's orchestrator as its agent would: the very definition its turn gets. */
    const exec = async (chatId: string, name: string, input: Record<string, unknown> = {}): Promise<any> => {
        const run = runOf(chatId);
        const tool = toolsFor(toolDeps(h.daemon.services), run, runs.modeOf(run)).find(
            candidate => candidate.name === name
        );

        if (!tool) {
            throw new Error(`${run.name} has no ${name} tool`);
        }

        return tool.execute(input, new AbortController().signal);
    };
    /** What a chat was told when workflow runs ended, oldest first. */
    const notices = (chatId: string) =>
        bodies(chatId).flatMap(body => (body.kind === 'user' && body.from?.kind === 'workflow' ? [body] : []));
    /** The chats started for the calls of workflow runs, whichever run, oldest first. */
    const workers = () => listChats(store.db, projectId).filter(chat => chat.workflowRunId !== undefined);
    const stateOf = (runId: string) => getWorkflowRun(store.db, runId)?.state;

    return { h, store, chatOf, runOf, bodies, exec, notices, workers, stateOf };
}

/**
 * A daemon whose one engine runs the routes of the test, with its workflow waits made instant: a transient failure is tried again at once. The origin chat is
 * one the test starts with `startOrigin`; its turn calls the real tools, as its model would.
 */
async function setup(overrides: Parameters<typeof startHarness>[0] = {}, pooled = false) {
    const { engine, on } = makeEngine();
    const h = await startHarness(overrides, {
        engines: pooled
            ? new Map([
                  ['fake', engine],
                  ['claude', engine],
              ])
            : scriptEngines(engine),
        workflowDelay: async () => undefined,
    });

    harnesses.push(h);

    const project = h.openRepo();
    const view = bind(h, project.id);
    let origins = 0;
    /** A chat whose turn is `route`, started with a message no other turn holds; resolves once the turn has ended or, with `rests: false`, once it runs. */
    const startOrigin = async (route: Script, { rests = true, worktree = false } = {}) => {
        const { chat } = (await h.okAsync('chat.create', {
            projectId: project.id,
            ...(worktree && { workspace: { mode: 'new' } }),
        })) as { chat: Chat };
        const text = `Start the workflow number ${origins++}`;

        on(text, route);
        h.ok('chat.send', { chatId: chat.id, text });
        await waitFor(
            () =>
                view.chatOf(chat.id).orchestratorRunId &&
                view.runOf(chat.id).status === (rests ? 'succeeded' : 'running'),
            rests ? 'the origin to rest' : 'the origin to run'
        );

        return view.chatOf(chat.id);
    };

    /** Stops the daemon and starts another on its data, with an engine of its own: the routes of the new one are the test's to give. */
    const restart = async () => {
        await h.stop();

        const next = makeEngine();
        const again = await restartHarness(h, {
            engines: pooled
                ? new Map([
                      ['fake', next.engine],
                      ['claude', next.engine],
                  ])
                : scriptEngines(next.engine),
            workflowDelay: async () => undefined,
        });

        harnesses.push(again);

        return { ...bind(again, project.id), engine: next.engine, on: next.on };
    };

    return { ...view, engine, on, project, startOrigin, restart };
}

/** What a run returned, as the JSON text `workflow_status` shows. */
const resultOf = async (
    exec: ReturnType<typeof bind>['exec'],
    chatId: string,
    runId: string
): Promise<string | undefined> => (await exec(chatId, 'workflow_status', { run: runId })).result?.text;

describe('workflows through the real tools', () => {
    test('validates a script and says where the wrong ones are wrong', async () => {
        const seen: Record<string, Answer> = {};
        const { startOrigin } = await setup();

        await startOrigin(async function* (turn) {
            yield { type: 'session', sessionId: 's' };
            seen.valid = yield* use(turn, 'workflow_validate', { script: TWO_STAGES });
            // `meta` is not a literal: the line of the call is named.
            seen.meta = yield* use(turn, 'workflow_validate', {
                script: "export const meta = {\n    name: 'broken-meta',\n    description: 'Broken'.toUpperCase(),\n};\nreturn 1;",
            });
            seen.syntax = yield* use(turn, 'workflow_validate', {
                script: script('syntax-error', 'const a = 1;\nconst b = ;\nreturn a;'),
            });
            seen.neither = yield* use(turn, 'workflow_validate', {});
            seen.both = yield* use(turn, 'workflow_validate', { script: TWO_STAGES, name: 'two-stage' });
            seen.escape = yield* use(turn, 'workflow_validate', { scriptPath: '../outside.js' });
            seen.missing = yield* use(turn, 'workflow_validate', { name: 'not-there' });
            seen.args = yield* use(turn, 'workflow_validate', {
                script: script(
                    'with-input',
                    'return args.n;',
                    ", inputSchema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] }"
                ),
                args: '{"n":"many"}',
            });
            seen.badJson = yield* use(turn, 'workflow_validate', { script: TWO_STAGES, args: '{"n":' });
            yield { type: 'done', result: 'Checked' };
        });

        expect(seen.valid).toEqual({
            ok: true,
            value: {
                ok: true,
                name: 'two-stage',
                description: 'The two-stage workflow',
                phases: [{ title: 'Count' }, { title: 'Report' }],
                errors: [],
            },
        });
        expect(seen.meta).toMatchObject({ ok: true, value: { ok: false, errors: [{ line: 3 }] } });
        // The syntax error of the body is on the line of the body that holds it: the third of the file, after `meta` and the blank line.
        expect(seen.syntax).toMatchObject({ ok: true, value: { ok: false, errors: [{ line: 4 }] } });
        // A script that cannot be read is an answer with the reason, not a failure of the tool.
        for (const key of ['neither', 'both', 'escape', 'missing'] as const) {
            const answer = seen[key] as Extract<Answer, { ok: true }>;

            expect({ key, ok: answer.ok, valid: answer.value.ok }).toEqual({ key, ok: true, valid: false });
            expect(typeof answer.value.errors[0].message).toBe('string');
        }

        expect((seen.neither as any).value.errors[0].message).toContain('exactly one of script, scriptPath and name');
        expect((seen.args as any).value.errors[0].message).toContain('inputSchema');
        // A bad JSON is an error that names the field.
        expect(seen.badJson).toMatchObject({ ok: false, error: expect.stringContaining('args is not valid JSON') });
    });
    test('runs a two-stage workflow: a text call that is retried after a transient failure, then a structured call that is repaired, and tells the origin once', async () => {
        const { startOrigin, on, exec, chatOf, runOf, notices, workers, bodies, engine, h, stateOf } = await setup();
        const countGate = latch();
        const reportGate = latch();
        const submitted: Answer[] = [];
        let counts = 0;
        const started: Record<string, Answer> = {};

        // The first attempt of the text call fails the way an overloaded agent does; the second is held until the test has looked at the run.
        on('Count the files in src', async function* (turn) {
            if (++counts === 1) {
                yield* overloaded(turn);

                return;
            }

            yield* held(countGate, '12')(turn);
        });
        // The structured call submits a value the schema refuses, then one it accepts, in the same turn.
        on('Report the count: 12', async function* (turn) {
            await reportGate.wait(turn.signal);
            yield* submits([{ total: 'twelve' }, { total: 12 }], submitted)(turn);
        });

        const origin = await startOrigin(async function* (turn) {
            yield { type: 'session', sessionId: 's' };
            started.run = yield* use(turn, 'workflow_run', { script: TWO_STAGES });
            yield { type: 'text', delta: 'The workflow is running', done: true };
            yield { type: 'done', result: 'The workflow is running' };
        });

        const runId = (started.run as any).value.runId as string;

        expect(started.run.ok).toBe(true);
        expect(runId).toMatch(/^wfr_/);
        expect(['queued', 'running']).toContain((started.run as any).value.state);

        // The first call is being carried out for the second time: its status says so.
        await waitFor(
            () => engine.prompts.filter(prompt => prompt.includes('Count the files in src')).length === 2,
            'the retry'
        );

        const midway = await exec(origin.id, 'workflow_status', { run: runId });

        expect(midway).toMatchObject({
            runId,
            name: 'two-stage',
            state: 'running',
            phase: 'Count',
            phases: [{ title: 'Count' }, { title: 'Report' }],
            calls: { total: 1, running: 1, succeeded: 0, replayed: 0 },
            notice: 'pending',
        });
        expect(midway).not.toHaveProperty('result');
        expect(chatOf(origin.id).completion).toBeUndefined();

        countGate.release();
        await waitFor(() => engine.prompts.some(prompt => prompt.includes('Report the count: 12')), 'the second stage');

        const later = await exec(origin.id, 'workflow_status', { run: runId });

        expect(later).toMatchObject({
            state: 'running',
            phase: 'Report',
            calls: { total: 2, running: 1, succeeded: 1 },
        });

        reportGate.release();
        await waitFor(() => stateOf(runId) === 'succeeded', 'the run to succeed');

        const done = await exec(origin.id, 'workflow_status', { run: runId });

        expect(done).toMatchObject({
            state: 'succeeded',
            calls: { total: 2, succeeded: 2, failed: 0, live: 2, replayed: 0 },
            result: { text: '{"counted":"12","total":12}', chars: 27, truncated: false },
            logLines: 1,
        });
        // The refused value was answered with the errors, the accepted one with the go-ahead.
        expect(submitted.map(answer => answer.ok)).toEqual([false, true]);
        expect((submitted[0] as any).error).toContain('does not match the schema');

        // The calls, a page at a time: the transient failure is the first call's second attempt, and each attempt had a worker of its own.
        const firstPage = await exec(origin.id, 'workflow_history', { run: runId, limit: 1 });

        expect(firstPage).toMatchObject({
            runId,
            total: 2,
            nextCursor: '0',
            calls: [
                {
                    index: 0,
                    label: 'count',
                    phase: 'Count',
                    state: 'succeeded',
                    attempts: 2,
                    replayed: false,
                    preview: '12',
                },
            ],
        });
        expect(firstPage.calls[0].chats).toHaveLength(2);

        const secondPage = await exec(origin.id, 'workflow_history', {
            run: runId,
            limit: 1,
            cursor: firstPage.nextCursor,
        });

        expect(secondPage).toMatchObject({ calls: [{ index: 1, label: 'report', phase: 'Report', attempts: 1 }] });
        expect(secondPage).not.toHaveProperty('nextCursor');

        const detail = await exec(origin.id, 'workflow_history', { run: runId, call: 1 });

        expect(detail).toMatchObject({
            index: 1,
            state: 'succeeded',
            resultKind: 'json',
            prompt: { text: 'Report the count: 12', truncated: false },
            result: { text: '{"total":12}' },
        });
        expect(
            await exec(origin.id, 'workflow_history', { run: runId, call: 9 }).catch((error: Error) => error.message)
        ).toContain('does not exist');

        // The list of this chat and of the project.
        const listed = await exec(origin.id, 'workflow_list', {});

        expect(listed).toMatchObject({
            total: 1,
            runs: [{ runId, name: 'two-stage', state: 'succeeded', calls: { total: 2, failed: 0 } }],
        });
        expect(await exec(origin.id, 'workflow_list', { all: true })).toMatchObject({ total: 1 });

        // The origin was told once, with the run's id, and a turn of it started for the message: its stream holds the message, and the engine ran it.
        expect(notices(origin.id)).toHaveLength(1);
        expect(notices(origin.id)[0]).toMatchObject({
            kind: 'user',
            from: { kind: 'workflow', runId, name: 'two-stage', state: 'succeeded' },
        });
        expect((notices(origin.id)[0] as any).text).toContain(`(${runId}) succeeded`);
        expect((notices(origin.id)[0] as any).text).toContain('{"counted":"12","total":12}');
        await waitFor(
            () =>
                runOf(origin.id).status === 'succeeded' &&
                engine.prompts.some(prompt => prompt.includes(`(${runId}) succeeded`)),
            'the origin to be woken'
        );
        expect(await exec(origin.id, 'workflow_status', { run: runId })).toMatchObject({ notice: 'delivered' });
        const completion = await waitFor(() => chatOf(origin.id).completion, 'completion after the workflow report');
        expect(completion.at).toBeGreaterThanOrEqual(runOf(origin.id).finishedAt!);

        // The workers are threads of the origin, marked as the run's: three of them (the call that was tried twice has two), listed only when asked, and none woke the origin.
        expect(workers()).toHaveLength(3);
        expect(workers().map(chat => [chat.parentChatId, chat.workflowRunId])).toEqual([
            [origin.id, runId],
            [origin.id, runId],
            [origin.id, runId],
        ]);
        expect(workers().map(chat => chat.workflowCall)).toEqual([0, 0, 1]);

        const plain = await exec(origin.id, 'thread_list', {});

        expect(plain).toMatchObject({ threads: [], workflowWorkers: 3 });
        expect((await exec(origin.id, 'thread_list', { workers: true })).threads).toHaveLength(3);
        expect(bodies(origin.id).filter(body => body.kind === 'user' && body.from?.kind === 'threadNotice')).toEqual(
            []
        );
        // The origin had two turns: the one that started the run and the one the message started. A thread's own chat is not the origin's.
        expect(engine.turns.filter(turn => turn.prompt.includes('Start the workflow number'))).toHaveLength(1);
        expect(chatOf(workers()[0].id).parentChatId).toBe(origin.id);
        expect(h.daemon.services.workflows.status(runId).state).toBe('succeeded');
    });
    test('queues the message that ends a run while the origin is busy, and starts its turn when the turn it was in is over', async () => {
        const { startOrigin, on, exec, chatOf, runOf, notices, engine, stateOf } = await setup();
        const stay = latch();
        const started: Record<string, Answer> = {};
        const SOLO = script('solo', "return await agent('Answer at once');");

        on('Answer at once', says('Done at once'));

        const origin = await startOrigin(
            async function* (turn) {
                yield { type: 'session', sessionId: 's' };
                started.run = yield* use(turn, 'workflow_run', { script: SOLO });
                // The origin's turn goes on after it has started the run.
                await stay.wait(turn.signal);
                yield { type: 'done', result: 'Waited' };
            },
            { rests: false }
        );

        await waitFor(() => started.run, 'the origin to start the run');

        const runId = (started.run as any).value.runId as string;

        await waitFor(() => stateOf(runId) === 'succeeded', 'the run to end');
        await waitFor(() => (chatOf(origin.id).queue ?? []).length === 1, 'the message to wait in the queue');

        // One message waits for the turn that is over soon, and no turn of the origin was started for it.
        expect(chatOf(origin.id).queue?.[0]).toMatchObject({ from: { kind: 'workflow', runId, state: 'succeeded' } });
        expect(engine.prompts.filter(prompt => prompt.includes(`(${runId})`))).toEqual([]);
        expect(await exec(origin.id, 'workflow_status', { run: runId })).toMatchObject({ notice: 'delivered' });

        stay.release();
        await waitFor(
            () => engine.prompts.some(prompt => prompt.includes(`(${runId}) succeeded`)),
            'the queued message to start a turn'
        );
        await waitFor(() => runOf(origin.id).status === 'succeeded', 'the origin to rest again');

        expect(chatOf(origin.id).queue ?? []).toEqual([]);
        expect(notices(origin.id)).toHaveLength(1);
        expect((notices(origin.id)[0] as any).text).toContain('"Done at once"');
        expect(engine.prompts.filter(prompt => prompt.includes(`(${runId}) succeeded`))).toHaveLength(1);
    });

    test('stops a run whose worker is running: the worker is cancelled and its session closed, no later call starts, and the origin hears once', async () => {
        const { startOrigin, on, exec, runOf, chatOf, notices, workers, engine, stateOf } = await setup();
        const hold = latch();
        const ended: boolean[] = [];
        const started: Record<string, Answer> = {};
        const TWO = script(
            'two-steps',
            "const first = await agent('Take the first step');\nreturn await agent(`Take the second step after ${first}`);"
        );

        on('Take the first step', async function* (turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            yield { type: 'text', delta: 'Stepping', done: true };

            try {
                await hold.wait(turn.signal);
            } finally {
                ended.push(turn.signal.aborted);
            }

            yield { type: 'done', result: 'Stepped' };
        });

        const origin = await startOrigin(async function* (turn) {
            yield { type: 'session', sessionId: 's' };
            started.run = yield* use(turn, 'workflow_run', { script: TWO });
            yield { type: 'done', result: 'Started' };
        });
        const runId = (started.run as any).value.runId as string;

        await waitFor(() => workers().length === 1 && runOf(workers()[0].id).status === 'running', 'the worker to run');

        const stopped = await exec(origin.id, 'workflow_stop', { run: runId });

        expect(stopped).toEqual({ runId, state: 'cancelled', changed: true, message: 'The run was cancelled' });
        expect(stateOf(runId)).toBe('cancelled');

        // The worker was stopped as the person's Stop does it, its session was aborted and closed, and nothing else was started.
        await waitFor(() => runOf(workers()[0].id).status === 'cancelled', 'the worker to be cancelled');
        await waitFor(() => ended.length === 1, 'the worker session to end');
        expect(ended).toEqual([true]);
        await waitFor(() => engine.closed >= engine.turns.length, 'every session to close');
        expect(engine.prompts.filter(prompt => prompt.includes('Take the second step'))).toEqual([]);
        expect(workers()).toHaveLength(1);

        // The call that was running is cancelled in the run's record.
        expect(await exec(origin.id, 'workflow_history', { run: runId })).toMatchObject({
            calls: [{ index: 0, state: 'cancelled' }],
        });

        // The origin heard once that the run was cancelled, and a second stop changes nothing and says so.
        await waitFor(() => notices(origin.id).length === 1, 'the origin to be told');
        expect(notices(origin.id)[0]).toMatchObject({ from: { kind: 'workflow', runId, state: 'cancelled' } });
        expect(await exec(origin.id, 'workflow_stop', { run: runId })).toMatchObject({
            state: 'cancelled',
            changed: false,
            message: expect.stringContaining('over already'),
        });
        await waitFor(
            () =>
                runOf(origin.id).status === 'succeeded' &&
                engine.prompts.some(prompt => prompt.includes(`(${runId}) cancelled`)),
            'the origin to hear it'
        );
        expect(notices(origin.id)).toHaveLength(1);
        expect(chatOf(origin.id).queue ?? []).toEqual([]);
    });
    test('a pooled worker rejected after starting work fails without replaying its turn', async () => {
        const { h, on, startOrigin, workers, stateOf, runOf, engine } = await setup({}, true);
        h.ok('settings.setDelegation', {
            settings: { default: [{ kind: 'model', engine: 'claude', model: 'sonnet' }] },
        });
        on('Spend once', async function* () {
            yield { type: 'session', sessionId: 'quota' };
            yield { type: 'text', delta: 'Work started', done: true };
            yield { type: 'limit', status: 'rejected', resetsAt: Date.now() + 60_000 };
        });
        await startOrigin(async function* (turn) {
            yield { type: 'session', sessionId: 's' };
            yield* use(turn, 'workflow_run', {
                script: script('quota', "return await agent('Spend once');"),
            });
            yield { type: 'done', result: 'Started' };
        });
        await waitFor(() => workers().length === 1, 'pooled worker created');
        const worker = workers()[0];
        await waitFor(() => stateOf(worker.workflowRunId!) === 'failed', 'quota failure is terminal');
        expect(runOf(worker.id).status).toBe('failed');
        expect(engine.prompts.filter(prompt => prompt.includes('Spend once'))).toHaveLength(1);
    });

    test('pooled workflow keeps recorded worker selections on restart instead of replaying completed work', async () => {
        const first = await setup({}, true);
        const hold = latch();
        first.h.ok('settings.setDelegation', {
            settings: {
                default: [{ kind: 'model', engine: 'claude', model: 'sonnet' }],
            },
        });
        first.on('Pool one', says('first'));
        first.on('Pool two', held(hold, 'working'));
        const origin = await first.startOrigin(async function* (turn) {
            yield { type: 'session', sessionId: 's' };
            yield* use(turn, 'workflow_run', {
                script: script('pooled', "await agent('Pool one'); return await agent('Pool two');"),
            });
            yield { type: 'done', result: 'Started' };
        });
        await waitFor(
            () => first.workers().length === 2 && first.runOf(first.workers()[1].id).status === 'running',
            'second pooled worker'
        );
        const runId = first.workers()[0].workflowRunId!;
        first.h.ok('settings.setDelegation', {
            settings: {
                default: [{ kind: 'model', engine: 'claude', model: 'opus' }],
            },
        });
        const after = await first.restart();
        after.on('Pool two', says('second'));
        await waitFor(() => after.stateOf(runId) === 'succeeded', 'pooled workflow continues', 8000);
        expect(after.engine.prompts.filter(prompt => prompt.includes('Pool one'))).toEqual([]);
        expect(after.workers().at(-1)?.model).toBe('sonnet');
        expect(await resultOf(after.exec, origin.id, runId)).toBe('"second"');
    });

    test('unfinished workflow calls with a removed role keep their recorded selection on restart', async () => {
        const first = await setup({}, true);
        first.on('Role one', says('first'));
        first.on('Role two', held(latch(), 'working'));
        const origin = await first.startOrigin(async function* (turn) {
            yield { type: 'session', sessionId: 's' };
            yield* use(turn, 'workflow_run', {
                script: script(
                    'removed-role',
                    "await agent('Role one', { role: 'advisor' }); return await agent('Role two', { role: 'advisor' });"
                ),
            });
            yield { type: 'done', result: 'Started' };
        });
        await waitFor(
            () => first.workers().length === 2 && first.runOf(first.workers()[1].id).status === 'running',
            'second role worker'
        );
        const runId = first.workers()[0].workflowRunId!;
        first.h.ok('settings.setDelegation', { settings: { removedBuiltinRoles: ['advisor'] } });
        const after = await first.restart();
        after.on('Role two', says('second'));
        await waitFor(() => after.stateOf(runId) === 'succeeded', 'workflow continues with its recorded role', 8000);
        expect(after.engine.prompts.filter(prompt => prompt.includes('Role one'))).toEqual([]);
        expect(after.workers().at(-1)?.delegationRole).toEqual({ id: 'advisor', label: 'Advisor' });
        expect(await resultOf(after.exec, origin.id, runId)).toBe('"second"');
    });

    test('goes on after a restart in the middle: the finished call is replayed, the running one runs again with the note, and the origin hears once', async () => {
        const STEPS = script(
            'three-steps',
            `const one = await agent('Step one: list the files', { label: 'one' });
const two = await agent(\`Step two after \${one}\`, { label: 'two' });
const three = await agent(\`Step three after \${two}\`, { label: 'three' });
return [one, two, three];`
        );
        const answers = (on: ReturnType<typeof makeEngine>['on']) => {
            on('Step one', says('files-listed'));
            on('Step two', says('edited'));
            on('Step three', says('summary'));
        };

        // The same script, uninterrupted, on a daemon of its own: what the restarted run must return.
        const clean = await setup();
        const cleanStarted: Record<string, Answer> = {};

        answers(clean.on);

        const cleanOrigin = await clean.startOrigin(async function* (turn) {
            yield { type: 'session', sessionId: 's' };
            cleanStarted.run = yield* use(turn, 'workflow_run', { script: STEPS });
            yield { type: 'done', result: 'Started' };
        });
        const cleanId = (cleanStarted.run as any).value.runId as string;

        await waitFor(() => clean.stateOf(cleanId) === 'succeeded', 'the uninterrupted run to succeed');

        const expected = await resultOf(clean.exec, cleanOrigin.id, cleanId);

        expect(expected).toBe('["files-listed","edited","summary"]');

        // The run that is cut off: the first call finished, the second is running, the third has not been asked for.
        const first = await setup();
        const hold = latch();
        const started: Record<string, Answer> = {};

        first.on('Step one', says('files-listed'));
        first.on('Step two', held(hold, 'editing'));

        const origin = await first.startOrigin(async function* (turn) {
            yield { type: 'session', sessionId: 's' };
            started.run = yield* use(turn, 'workflow_run', { script: STEPS });
            yield { type: 'done', result: 'Started' };
        });
        const runId = (started.run as any).value.runId as string;

        await waitFor(
            () => first.workers().length === 2 && first.runOf(first.workers()[1].id).status === 'running',
            'the second call to be running'
        );
        expect(first.stateOf(runId)).toBe('running');

        const second = await first.restart();

        answers(second.on);

        await waitFor(() => second.stateOf(runId) === 'succeeded', 'the run to continue and succeed', 8000);

        // The result is the one the uninterrupted run gave, and the run says it was continued once.
        expect(await resultOf(second.exec, origin.id, runId)).toBe(expected);

        const status = await second.exec(origin.id, 'workflow_status', { run: runId });

        expect(status).toMatchObject({
            state: 'succeeded',
            recoveries: 1,
            calls: { total: 3, succeeded: 3, replayed: 1, live: 2 },
        });

        // The first call's worker was not made again; the second was made again with the note; the third started live without it.
        expect(second.engine.prompts.filter(prompt => prompt.includes('Step one'))).toEqual([]);

        const twoPrompts = second.engine.prompts.filter(prompt => prompt.includes('Step two after files-listed'));

        expect(twoPrompts).toHaveLength(1);
        expect(twoPrompts[0]).toContain('interrupted by a restart');
        expect(twoPrompts[0]).toContain('Look at the current state');

        const threePrompts = second.engine.prompts.filter(prompt => prompt.includes('Step three after edited'));

        expect(threePrompts).toHaveLength(1);
        expect(threePrompts[0]).not.toContain('interrupted by a restart');
        expect(second.workers().map(chat => chat.workflowCall)).toEqual([0, 1, 1, 2]);

        const history = await second.exec(origin.id, 'workflow_history', { run: runId });

        expect(history.calls.map((call: any) => [call.index, call.state, call.attempts])).toEqual([
            [0, 'succeeded', 1],
            [1, 'succeeded', 2],
            [2, 'succeeded', 1],
        ]);

        // The origin was told once, after the restart, not before.
        await waitFor(() => second.notices(origin.id).length === 1, 'the origin to be told');
        expect(second.engine.prompts.filter(prompt => prompt.includes(`(${runId}) succeeded`))).toHaveLength(1);
        expect(first.engine.prompts.filter(prompt => prompt.includes(`(${runId})`))).toEqual([]);
        await waitFor(() => second.runOf(origin.id).status === 'succeeded', 'the origin to rest');
        expect(second.notices(origin.id)).toHaveLength(1);
    });
    test('never has more workers than the run may: six calls through real chats with two at once, and no deadlock when the daemon allows one run', async () => {
        const SIX = script(
            'six-at-once',
            'return await parallel([1, 2, 3, 4, 5, 6].map(n => () => agent(`Work item ${n}`, { label: `item ${n}` })));'
        );
        const { startOrigin, on, exec, workers, runOf, engine, stateOf } = await setup({
            workflowMaxConcurrentAgents: 2,
        });
        const gates = new Map(Array.from({ length: 6 }, (_, index) => [index + 1, latch()] as const));
        let live = 0;
        let peak = 0;
        const started: Record<string, Answer> = {};

        on('Work item', async function* (turn) {
            const n = Number(/Work item (\d)/.exec(turn.options.prompt)?.[1]);

            live++;
            peak = Math.max(peak, live);

            try {
                yield { type: 'session', sessionId: `s-${turn.number}` };
                yield { type: 'text', delta: `item ${n}`, done: true };
                await (gates.get(n) as ReturnType<typeof latch>).wait(turn.signal);
            } finally {
                live--;
            }

            yield { type: 'done', result: `item ${n} done` };
        });

        const origin = await startOrigin(async function* (turn) {
            yield { type: 'session', sessionId: 's' };
            started.run = yield* use(turn, 'workflow_run', { script: SIX });
            yield { type: 'done', result: 'Started' };
        });
        const runId = (started.run as any).value.runId as string;
        const running = () => workers().filter(chat => runOf(chat.id).status === 'running').length;

        await waitFor(() => running() === 2, 'two workers to run');
        // Give a third every chance to start: it must not.
        await Bun.sleep(80);
        expect(workers()).toHaveLength(2);
        // The calls that wait for a place are not recorded yet: a call is made when it may start.
        expect(await exec(origin.id, 'workflow_status', { run: runId })).toMatchObject({
            calls: { total: 2, running: 2 },
        });

        // One worker ends and the next in line takes its place, in order, and never more than two work.
        for (const n of [1, 2, 3, 4]) {
            (gates.get(n) as ReturnType<typeof latch>).release();
            await waitFor(
                () => engine.prompts.some(prompt => prompt.includes(`Work item ${n + 2}`)),
                `item ${n + 2} to start`
            );
            expect(live).toBeLessThanOrEqual(2);
        }

        gates.get(5)?.release();
        gates.get(6)?.release();
        await waitFor(() => stateOf(runId) === 'succeeded', 'the run to succeed');

        expect(peak).toBe(2);
        expect(await resultOf(exec, origin.id, runId)).toBe(
            '["item 1 done","item 2 done","item 3 done","item 4 done","item 5 done","item 6 done"]'
        );
        expect(workers()).toHaveLength(6);
    });

    test('does not deadlock when the daemon lets one run work at a time: the script holds no place of its own', async () => {
        const { startOrigin, on, exec, stateOf } = await setup({
            maxRuns: 1,
            engineCaps: { claude: 6, codex: 4, fake: 1 },
        });
        const THREE = script(
            'one-place',
            'const all = await parallel([1, 2, 3].map(n => () => agent(`Take place ${n}`)));\nreturn all;'
        );
        const started: Record<string, Answer> = {};

        on('Take place', says('taken'));

        const origin = await startOrigin(async function* (turn) {
            yield { type: 'session', sessionId: 's' };
            started.run = yield* use(turn, 'workflow_run', { script: THREE });
            yield { type: 'done', result: 'Started' };
        });
        const runId = (started.run as any).value.runId as string;

        await waitFor(() => stateOf(runId) === 'succeeded', 'the run to succeed', 8000);
        expect(await resultOf(exec, origin.id, runId)).toBe('["taken","taken","taken"]');
    });

    test('is cancelled with the chat that started it: archiving or deleting the origin stops the run and its workers, and nobody is told', async () => {
        for (const how of ['archive', 'delete', 'delete with its worktree'] as const) {
            const { h, startOrigin, on, exec, runOf, chatOf, workers, stateOf, engine, store } = await setup();
            const hold = latch();
            const ended: boolean[] = [];
            const started: Record<string, Answer> = {};
            const LONG = script(
                'long-one',
                'const a = parallel([1, 2].map(n => () => agent(`Long job ${n}`)));\nreturn await a;'
            );

            on('Long job', async function* (turn) {
                yield { type: 'session', sessionId: `s-${turn.number}` };

                try {
                    await hold.wait(turn.signal);
                } finally {
                    ended.push(turn.signal.aborted);
                }

                yield { type: 'done', result: 'Late' };
            });

            const origin = await startOrigin(
                async function* (turn) {
                    yield { type: 'session', sessionId: 's' };
                    started.run = yield* use(turn, 'workflow_run', { script: LONG });
                    yield { type: 'done', result: 'Started' };
                },
                { worktree: how === 'delete with its worktree' }
            );
            const runId = (started.run as any).value.runId as string;

            await waitFor(
                () => workers().length === 2 && workers().every(chat => runOf(chat.id).status === 'running'),
                `${how}: both workers to run`
            );
            // The workers are at work, and the command still goes through: it cancels the run first.
            const workerIds = workers().map(chat => chat.id);
            const workerRuns = workerIds.map(id => runOf(id).id);

            if (how === 'archive') {
                h.ok('chat.setArchived', { chatId: origin.id, archived: true });

                expect(stateOf(runId)).toBe('cancelled');
                expect(chatOf(origin.id).archivedAt).toBeDefined();
                expect(workerRuns.map(id => h.run(id).status)).toEqual(['cancelled', 'cancelled']);
                // The run is kept as history, abandoned: there is nobody to tell.
                expect(await h.daemon.services.workflows.status(runId)).toMatchObject({
                    state: 'cancelled',
                    notice: 'abandoned',
                });
                expect(workerIds.map(id => chatOf(id).archivedAt !== undefined)).toEqual([true, true]);
            } else {
                // The delete that also removes the chat's worktree waits for git, and is the other handler of the same command.
                if (how === 'delete') {
                    h.ok('chat.delete', { chatId: origin.id });
                } else {
                    await h.okAsync('chat.delete', { chatId: origin.id, removeWorkspace: true });
                }

                // The run goes with its chat.
                expect(stateOf(runId)).toBeUndefined();
                expect(workerIds.map(id => getChat(store.db, id))).toEqual([undefined, undefined]);
            }

            await waitFor(() => ended.length === 2, `${how}: both worker sessions to end`);
            expect(ended).toEqual([true, true]);
            await waitFor(() => engine.closed >= engine.turns.length, `${how}: every session to close`);
            // Nobody was woken: no turn carries the message that ends a run.
            expect(engine.prompts.filter(prompt => prompt.includes(`(${runId})`))).toEqual([]);
            await h.stop();
        }
    });

    test('refuses to archive a chat whose own turn is running, and leaves its workflow running', async () => {
        const { h, startOrigin, on, exec, workers, runOf, stateOf } = await setup();
        const hold = latch();
        const stay = latch();
        const started: Record<string, Answer> = {};
        const ONE = script('one-job', "return await agent('Hold the job');");

        on('Hold the job', held(hold));

        const origin = await startOrigin(
            async function* (turn) {
                yield { type: 'session', sessionId: 's' };
                started.run = yield* use(turn, 'workflow_run', { script: ONE });
                await stay.wait(turn.signal);
                yield { type: 'done', result: 'Waited' };
            },
            { rests: false }
        );

        await waitFor(
            () => started.run && workers().length === 1 && runOf(workers()[0].id).status === 'running',
            'the worker to run'
        );

        const runId = (started.run as any).value.runId as string;
        const refused = h.send('chat.setArchived', { chatId: origin.id, archived: true });

        expect(refused).toMatchObject({ ok: false, error: { code: 'conflict' } });
        expect((refused as any).error.message).toContain('Stop the chat first');
        expect(stateOf(runId)).toBe('running');
        expect(runOf(workers()[0].id).status).toBe('running');
        expect(await exec(origin.id, 'workflow_status', { run: runId })).toMatchObject({ state: 'running' });

        stay.release();
        hold.release();
        await waitFor(() => stateOf(runId) === 'succeeded', 'the run to succeed');
    });

    test('a worker that is stopped and archived by hand fails its call and nothing hangs: the script goes on with null', async () => {
        const { h, startOrigin, on, exec, workers, runOf, chatOf, stateOf } = await setup();
        const hold = latch();
        const started: Record<string, Answer> = {};
        const PAIR = script(
            'a-pair',
            "return await parallel([() => agent('Job that is stopped'), () => agent('Job that finishes')]);"
        );

        on('Job that is stopped', held(hold));
        on('Job that finishes', says('finished'));

        const origin = await startOrigin(async function* (turn) {
            yield { type: 'session', sessionId: 's' };
            started.run = yield* use(turn, 'workflow_run', { script: PAIR });
            yield { type: 'done', result: 'Started' };
        });
        const runId = (started.run as any).value.runId as string;
        const stopped = () => workers().find(chat => chat.workflowCall === 0) as Chat;

        await waitFor(
            () => workers().length === 2 && runOf(stopped().id).status === 'running',
            'the first worker to run'
        );

        // A chat that is working is not archived by hand: it is stopped first, which is the worker's end for the call.
        expect(h.send('chat.setArchived', { chatId: stopped().id, archived: true })).toMatchObject({
            ok: false,
            error: { code: 'conflict' },
        });
        h.ok('run.cancel', { runId: runOf(stopped().id).id });
        h.ok('chat.setArchived', { chatId: stopped().id, archived: true });

        await waitFor(() => stateOf(runId) === 'succeeded', 'the run to succeed without the stopped call');
        expect(await resultOf(exec, origin.id, runId)).toBe('[null,"finished"]');
        expect(chatOf(stopped().id).archivedAt).toBeDefined();
        expect(await exec(origin.id, 'workflow_history', { run: runId })).toMatchObject({
            calls: [
                { index: 0, state: 'failed', error: 'The worker was stopped before it finished' },
                { index: 1, state: 'succeeded' },
            ],
        });
    });
    test('a worker that was waiting for a place when the daemon died is not started again by the restart: the run starts its call again once', async () => {
        // One place for the daemon's agents, and the origin's own turn holds it: the call's worker waits `queued`.
        const { h, startOrigin, on, workers, runOf, stateOf, project } = await setup({
            engineCaps: { claude: 6, codex: 4, fake: 1 },
        });
        const stay = latch();
        const started: Record<string, Answer> = {};
        const ONE = script('waiting-worker', "return await agent('Orphan job');");

        on('Orphan job', says('never started'));

        const origin = await startOrigin(
            async function* (turn) {
                yield { type: 'session', sessionId: 's' };
                started.run = yield* use(turn, 'workflow_run', { script: ONE });
                await stay.wait(turn.signal);
                yield { type: 'done', result: 'Waited' };
            },
            { rests: false }
        );

        await waitFor(() => started.run && workers().length === 1, 'the worker to be made');

        const runId = (started.run as any).value.runId as string;

        expect(runOf(workers()[0].id).status).toBe('queued');
        expect(stateOf(runId)).toBe('running');

        // What a crash leaves: the database as it is now, with the worker's run waiting and the call running. The first daemon is left alone.
        const crashed = join(tempDir(), 'crashed');

        mkdirSync(crashed, { recursive: true });
        h.store.db.exec(`VACUUM INTO '${join(crashed, 'clowdy.db')}'`);

        const next = makeEngine();
        const again = await restartHarness(
            h,
            { engines: scriptEngines(next.engine), workflowDelay: async () => undefined },
            { dataDir: crashed }
        );

        harnesses.push(again);
        next.on('Orphan job', says('started once'));

        const view = bind(again, project.id);

        await waitFor(() => view.stateOf(runId) === 'succeeded', 'the run to continue and succeed', 8000);
        // Let anything else that was going to start do so.
        await Bun.sleep(150);

        expect(await resultOf(view.exec, origin.id, runId)).toBe('"started once"');

        const prompts = next.engine.prompts.filter(prompt => prompt.includes('Orphan job'));

        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain('interrupted by a restart');
        // The first attempt's chat is kept as history, ended; the second is the one that answered.
        expect(view.workers().map(chat => chat.workflowCall)).toEqual([0, 0]);
        expect(
            view
                .workers()
                .map(chat => view.runOf(chat.id).status)
                .sort()
        ).toEqual(['cancelled', 'succeeded']);
        stay.release();
    });
    test('is the shell command clowdy workflow: validate, run from a heredoc, status, history, list and stop, with the exit codes of every clowdy command', async () => {
        const { h, project, startOrigin, on, runOf, chatOf, notices, stateOf } = await setup();
        const stay = latch();
        const GREET = script(
            'greet',
            `const greetings = await pipeline(args.names, name => agent(\`Greet \${name}\`, { label: \`greet \${name}\` }));
return { greetings, count: greetings.length };`
        );

        on('Greet', async function* (turn) {
            const name = /Greet (\w+)/.exec(turn.options.prompt)?.[1];

            yield { type: 'session', sessionId: `s-${turn.number}` };
            yield { type: 'text', delta: `hello ${name}`, done: true };
            yield { type: 'done', result: `hello ${name}` };
        });

        // The origin's turn is going on, with its real tools on a real bridge, and the shim the daemon wrote first on the shell's PATH.
        const origin = await startOrigin(
            async function* (turn) {
                yield { type: 'session', sessionId: 's' };
                await stay.wait(turn.signal);
                yield { type: 'done', result: 'Waited' };
            },
            { rests: false }
        );
        const { runs } = h.daemon.services;
        const run = runOf(origin.id);
        const bridge = new ToolBridge();

        bridges.push(bridge);

        const access = bridge.register(
            toolsFor(toolDeps(h.daemon.services), run, runs.modeOf(run)),
            new AbortController().signal
        );
        const env: Record<string, string> = {
            PATH: `${join(h.config.dataDir, 'bin')}${delimiter}${process.env.PATH}`,
            HOME: process.env.HOME as string,
            CLOWDY_CLI_URL: access.cli?.url as string,
            CLOWDY_CLI_AUTH: access.cli?.auth as string,
        };
        const shell = async (command: string) => {
            const child = Bun.spawn(['sh', '-c', command], {
                cwd: project.path,
                env,
                stdin: 'ignore',
                stdout: 'pipe',
                stderr: 'pipe',
            });
            const [stdout, stderr, code] = await Promise.all([
                new Response(child.stdout).text(),
                new Response(child.stderr).text(),
                child.exited,
            ]);

            return { stdout, stderr, code };
        };
        const json = async (command: string) => {
            const ran = await shell(command);

            expect({ command, code: ran.code, stderr: ran.stderr }).toEqual({ command, code: 0, stderr: '' });

            return JSON.parse(ran.stdout);
        };

        // The overview and the help teach the commands.
        const overview = await shell('clowdy');

        expect(overview.code).toBe(0);
        for (const command of ['validate', 'run', 'status', 'history', 'list', 'stop']) {
            expect(overview.stdout).toContain(`workflow ${command}`);
        }

        expect(overview.stdout).toContain('clowdy workflow run --script-file -');

        const help = await shell('clowdy workflow run --help');

        expect(help.code).toBe(0);
        expect(help.stdout).toContain('--script-path <text>');
        expect(help.stdout).toContain('--script-file - with a heredoc');
        expect(help.stdout).toContain('--args <text>');
        expect(help.stdout).toContain('never poll clowdy workflow status in a loop');
        expect(help.stdout).toContain('clowdy:workflows');

        // Validate: a good script, and one whose body does not parse, whose line is named.
        expect(await json(`clowdy workflow validate --script-file - <<'EOF'\n${GREET}EOF`)).toMatchObject({
            ok: true,
            name: 'greet',
            errors: [],
        });

        const bad = await json(
            `clowdy workflow validate --script-file - <<'EOF'\n${script('broken', 'const x = ;')}EOF`
        );

        expect(bad).toMatchObject({ ok: false, errors: [{ line: 3 }] });

        // Run from a heredoc, with args as JSON text.
        const started = await json(
            `clowdy workflow run --script-file - --args '{"names":["Ada","Linus"]}' <<'EOF'\n${GREET}EOF`
        );
        const runId = started.runId as string;

        expect(runId).toMatch(/^wfr_/);
        expect(started).toEqual({ runId, state: expect.stringMatching(/^(queued|running)$/) });
        await waitFor(() => stateOf(runId) === 'succeeded', 'the run to succeed');

        const status = await json(`clowdy workflow status ${runId}`);

        expect(status).toMatchObject({
            runId,
            state: 'succeeded',
            calls: { total: 2, succeeded: 2 },
            result: { text: '{"greetings":["hello Ada","hello Linus"],"count":2}' },
        });

        const page = await json(`clowdy workflow history ${runId} --limit 1`);

        expect(page).toMatchObject({
            total: 2,
            nextCursor: '0',
            calls: [{ index: 0, label: 'greet Ada', preview: 'hello Ada' }],
        });
        expect(await json(`clowdy workflow history ${runId} --cursor ${page.nextCursor}`)).toMatchObject({
            calls: [{ index: 1, label: 'greet Linus' }],
        });
        expect(await json(`clowdy workflow history ${runId} --call 1`)).toMatchObject({
            index: 1,
            prompt: { text: 'Greet Linus' },
            result: { text: 'hello Linus' },
        });
        expect(await json('clowdy workflow list')).toMatchObject({
            total: 1,
            runs: [{ runId, name: 'greet', state: 'succeeded' }],
        });
        expect(await json('clowdy workflow list --all --limit 5')).toMatchObject({ total: 1 });
        expect(await json(`clowdy workflow stop ${runId}`)).toMatchObject({ state: 'succeeded', changed: false });
        expect(await json(`clowdy workflow status ${runId} --json`)).toMatchObject({
            ok: true,
            result: { state: 'succeeded' },
        });

        // The same script kept in the project runs by name.
        mkdirSync(join(project.path, '.clowdy', 'workflows'), { recursive: true });
        writeFileSync(join(project.path, '.clowdy', 'workflows', 'greet.js'), GREET);

        const byName = await json(`clowdy workflow run --name greet --args '{"names":["Grace"]}'`);

        await waitFor(() => stateOf(byName.runId) === 'succeeded', 'the named run to succeed');
        expect(await json(`clowdy workflow status ${byName.runId}`)).toMatchObject({
            result: { text: '{"greetings":["hello Grace"],"count":1}' },
        });

        // A refusal exits 1 with the daemon's message, a command line it cannot understand 2.
        const noJson = await shell(`clowdy workflow run --name greet --args '{"names":'`);

        expect(noJson.code).toBe(1);
        expect(noJson.stderr).toContain('args is not valid JSON');

        const neither = await shell('clowdy workflow run');

        expect(neither.code).toBe(1);
        expect(neither.stderr).toContain('exactly one of script, scriptPath and name');

        const missing = await shell('clowdy workflow status wfr_NOTTHERE');

        expect(missing.code).toBe(1);
        expect(missing.stderr).toContain('does not exist');
        expect((await shell('clowdy workflow status')).code).toBe(2);
        expect((await shell('clowdy workflow history wfr_X --limit many')).code).toBe(2);

        // The two runs ended while the origin was busy: each message waited, and each starts a turn once the turn that held them is over.
        expect(chatOf(origin.id).queue).toHaveLength(2);
        stay.release();
        await waitFor(
            () =>
                notices(origin.id).length === 2 &&
                (chatOf(origin.id).queue ?? []).length === 0 &&
                runOf(origin.id).status === 'succeeded',
            'the origin to hear that both runs ended'
        );
    });
    test("lets a chat of the origin's thread tree read and stop a run, and no other chat", async () => {
        const { startOrigin, on, exec, runOf, chatOf, stateOf, workers, h } = await setup();
        const hold = latch();
        const stay = latch();
        const seen: Record<string, Answer> = {};
        const ONE = script('guarded', "return await agent('Guarded job');");

        on('Guarded job', held(hold));
        on('Look at the run', says('Looked'));

        // The origin starts a run and a thread of its own, and goes on.
        const origin = await startOrigin(
            async function* (turn) {
                yield { type: 'session', sessionId: 's' };
                seen.run = yield* use(turn, 'workflow_run', { script: ONE });
                seen.thread = yield* use(turn, 'thread_spawn', { prompt: 'Look at the run', title: 'Reader' });
                await stay.wait(turn.signal);
                yield { type: 'done', result: 'Waited' };
            },
            { rests: false }
        );

        await waitFor(() => seen.thread, 'the thread to be started');

        const runId = (seen.run as any).value.runId as string;
        const reader = (seen.thread as any).value.threadId as string;

        await waitFor(() => workers().length === 1 && runOf(workers()[0].id).status === 'running', 'the worker to run');

        // A stranger: a chat of the same project that started nothing here.
        const { chat: stranger } = h.ok('chat.create', { projectId: chatOf(origin.id).projectId }) as { chat: Chat };

        h.ok('chat.send', { chatId: stranger.id, text: 'Hello there' });
        await waitFor(
            () => chatOf(stranger.id).orchestratorRunId && runOf(stranger.id).status === 'succeeded',
            'the stranger to rest'
        );

        for (const [name, input] of [
            ['workflow_status', { run: runId }],
            ['workflow_history', { run: runId }],
            ['workflow_stop', { run: runId }],
        ] as const) {
            const refusal = await exec(stranger.id, name, input).catch((error: Error) => error.message);

            expect({ name, refusal }).toEqual({
                name,
                refusal: `Workflow run ${runId} was not started by a chat of your thread tree. workflow_list shows your runs.`,
            });
        }

        expect(stateOf(runId)).toBe('running');
        // The stranger's own list is empty; with `all` it sees the project's runs, as compact rows.
        expect(await exec(stranger.id, 'workflow_list', {})).toMatchObject({ total: 0, runs: [] });
        expect(await exec(stranger.id, 'workflow_list', { all: true })).toMatchObject({
            total: 1,
            runs: [{ runId, state: 'running' }],
        });

        // The origin's thread is in its tree: it reads the run and stops it.
        await waitFor(() => runOf(reader).status === 'succeeded', 'the thread to rest');
        expect(await exec(reader, 'workflow_status', { run: runId })).toMatchObject({ runId, state: 'running' });
        expect(await exec(reader, 'workflow_stop', { run: runId })).toMatchObject({
            state: 'cancelled',
            changed: true,
        });
        expect(stateOf(runId)).toBe('cancelled');
        stay.release();
        hold.release();
        await waitFor(() => runOf(origin.id).status === 'succeeded', 'the origin to rest');
    });

    test('refuses to start a run in a chat that cannot start threads, with a script that is wrong, or from a turn that is over, and says so', async () => {
        const deep = await setup({ maxThreadDepth: 1 });
        const seen: Record<string, Answer> = {};

        await deep.startOrigin(async function* (turn) {
            yield { type: 'session', sessionId: 's' };
            seen.deep = yield* use(turn, 'workflow_run', { script: script('too-deep', 'return 1;') });
            yield { type: 'done', result: 'Tried' };
        });

        expect(seen.deep).toMatchObject({ ok: false });
        expect((seen.deep as any).error).toContain('this chat is level 1: it cannot start the workers of a workflow');

        const { startOrigin, exec } = await setup();
        const wrong: Record<string, Answer> = {};

        const origin = await startOrigin(async function* (turn) {
            yield { type: 'session', sessionId: 's' };
            wrong.syntax = yield* use(turn, 'workflow_run', { script: script('wrong', 'const a = 1;\nconst b = ;') });
            wrong.noMeta = yield* use(turn, 'workflow_run', { script: 'return 1;' });
            wrong.args = yield* use(turn, 'workflow_run', { script: TWO_STAGES, args: '[1,' });
            wrong.none = yield* use(turn, 'workflow_run', {});
            wrong.resume = yield* use(turn, 'workflow_run', { resume: 'wfr_NOTTHERE' });
            yield { type: 'done', result: 'Tried' };
        });

        expect((wrong.syntax as any).error).toMatch(/\(line 4\)/);
        expect((wrong.noMeta as any).error).toContain('export const meta');
        expect((wrong.args as any).error).toContain('args is not valid JSON');
        expect((wrong.none as any).error).toContain('exactly one of script, scriptPath and name');
        expect((wrong.resume as any).error).toContain('does not exist');

        // A turn that is over cannot start work: the tool is there, and refuses.
        const late = await exec(origin.id, 'workflow_run', { script: script('late', 'return 1;') }).catch(
            (error: Error) => error.message
        );

        expect(late).toContain('cannot start a workflow');
        expect(await exec(origin.id, 'workflow_list', {})).toMatchObject({ total: 0 });
    });

    test('resumes a failed run: the calls that finished are replayed, the one that failed runs live, and the new run says where it came from', async () => {
        const { h, startOrigin, on, exec, workers, stateOf, notices, runOf, engine } = await setup();
        const BUILD = script(
            'build',
            "const ground = await agent('Prepare the ground', { label: 'ground' });\nconst house = await agent(`Build the house on ${ground}`, { label: 'house' });\nreturn { ground, house };"
        );
        const started: Record<string, Answer> = {};
        let builds = 0;

        on('Prepare the ground', says('level ground'));
        on('Build the house', async function* (turn) {
            if (++builds === 1) {
                yield { type: 'session', sessionId: 's' };
                yield { type: 'error', message: 'The roof fell in' };

                return;
            }

            yield* says('a house')(turn);
        });

        const origin = await startOrigin(async function* (turn) {
            yield { type: 'session', sessionId: 's' };
            started.first = yield* use(turn, 'workflow_run', { script: BUILD });
            yield { type: 'done', result: 'Started' };
        });
        const firstId = (started.first as any).value.runId as string;

        await waitFor(() => stateOf(firstId) === 'failed', 'the first run to fail');
        await waitFor(
            () => notices(origin.id).length === 1 && runOf(origin.id).status === 'succeeded',
            'the origin to be told'
        );
        expect((notices(origin.id)[0] as any).text).toContain('failed');
        expect((notices(origin.id)[0] as any).text).toContain('The roof fell in');
        expect(await exec(origin.id, 'workflow_status', { run: firstId })).toMatchObject({
            state: 'failed',
            error: expect.stringContaining('The roof fell in'),
            calls: { succeeded: 1, failed: 1 },
        });

        // Resume it from a new turn of the origin: the call that finished is not run again.
        const again: Record<string, Answer> = {};

        on('Resume the build', async function* (turn) {
            yield { type: 'session', sessionId: 's2' };
            again.run = yield* use(turn, 'workflow_run', { resume: firstId });
            yield { type: 'done', result: 'Resumed' };
        });
        h.ok('chat.send', { chatId: origin.id, text: 'Resume the build' });
        await waitFor(() => again.run, 'the origin to resume the run');

        const secondId = (again.run as any).value.runId as string;

        expect(again.run.ok).toBe(true);
        expect(secondId).not.toBe(firstId);
        await waitFor(() => stateOf(secondId) === 'succeeded', 'the resumed run to succeed');

        expect(await resultOf(exec, origin.id, secondId)).toBe('{"ground":"level ground","house":"a house"}');
        expect(await exec(origin.id, 'workflow_status', { run: secondId })).toMatchObject({
            state: 'succeeded',
            resumedFrom: firstId,
            calls: { total: 2, succeeded: 2, replayed: 1, live: 1 },
        });
        expect(await exec(origin.id, 'workflow_history', { run: secondId })).toMatchObject({
            calls: [
                { index: 0, replayed: true, state: 'succeeded' },
                { index: 1, replayed: false, state: 'succeeded' },
            ],
        });
        // The ground was prepared once for both runs, and the house was built twice: a failure and then a success.
        expect(engine.prompts.filter(prompt => prompt.includes('Prepare the ground'))).toHaveLength(1);
        expect(engine.prompts.filter(prompt => prompt.includes('Build the house'))).toHaveLength(2);
        expect(workers().map(chat => chat.workflowCall)).toEqual([0, 1, 1]);
        // A run that is not over is not resumed.
        const stayed = await exec(origin.id, 'workflow_list', {});

        expect(stayed.runs.map((run: any) => run.state)).toEqual(['succeeded', 'failed']);
    });

    test('teaches a script the tools accept: the example of the workflows skill validates and runs', async () => {
        const text = readFileSync(join(defaultSystemSkillsSource(), 'skills', 'workflows', 'SKILL.md'), 'utf8');
        const blocks = [...text.matchAll(/```js\n([\s\S]*?)```/g)].map(match => match[1]);
        const example = blocks.filter(block => block.includes('await')).sort((a, b) => b.length - a.length)[0];

        expect(example).toBeDefined();

        const { startOrigin, on, exec, stateOf } = await setup();
        const seen: Record<string, Answer> = {};
        const args = '{"areas":["api","ui"]}';

        // The reviewer submits a schema-shaped value, and the checker answers in words.
        on('Review api', submits([{ bugs: [] }]));
        on('Review ui', submits([{ bugs: ['The button does nothing'] }]));
        on('Check these claims about ui', says('Confirmed: it does nothing'));

        const origin = await startOrigin(async function* (turn) {
            yield { type: 'session', sessionId: 's' };
            seen.valid = yield* use(turn, 'workflow_validate', { script: example, args });
            seen.run = yield* use(turn, 'workflow_run', { script: example, args });
            yield { type: 'done', result: 'Started' };
        });

        expect(seen.valid).toMatchObject({ ok: true, value: { ok: true, name: 'review-areas', errors: [] } });

        const runId = (seen.run as any).value.runId as string;

        await waitFor(() => stateOf(runId) === 'succeeded', 'the example to succeed');
        expect(await resultOf(exec, origin.id, runId)).toBe(
            '[{"area":"api","verdict":"no bugs"},{"area":"ui","verdict":"Confirmed: it does nothing"}]'
        );
    });
});
