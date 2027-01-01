import { Database } from 'bun:sqlite';
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import { listItems } from '../src/db/items';
import { getRun } from '../src/db/runs';
import { lastTurnText } from '../src/runs/threads';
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

import type { StreamItemBody } from '@clowdy/protocol';
import type { EngineEvent } from '../src/engine/types';
import type { Harness, Script } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

async function setup(script: Script) {
    const engine = new ScriptEngine(script);
    const h = await startHarness({}, { engines: scriptEngines(engine) });

    harnesses.push(h);

    const project = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId: project.id });
    const runId = h.ok('chat.send', { chatId: chat.id, text: 'Look into it' }).runId as string;
    const tools = (id: string) =>
        listItems(h.store.db, id, 0).flatMap(item => (item.body.kind === 'tool' ? [item.body] : []));

    return { h, engine, chat, runId, tools };
}

const call = (toolCallId: string, state: 'running' | 'done', agentId?: string): EngineEvent => ({
    type: 'tool',
    toolCallId,
    name: 'Bash',
    input: { command: 'bun test' },
    state,
    ...(state === 'done' && { output: 'ok' }),
    ...(agentId !== undefined && { agentId }),
});

const states = (bodies: Extract<StreamItemBody, { kind: 'tool' }>[]) =>
    bodies.map(body => [body.toolCallId, body.state, body.error]);

test('persists ordinary replies and folds only standalone progress updates', async () => {
    const { h, runId } = await setup(async function* () {
        yield { type: 'text', delta: 'Merging the release PR publishes Stable.', done: true };
        yield call('tests', 'running');
        yield { type: 'background', items: [{ id: 'bg-tests', kind: 'command', title: 'Check releases' }] };
        yield { type: 'text', delta: ':::pro', done: false };
        yield { type: 'text', delta: 'gress\nTests are', done: false };
        yield call('tests', 'done');
        yield { type: 'background', items: [] };
        yield { type: 'text', delta: ' running\n:::', done: true };
        yield { type: 'text', delta: ':::progress\nThe rename is underway.', done: true };
        yield { type: 'text', delta: ':::progress\nStill checking\n:::\nYou need to install the new APK.', done: true };
        yield { type: 'done' };
    });

    await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to finish');
    const messages = listItems(h.store.db, runId, 0)
        .map(item => item.body)
        .filter(body => body.kind === 'assistant');
    expect(messages).toEqual([
        { kind: 'assistant', text: 'Merging the release PR publishes Stable.', presentation: 'reply', done: true },
        { kind: 'assistant', text: 'Tests are running', presentation: 'progress', done: true },
        { kind: 'assistant', text: ':::progress\nThe rename is underway.', presentation: 'reply', done: true },
        {
            kind: 'assistant',
            text: ':::progress\nStill checking\n:::\nYou need to install the new APK.',
            presentation: 'reply',
            done: true,
        },
    ]);
});

test('a progress-only ending does not replace the reply in the turn report', async () => {
    const reply = 'Merging the release PR publishes Stable.';
    const progress = ':::progress\nWaiting for the build\n:::';
    const { h, runId } = await setup(async function* () {
        yield { type: 'text', delta: reply, done: true };
        yield { type: 'text', delta: progress, done: true, messageId: 'progress-point' };
        yield { type: 'done', result: progress };
    });

    await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to finish');
    expect(lastTurnText(h.store.db, runId)).toBe(reply);
    expect(getRun(h.store.db, runId)?.result).toBeUndefined();
    expect(listItems(h.store.db, runId, 0).at(-1)?.canFork).toBeUndefined();
});

