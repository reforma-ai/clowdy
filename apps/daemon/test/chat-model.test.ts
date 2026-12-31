import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { commandSchema } from '@clowdy/protocol';

import { cleanTempDirs, latch, restartHarness, ScriptEngine, scriptEngines, startHarness, waitFor } from './helpers';

import type { StreamItem } from '@clowdy/protocol';
import type { Harness, Script } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

/** A turn that ends at once, so the chat is finished and its next message starts a new turn. */
const finishing: Script = async function* ({ number }) {
    yield { type: 'session', sessionId: `s${number}` };
    yield { type: 'done', result: 'ok' };
};

async function setup(script: Script = finishing, otherScript: Script = script) {
    const engine = new ScriptEngine(script);
    // A second agent, for the tests that change a chat's provider.
    const other = new ScriptEngine(otherScript);
    const engines = new Map([...scriptEngines(engine), ['other', other]]);
    const h = await startHarness({}, { engines });

    harnesses.push(h);

    const project = h.openRepo();

    return { h, engine, other, project };
}

const failure = (result: ReturnType<Harness['send']>) => {
    if (result.ok) {
        throw new Error('expected a failure');
    }

    return result.error;
};

describe('the provider, model and reasoning level of a chat', () => {
    test('a chat is made with them, and the first message starts its orchestrator on them', async () => {
        const { h, engine, project } = await setup();
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'fake', model: 'smart', effort: 'max' });

        expect(chat).toMatchObject({ engine: 'fake', model: 'smart', effort: 'max' });

        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'hello' });

        await waitFor(() => engine.turns.length === 1, 'the orchestrator to start');
        expect(engine.turns[0]).toMatchObject({ model: 'smart', effort: 'max' });
        expect(h.run(runId)).toMatchObject({ engine: 'fake', model: 'smart', effort: 'max' });
    });

    test('the chat records the daemon choice when it names nothing, ignoring legacy space defaults', async () => {
        const { h, engine, project } = await setup();

        h.ok('project.update', { projectId: project.id, settings: { engine: 'other', model: 'smart' } });

        const { chat } = h.ok('chat.create', { projectId: project.id });

        expect(chat.engine).toBeUndefined();
        h.ok('chat.send', { chatId: chat.id, text: 'hello' });
        await waitFor(() => engine.turns.length === 1, 'the orchestrator to start');

        const saved = h.store.db.query('SELECT engine, model, effort FROM chats WHERE id = ?').get(chat.id);

        expect(saved).toEqual({ engine: 'fake', model: null, effort: null });
    });

    test("a task's chat takes the choice of its orchestrator", async () => {
        const { h, project } = await setup();

        h.ok('project.update', { projectId: project.id, settings: { model: 'fast' } });

        const { id: taskId } = h.fixtureTask({ projectId: project.id, title: 'Fix it' }).task;
        const { chatId } = h.startFixture({ taskId });

        expect(h.store.db.query('SELECT engine, model FROM chats WHERE id = ?').get(chatId)).toEqual({
            engine: 'fake',
            model: null,
        });
    });

    test('a task started on an agent opens its chat on that agent', async () => {
        const { h, other, project } = await setup();
        const { id: taskId } = h.fixtureTask({ projectId: project.id, title: 'Fix it' }).task;
        const { chatId, runId } = h.startFixture({ taskId, engine: 'other' });

        await waitFor(() => other.turns.length === 1, 'the orchestrator to start on the other agent');
        expect(h.run(runId).engine).toBe('other');
        expect(h.store.db.query('SELECT engine, model, effort FROM chats WHERE id = ?').get(chatId)).toEqual({
            engine: 'other',
            model: null,
            effort: null,
        });
    });

    test("the project's model is for the project's agent, not for another one a chat names", async () => {
        const { h, project } = await setup();

        h.ok('project.update', { projectId: project.id, settings: { model: 'smart', effort: 'high' } });

        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'other' });

        h.ok('chat.send', { chatId: chat.id, text: 'hello' });

        expect(h.store.db.query('SELECT engine, model, effort FROM chats WHERE id = ?').get(chat.id)).toEqual({
            engine: 'other',
            model: null,
            effort: null,
        });
    });

    test('a chat that names nothing ignores the legacy project model and level', async () => {
        const { h, engine, project } = await setup();

        h.ok('project.update', { projectId: project.id, settings: { model: 'smart', effort: 'high' } });

        const { chat } = h.ok('chat.create', { projectId: project.id });

        h.ok('chat.send', { chatId: chat.id, text: 'hello' });
        await waitFor(() => engine.turns.length === 1, 'the orchestrator to start');
        expect(engine.turns[0].model).toBeUndefined();
        expect(engine.turns[0].effort).toBeUndefined();
        expect(h.store.db.query('SELECT engine, model, effort FROM chats WHERE id = ?').get(chat.id)).toEqual({
            engine: 'fake',
            model: null,
            effort: null,
        });
    });

    test("a chat that names its own model does not take the project's level", async () => {
        const { h, engine, project } = await setup();

        h.ok('project.update', { projectId: project.id, settings: { model: 'smart', effort: 'high' } });

        const { chat } = h.ok('chat.create', { projectId: project.id, model: 'fast' });

        h.ok('chat.send', { chatId: chat.id, text: 'hello' });
        await waitFor(() => engine.turns.length === 1, 'the orchestrator to start');
        expect(engine.turns[0]).toMatchObject({ model: 'fast' });
        expect(engine.turns[0].effort).toBeUndefined();
    });

    test("naming the project's model does not take its level", async () => {
        const { h, engine, project } = await setup();

        h.ok('project.update', { projectId: project.id, settings: { model: 'smart', effort: 'high' } });

        const { chat } = h.ok('chat.create', { projectId: project.id, model: 'smart' });

        h.ok('chat.send', { chatId: chat.id, text: 'hello' });
        await waitFor(() => engine.turns.length === 1, 'the orchestrator to start');
        expect(engine.turns[0]).toMatchObject({ model: 'smart' });
        expect(engine.turns[0].effort).toBeUndefined();
        expect(h.store.db.query('SELECT engine, model, effort FROM chats WHERE id = ?').get(chat.id)).toEqual({
            engine: 'fake',
            model: 'smart',
            effort: null,
        });
    });

    test('changing a legacy project agent leaves existing chats and new daemon defaults alone', async () => {
        const { h, engine, project } = await setup();

        h.ok('project.update', {
            projectId: project.id,
            settings: { engine: 'fake', model: 'old-model', effort: 'high' },
        });

        const { chat } = h.ok('chat.create', {
            projectId: project.id,
            engine: 'fake',
            model: 'old-model',
            effort: 'high',
        });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'hello' });

        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');
        h.ok('project.update', { projectId: project.id, settings: { engine: 'other' } });

        expect(h.store.db.query('SELECT engine, model, effort FROM chats WHERE id = ?').get(chat.id)).toEqual({
            engine: 'fake',
            model: 'old-model',
            effort: 'high',
        });
        expect(h.run(runId)).toMatchObject({ engine: 'fake', model: 'old-model', effort: 'high' });

        const next = h.ok('chat.create', { projectId: project.id }).chat;

        h.ok('chat.send', { chatId: next.id, text: 'next' });
        await waitFor(() => engine.turns.length === 2, 'the next chat to start on the daemon agent');
        expect(engine.turns[1].model).toBeUndefined();
        expect(engine.turns[1].effort).toBeUndefined();
        expect(h.store.db.query('SELECT engine, model, effort FROM chats WHERE id = ?').get(next.id)).toEqual({
            engine: 'fake',
            model: null,
            effort: null,
        });
    });

    test('a new chat can use a selected agent when the project default was removed', async () => {
        const { h, project } = await setup();
        h.ok('project.update', { projectId: project.id, settings: { engine: 'gemini', model: 'old-model' } });

        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'fake' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'hello' });

        expect(h.run(runId)).toMatchObject({ engine: 'fake' });
        expect(h.run(runId).model).toBeUndefined();
    });

    test('a started chat on a removed agent refuses another message without changing its session', async () => {
        const retired = new ScriptEngine(finishing);
        const engines = new Map([...scriptEngines(new ScriptEngine(finishing)), ['gemini', retired]]);
        const h = await startHarness({}, { engines });
        harnesses.push(h);
        const project = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'gemini' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'first' });
        await waitFor(() => h.run(runId).status === 'succeeded', 'the first turn to end');
        engines.delete('gemini');

        const cursor = h.store.headCursor();
        expect(failure(h.send('chat.send', { chatId: chat.id, text: 'second' })).code).toBe('unavailable');
        expect(h.store.headCursor()).toBe(cursor);
        expect(h.run(runId).engine).toBe('gemini');
        expect(retired.turns).toHaveLength(1);
    });

    test('a stored chat of the removed Cursor agent opens after a restart and refuses another message', async () => {
        const engines = new Map([
            ...scriptEngines(new ScriptEngine(finishing)),
            ['cursor', new ScriptEngine(finishing)],
        ]);
        const before = await startHarness({}, { engines });
        harnesses.push(before);
        const project = before.openRepo();
        const { chat } = before.ok('chat.create', { projectId: project.id, engine: 'cursor' });
        const { runId } = before.ok('chat.send', { chatId: chat.id, text: 'first' });
        await waitFor(() => before.run(runId).status === 'succeeded', 'the first turn to end');
        await before.stop();

        const h = await restartHarness(before);
        harnesses.push(h);

        const agents = (await (await h.fetch('/v1/agents')).json()) as { id: string }[];
        expect(agents.some(agent => agent.id === 'cursor')).toBe(false);
        const items = (await (await h.fetch(`/v1/chats/${chat.id}/items`)).json()) as StreamItem[];
        expect(JSON.stringify(items)).toContain('first');
        expect(failure(h.send('chat.send', { chatId: chat.id, text: 'second' })).code).toBe('unavailable');
        expect(h.run(runId).engine).toBe('cursor');
    });

    test('changing the model is not activity: the chat keeps its place in the order', async () => {
        const { h, project } = await setup();
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'fake', model: 'fast' });

        await Bun.sleep(5);

        const changed = h.ok('chat.setModel', { chatId: chat.id, model: 'smart' }).chat;

        expect(changed.model).toBe('smart');
        expect(changed.updatedAt).toBe(chat.updatedAt);
    });

    test('an agent the daemon does not know is refused when the chat is made', async () => {
        const { h, project } = await setup();

        expect(failure(h.send('chat.create', { projectId: project.id, engine: 'nobody' })).code).toBe('unavailable');
    });

    test('the model and level can change between turns, and the next turn runs on them', async () => {
        const { h, engine, project } = await setup();
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'fake', model: 'fast', effort: 'low' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'first' });

        await waitFor(() => h.run(runId).status === 'succeeded', 'the first turn to end');

        const changed = h.ok('chat.setModel', { chatId: chat.id, model: 'smart', effort: 'high' }).chat;

        expect(changed).toMatchObject({ model: 'smart', effort: 'high' });
        expect(h.run(runId)).toMatchObject({ model: 'smart', effort: 'high' });

        h.ok('chat.send', { chatId: chat.id, text: 'second' });
        await waitFor(() => engine.turns.length === 2, 'the second turn to start');
        expect(engine.turns[1]).toMatchObject({ model: 'smart', effort: 'high', resumeSessionId: 's1' });
    });

    test('fast mode persists to the run, applies on the next turn, and can be turned off', async () => {
        const { h, engine, project } = await setup();
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'fake', model: 'smart', fast: true });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'first' });
        await waitFor(() => h.run(runId).status === 'succeeded', 'the first turn to end');
        expect(engine.turns[0].fast).toBe(true);
        expect(h.run(runId).fast).toBe(true);

        expect(h.ok('chat.setModel', { chatId: chat.id, fast: false }).chat.fast).toBeUndefined();
        expect(h.run(runId).fast).toBeUndefined();
        h.ok('chat.send', { chatId: chat.id, text: 'second' });
        await waitFor(() => engine.turns.length === 2, 'the next turn to start');
        expect(engine.turns[1].fast).toBeUndefined();
    });

    test('changing the model clears its fast mode opt-in', async () => {
        const { h, project } = await setup();
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'fake', model: 'smart', fast: true });
        expect(h.ok('chat.setModel', { chatId: chat.id, model: 'other' }).chat.fast).toBeUndefined();
    });

    test('a change made while the orchestrator works waits for its next turn', async () => {
        const hold = latch();
        const { h, engine, project } = await setup(async function* ({ number, options }) {
            yield { type: 'session', sessionId: `s${number}` };

            if (number === 1) {
                await hold.wait(options.signal);
            }

            yield { type: 'done', result: 'ok' };
        });
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'fake', model: 'fast', effort: 'low' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'first' });

        await waitFor(
            () => engine.turns.length === 1 && h.run(runId).status === 'running',
            'the first turn to be under way'
        );
        expect(h.ok('chat.setModel', { chatId: chat.id, model: 'smart', effort: 'high' }).chat).toMatchObject({
            model: 'smart',
            effort: 'high',
        });

        // The row the next turn reads has the new choice; the session that is running keeps what it started with.
        expect(h.run(runId)).toMatchObject({ status: 'running', model: 'smart', effort: 'high' });
        expect(engine.turns).toHaveLength(1);
        expect(engine.turns[0]).toMatchObject({ model: 'fast', effort: 'low' });

        hold.release();
        await waitFor(() => h.run(runId).status === 'succeeded', 'the first turn to end');
        h.ok('chat.send', { chatId: chat.id, text: 'second' });
        await waitFor(() => engine.turns.length === 2, 'the second turn to start');
        expect(engine.turns[1]).toMatchObject({ model: 'smart', effort: 'high', resumeSessionId: 's1' });
    });

    test('null clears one, and a new model clears the level it does not name', async () => {
        const { h, project } = await setup();
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'fake', model: 'fast', effort: 'low' });
        const cleared = h.ok('chat.setModel', { chatId: chat.id, effort: null }).chat;

        expect(cleared.effort).toBeUndefined();
        expect(cleared.model).toBe('fast');

        h.ok('chat.setModel', { chatId: chat.id, effort: 'low' });

        const next = h.ok('chat.setModel', { chatId: chat.id, model: 'smart' }).chat;

        expect(next).toMatchObject({ model: 'smart' });
        expect(next.effort).toBeUndefined();

        // The same model keeps its level; one that names its level along with it gets that one.
        h.ok('chat.setModel', { chatId: chat.id, effort: 'high' });
        expect(h.ok('chat.setModel', { chatId: chat.id, model: 'smart' }).chat.effort).toBe('high');
        expect(h.ok('chat.setModel', { chatId: chat.id, model: 'fast', effort: 'low' }).chat).toMatchObject({
            model: 'fast',
            effort: 'low',
        });

        // No model at all leaves the agent's own: the level stays, as the model did not change.
        h.ok('chat.setModel', { chatId: chat.id, model: null });
        expect(h.ok('chat.setModel', { chatId: chat.id, effort: 'high' }).chat).toMatchObject({ effort: 'high' });
        expect(h.ok('chat.setModel', { chatId: chat.id, model: null }).chat).toMatchObject({ effort: 'high' });
    });

    test('saying what is set already announces nothing, for the chat or for its orchestrator', async () => {
        const { h, project } = await setup();
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'fake', model: 'fast', effort: 'low' });
        const bare = h.ok('chat.create', { projectId: project.id, engine: 'fake', effort: 'low' }).chat;
        const quiet = (id: string, change: Record<string, unknown>) => {
            const cursor = h.store.headCursor();

            h.ok('chat.setModel', { chatId: id, ...change });
            expect(h.events(cursor)).toHaveLength(0);
        };

        for (const change of [
            {},
            { engine: 'fake' },
            { model: 'fast' },
            { effort: 'low' },
            { engine: 'fake', model: 'fast', effort: 'low' },
        ]) {
            quiet(chat.id, change);
        }

        // There is no model to clear, so the level that belongs to no model of ours stays too.
        quiet(bare.id, { model: null });
        expect(h.ok('chat.setModel', { chatId: bare.id, model: null }).chat.effort).toBe('low');

        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'first' });

        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');
        quiet(chat.id, { model: 'fast', effort: 'low' });
    });

    test('setting the model can change a provider only before the chat has an orchestrator', async () => {
        const { h, project } = await setup();
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'fake', model: 'fast', effort: 'low' });

        // The same provider again changes nothing.
        expect(h.ok('chat.setModel', { chatId: chat.id, engine: 'fake' }).chat).toMatchObject({
            engine: 'fake',
            model: 'fast',
            effort: 'low',
        });

        // Another provider has other models: the old model and level mean nothing there, unless the call names new ones.
        const other = h.ok('chat.setModel', { chatId: chat.id, engine: 'other' }).chat;

        expect(other.engine).toBe('other');
        expect(other.model).toBeUndefined();
        expect(other.effort).toBeUndefined();
        expect(
            h.ok('chat.setModel', { chatId: chat.id, engine: 'fake', model: 'smart', effort: 'high' }).chat
        ).toMatchObject({ engine: 'fake', model: 'smart', effort: 'high' });

        h.ok('chat.send', { chatId: chat.id, text: 'hello' });

        const refused = failure(h.send('chat.setModel', { chatId: chat.id, engine: 'other' }));

        expect(refused.code).toBe('conflict');
        expect(h.store.db.query('SELECT engine FROM chats WHERE id = ?').get(chat.id)).toEqual({ engine: 'fake' });
    });

    test('an unknown chat is not found', async () => {
        const { h } = await setup();

        expect(failure(h.send('chat.setModel', { chatId: 'cht_nope', model: 'fast' })).code).toBe('not_found');
    });
});