describe('a turn that ends with calls still running', () => {
    test('Stop fails the calls the agent never finished, so none is shown running afterwards', async () => {
        const started = latch();
        const { h, runId, tools } = await setup(async function* ({ signal }) {
            yield { type: 'session', sessionId: 's1' };
            yield call('c1', 'running');
            yield call('c1', 'done');
            yield call('c2', 'running');
            started.release();
            await untilAborted(signal);
        });

        await started.wait();
        await waitFor(() => tools(runId).length === 2, 'both calls in the stream');
        h.ok('run.cancel', { runId });
        await waitFor(() => tools(runId).every(body => body.state !== 'running'), 'the running call to be closed');

        expect(h.run(runId).status).toBe('cancelled');
        expect(states(tools(runId))).toEqual([
            ['c1', 'done', undefined],
            ['c2', 'error', 'Stopped before it finished'],
        ]);
    });

    test('Stop also fails the calls of a sub-agent, which the Stop ended before the turn did', async () => {
        const started = latch();
        const { h, runId, tools } = await setup(async function* ({ signal }) {
            yield { type: 'session', sessionId: 's1' };
            yield { type: 'subagent', agentId: 'a1', name: 'Explore', state: 'running' };
            yield call('c1', 'running', 'a1');
            started.release();
            await untilAborted(signal);
        });
        const childOf = () =>
            h.store.db.query('SELECT id FROM runs WHERE parent_run_id = ?').get(runId) as { id: string } | null;

        await started.wait();
        await waitFor(() => childOf() && tools(childOf()!.id).length === 1, "the sub-agent's call in its stream");
        h.ok('run.cancel', { runId });
        await waitFor(
            () => tools(childOf()!.id).every(body => body.state !== 'running'),
            "the sub-agent's call to be closed"
        );

        expect(h.run(childOf()!.id).status).toBe('cancelled');
        expect(states(tools(childOf()!.id))).toEqual([['c1', 'error', 'Stopped before it finished']]);
    });

    test('a failure does the same, and the run keeps the class of the failure until it works again', async () => {
        const { h, chat, runId, tools } = await setup(async function* ({ number }) {
            yield { type: 'session', sessionId: 's1' };

            if (number === 1) {
                yield call('c1', 'running');
                yield {
                    type: 'error',
                    message:
                        "The conversation no longer fits the model's context window. Compact it or start a new chat.",
                    code: 'context_too_long',
                };

                return;
            }

            yield { type: 'done', result: 'ok' };
        });

        await waitFor(() => h.run(runId).status === 'failed', 'the turn to fail');
        expect(states(tools(runId))).toEqual([['c1', 'error', 'The turn ended before this finished']]);
        expect(h.run(runId)).toMatchObject({
            status: 'failed',
            failureCode: 'context_too_long',
            error: expect.stringContaining('context window'),
        });
        // It is stored with the run, not only published.
        expect(getRun(h.store.db, runId)?.failureCode).toBe('context_too_long');

        h.ok('chat.send', { chatId: chat.id, text: 'Try again' });
        expect(h.run(runId).failureCode).toBeUndefined();
        await waitFor(() => h.run(runId).status === 'succeeded', 'the next turn');
        expect(getRun(h.store.db, runId)?.failureCode).toBeUndefined();
    });

    test('a failure the engine does not class leaves no code', async () => {
        const { h, runId } = await setup(async function* () {
            yield { type: 'session', sessionId: 's1' };
            yield { type: 'error', message: 'Something odd' };
        });

        await waitFor(() => h.run(runId).status === 'failed', 'the turn to fail');
        expect(h.run(runId).failureCode).toBeUndefined();
    });

    test('a sub-agent that ends leaves none of its calls running in its own stream', async () => {
        const { h, runId, tools } = await setup(async function* () {
            yield { type: 'session', sessionId: 's1' };
            yield { type: 'subagent', agentId: 'a1', name: 'Explore', state: 'running' };
            yield call('c1', 'running', 'a1');
            yield { type: 'subagent', agentId: 'a1', name: 'Explore', state: 'done', summary: 'Found it' };
            yield { type: 'subagent', agentId: 'a2', name: 'Review', state: 'running' };
            yield call('c2', 'running', 'a2');
            // a2 is still running when the turn ends, and ends with it.
            yield { type: 'done', result: 'ok' };
        });

        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');

        const children = h.store.db
            .query('SELECT id FROM runs WHERE parent_run_id = ? ORDER BY created_at, id')
            .all(runId) as { id: string }[];

        expect(children.map(child => states(tools(child.id)))).toEqual([
            [['c1', 'error', 'The turn ended before this finished']],
            [['c2', 'error', 'The turn ended before this finished']],
        ]);
    });

    test('a daemon that went down mid-turn leaves none running either: the next start fails them with the run', async () => {
        const started = latch();
        const { h, runId, tools } = await setup(async function* ({ signal }) {
            yield { type: 'session', sessionId: 's1' };
            yield call('c1', 'running');
            started.release();
            await untilAborted(signal);
        });

        await started.wait();
        await waitFor(() => tools(runId).length === 1, 'the call in the stream');
        await h.stop();

        // What a crash leaves behind: the run still `running`, and its call too, since the turn never got to close it.
        const db = new Database(join(h.config.dataDir, 'clowdy.db'));

        db.query(
            "UPDATE stream_items SET body = json_remove(json_set(body, '$.state', 'running'), '$.error') WHERE run_id = ? AND json_extract(body, '$.kind') = 'tool'"
        ).run(runId);
        db.query("UPDATE runs SET status = 'running' WHERE id = ?").run(runId);
        db.close();

        const next = await restartHarness(h, {
            engines: scriptEngines(
                new ScriptEngine(async function* () {
                    yield { type: 'done' };
                })
            ),
        });

        harnesses.push(next);
        expect(next.run(runId).status).toBe('interrupted');
        expect(
            states(listItems(next.store.db, runId, 0).flatMap(item => (item.body.kind === 'tool' ? [item.body] : [])))
        ).toEqual([['c1', 'error', 'Stopped before it finished']]);
    });
});