describe('handing off a started chat in place', () => {
    const mode = 'handoff';
    const read = async (h: Harness, chatId: string) =>
        (await (await h.fetch(`/v1/chats/${chatId}/items`)).json()) as StreamItem[];

    test('preserves the conversation and gives the new provider bounded access to earlier messages', async () => {
        const original = `first question ${'old discussion '.repeat(1200)} earlier detail`;
        const { h, engine, other, project } = await setup(async function* ({ number, options }) {
            yield {
                type: 'session',
                sessionId: options.resumeSessionId ?? `session-${options.model ?? 'old'}-${number}`,
            };
            yield { type: 'text', delta: 'an answer', done: true, messageId: `point-${number}` };
            yield { type: 'context', used: 150_000, size: 200_000 };
            yield { type: 'done', result: 'answered' };
        });
        engine.canFork = true;
        other.canFork = true;
        const { chat } = h.ok('chat.create', { projectId: project.id, model: 'old', effort: 'high', fast: true });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: original });
        await waitFor(() => h.run(runId).status === 'succeeded', 'the original answer');
        const before = await read(h, chat.id);
        expect(before).toMatchObject([{ canEdit: true }, { canFork: true }]);

        const change = {
            requestId: 'same-handoff-request',
            chatId: chat.id,
            text: 'continue on the new provider',
            mode,
            sessionHandoff: { engine: 'other', model: 'next' },
        };
        expect(h.ok('chat.send', change)).toEqual({ chatId: chat.id, runId });
        expect(h.ok('chat.send', change)).toEqual({ chatId: chat.id, runId });
        await waitFor(() => other.turns.length === 1 && h.run(runId).status === 'succeeded', 'the handoff answer');
        expect(failure(h.send('chat.send', { ...change, requestId: 'stale-handoff-request' })).code).toBe('conflict');

        const turn = other.turns[0]!;
        expect({ session: turn.resumeSessionId, model: turn.model, effort: turn.effort, fast: turn.fast }).toEqual({
            session: undefined,
            model: 'next',
            effort: undefined,
            fast: undefined,
        });
        expect(turn.prompt.length).toBeLessThan(3000);
        expect(turn.prompt).toContain('earlier detail');
        expect(turn.prompt).toContain(change.text);
        const through = /--through (\S+)/.exec(turn.prompt)?.[1];
        expect(through).toBe(before[1]!.id);
        const tool = turn.tools.find(tool => tool.name === 'chat_read')!;
        const history = await tool.execute({ chat: chat.id, through }, new AbortController().signal);
        expect(history).toMatchObject({
            chatId: chat.id,
            messages: [
                { id: before[0]!.id, text: original },
                { id: before[1]!.id, text: 'an answer' },
            ],
        });

        const after = await read(h, chat.id);
        expect(after.map(item => [item.body.kind, item.canEdit, item.canFork])).toEqual([
            ['user', undefined, undefined],
            ['assistant', undefined, undefined],
            ['session-handoff', undefined, undefined],
            ['user', undefined, undefined],
            ['assistant', undefined, true],
        ]);
        expect(after.slice(0, 2).map(item => item.id)).toEqual(before.map(item => item.id));
        expect(after[2]?.body).toMatchObject({ kind: 'session-handoff', reason: 'provider', engine: 'other' });
        expect(h.run(runId)).toMatchObject({ chatId: chat.id, engine: 'other', model: 'next' });
    });

    test('refuses a provider change during a turn and can start a fresh one after the answer', async () => {
        const allowAnswer = latch();
        const { h, other, project } = await setup(async function* ({ hold, options }) {
            yield { type: 'session', sessionId: options.resumeSessionId ?? 'session' };
            if (await hold(allowAnswer)) yield { type: 'done', result: 'answered' };
        });
        const { chat } = h.ok('chat.create', { projectId: project.id });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'working' });
        await waitFor(() => h.run(runId).status === 'running', 'the original turn');
        const change = { chatId: chat.id, text: 'next turn', mode, sessionHandoff: { engine: 'other' } };

        expect(failure(h.send('chat.send', change)).code).toBe('conflict');
        expect((await read(h, chat.id)).map(item => item.body.kind)).toEqual(['user']);
        allowAnswer.release();
        await waitFor(() => h.run(runId).status === 'succeeded', 'the original turn to finish');

        expect(h.ok('chat.send', change)).toEqual({ chatId: chat.id, runId });
        await waitFor(() => other.turns.length === 1 && h.run(runId).status === 'succeeded', 'the new turn to finish');
        expect(other.turns[0]?.resumeSessionId).toBeUndefined();
    });

    test('switching back starts a fresh session even when that provider previously answered in the same chat', async () => {
        const { h, engine, other, project } = await setup();
        const { chat } = h.ok('chat.create', { projectId: project.id });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'start' });
        await waitFor(() => h.run(runId).status === 'succeeded', 'the original turn to finish');
        h.ok('chat.send', { chatId: chat.id, text: 'switch away', mode, sessionHandoff: { engine: 'other' } });
        await waitFor(() => other.turns.length === 1 && h.run(runId).status === 'succeeded', 'the other provider');

        expect(
            h.ok('chat.send', {
                chatId: chat.id,
                text: 'switch back',
                mode,
                sessionHandoff: { engine: 'fake' },
            })
        ).toEqual({ chatId: chat.id, runId });
        await waitFor(() => engine.turns.length === 2 && h.run(runId).status === 'succeeded', 'the fresh session');
        expect(engine.turns[1]?.resumeSessionId).toBeUndefined();
    });

    test('keeps an undelivered first message when the new provider fails before opening its session', async () => {
        const { h, other, project } = await setup(finishing, async function* (turn) {
            if (turn.number === 1) {
                yield { type: 'error', message: 'The provider is offline' };
                return;
            }
            yield* finishing(turn);
        });
        const { chat } = h.ok('chat.create', { projectId: project.id });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'start' });
        await waitFor(() => h.run(runId).status === 'succeeded', 'the original turn to finish');
        h.ok('chat.send', { chatId: chat.id, text: 'the handoff request', mode, sessionHandoff: { engine: 'other' } });
        await waitFor(() => h.run(runId).status === 'failed', 'the provider startup failure');

        h.ok('chat.send', { chatId: chat.id, text: 'try again' });
        await waitFor(() => other.turns.length === 2 && h.run(runId).status === 'succeeded', 'the retry');
        expect(other.turns[1]?.prompt).toContain('the handoff request');
        expect((await read(h, chat.id)).filter(item => item.body.kind === 'session-handoff')).toHaveLength(1);
    });
});

describe("the commands of a chat's choice", () => {
    const parse = (fields: Record<string, unknown>) =>
        commandSchema.safeParse({ requestId: 'req-12345678', ...fields }).success;

    test('take null to clear a model or level, but never an empty string, and bound what a client may send', () => {
        expect(parse({ type: 'chat.setModel', chatId: 'cht_1', model: null, effort: null })).toBe(true);
        expect(parse({ type: 'chat.setModel', chatId: 'cht_1', engine: 'claude', model: 'opus', effort: 'max' })).toBe(
            true
        );
        expect(parse({ type: 'chat.setModel', chatId: 'cht_1', model: '' })).toBe(false);
        expect(parse({ type: 'chat.setModel', chatId: 'cht_1', effort: '' })).toBe(false);
        expect(parse({ type: 'chat.setModel', chatId: 'cht_1', engine: null })).toBe(false);
        expect(parse({ type: 'chat.setModel', chatId: 'cht_1', model: 'm'.repeat(201) })).toBe(false);
        expect(
            parse({ type: 'chat.create', projectId: 'prj_1', engine: 'claude', model: 'opus', effort: 'high' })
        ).toBe(true);
        expect(parse({ type: 'chat.create', projectId: 'prj_1', effort: 'e'.repeat(65) })).toBe(false);
    });
});

describe('the children of a chat', () => {
    test('a sub-agent inside the session shows the model and level of its parent', async () => {
        const { h, project } = await setup(async function* ({ number }) {
            yield { type: 'session', sessionId: `s${number}` };
            yield { type: 'subagent', agentId: 'a1', name: 'Explore', state: 'running' };
            yield { type: 'subagent', agentId: 'a1', name: 'Explore', state: 'done', summary: 'Nothing found' };
            yield { type: 'done', result: 'ok' };
        });
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'fake', model: 'smart', effort: 'high' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'look around' });

        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');
        expect(h.store.db.query("SELECT model, effort FROM runs WHERE origin = 'native'").all()).toEqual([
            { model: 'smart', effort: 'high' },
        ]);
    });
});

describe('a provider that is switched off', () => {
    test('is named in the refusal of the first message, which writes nothing', async () => {
        const h = await startHarness();

        harnesses.push(h);

        const project = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'claude', model: 'opus' });

        h.ok('agent.update', { id: 'claude', enabled: false });

        const cursor = h.store.headCursor();
        const refused = failure(h.send('chat.send', { chatId: chat.id, text: 'hello' }));

        expect(refused.code).toBe('unavailable');
        expect(refused.message).toContain('Claude Code is switched off in Clowdy');
        expect(h.store.headCursor()).toBe(cursor);
        expect(h.store.db.query('SELECT COUNT(*) AS n FROM runs').get()).toEqual({ n: 0 });
    });

    test('is also refused for a chat that started, and works again when it is switched on', async () => {
        // Claude's own program is not on this machine, so a script stands in for it under its id.
        const claude = new ScriptEngine(finishing);
        const h = await startHarness(
            {},
            {
                engines: new Map([
                    ['fake', new ScriptEngine(finishing)],
                    ['claude', claude],
                ]),
            }
        );

        harnesses.push(h);

        const project = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'claude' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'first' });

        await waitFor(() => h.run(runId).status === 'succeeded', 'the first turn to end');
        h.ok('agent.update', { id: 'claude', enabled: false });

        const cursor = h.store.headCursor();
        const refused = failure(h.send('chat.send', { chatId: chat.id, text: 'second' }));

        expect(refused.code).toBe('unavailable');
        expect(refused.message).toContain('Claude Code is switched off in Clowdy');
        expect(h.store.headCursor()).toBe(cursor);
        expect(claude.turns).toHaveLength(1);

        h.ok('agent.update', { id: 'claude', enabled: true });
        h.ok('chat.send', { chatId: chat.id, text: 'second' });
        await waitFor(() => claude.turns.length === 2, 'the second turn to start');
    });

    test('a chat that named no agent is checked against the one it will run on', async () => {
        const h = await startHarness(
            { engine: 'claude' },
            { engines: new Map([['claude', new ScriptEngine(finishing)]]) }
        );

        harnesses.push(h);

        const project = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: project.id });

        h.ok('agent.update', { id: 'claude', enabled: false });
        expect(failure(h.send('chat.send', { chatId: chat.id, text: 'hello' })).message).toContain(
            'Claude Code is switched off in Clowdy'
        );
    });

    test('refuses the retired local task.start command without opening a chat', async () => {
        const h = await startHarness(
            {},
            {
                engines: new Map([
                    ['fake', new ScriptEngine(finishing)],
                    ['claude', new ScriptEngine(finishing)],
                ]),
            }
        );

        harnesses.push(h);

        const project = h.openRepo();
        const { id: taskId } = h.fixtureTask({ projectId: project.id, title: 'Fix it' }).task;

        h.ok('agent.update', { id: 'claude', enabled: false });

        const cursor = h.store.headCursor();
        const refused = failure(h.send('task.start', { taskId, engine: 'claude' }));

        expect(refused.code).toBe('unavailable');
        expect(refused.message).toContain('collaboration backend');
        expect(h.store.headCursor()).toBe(cursor);
        expect(h.store.db.query('SELECT COUNT(*) AS n FROM chats').get()).toEqual({ n: 0 });
    });
});
