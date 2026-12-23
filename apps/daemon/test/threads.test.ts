import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DELEGATION_TOOLS } from '@clowdy/protocol';

import { BranchPrefixPreference } from '../../../packages/app/src/features/chats/branchPrefix';
import { getDelegationSnapshot, readDelegation, setDelegationSnapshot } from '../src/db/appSettings';
import { getChat } from '../src/db/chats';
import { listItems } from '../src/db/items';
import { getProject } from '../src/db/projects';
import { getRunWork } from '../src/db/runs';
import { chatsOfWorkspace, getWorkspace, listWorkspacesOfProject, updateWorkspace } from '../src/db/workspaces';
import { createChat } from '../src/domain/chats';
import { beginChatChange, readRepository, WORKSPACE_TOOL } from '../src/domain/workspaces';
import { codexWindows } from '../src/providers/codex/account';
import { boundNote, threadIntro } from '../src/runs/prompts';
import { delegationWeight } from '../src/runs/threads';
import { toolsFor } from '../src/runs/tools';
import {
    cleanTempDirs,
    git,
    latch,
    makeRepo,
    messageOf,
    restartHarness,
    ScriptEngine,
    SHORT_TIMINGS,
    scriptEngines,
    startHarness,
    tempDir,
    toolDeps,
    untilAborted,
    waitFor,
    withAttribution,
} from './helpers';

import type { Chat, MessageSource, Run, StreamItemBody, Task, ThreadNotice } from '@clowdy/protocol';
import type { EngineEvent } from '../src/engine/types';
import type { Harness, Script } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

type Latch = ReturnType<typeof latch>;

/** A turn that says `say`, then holds until `gate` is released (or the run is stopped), then ends. */
function held(gate: Latch, say = 'working'): Script {
    return async function* ({ number, signal }) {
        yield { type: 'session', sessionId: `s-${number}` };
        yield { type: 'text', delta: say, done: true };
        await gate.wait(signal);
        yield { type: 'done', result: say };
    };
}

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

/** A turn that waits for `gate` (or the run's stop), then gives `answer` as its final message and ends. */
function answers(gate: Latch, answer: string): Script {
    return async function* ({ number, signal }) {
        yield { type: 'session', sessionId: `s-${number}` };
        await gate.wait(signal);
        yield { type: 'text', delta: answer, done: true };
        yield { type: 'done', result: answer };
    };
}

/**
 * A daemon whose one engine runs a script per message: the turn whose message ends with a route's text runs that route (a first message is the entry line
 * and then the text, a thread's message the line naming its sender and then the text; the attribution instruction after it is not part of the route), or
 * whose prompt passes a route's test (`onPrompt`); any other turn answers "Done", the notices of threads that stopped included.
 */
async function setup(overrides: Parameters<typeof startHarness>[0] = {}) {
    const routes: [(prompt: string) => boolean, Script][] = [];
    const engine = new ScriptEngine(async function* (turn) {
        const route = routes.find(([matches]) => matches(turn.options.prompt));

        yield* (route ? route[1] : says('Done'))(turn);
    });
    // The same scripts stand in for real providers when a test names one.
    const h = await startHarness(overrides, {
        engines: new Map([
            ['fake', engine],
            ['claude', engine],
            ['codex', engine],
        ]),
    });

    harnesses.push(h);

    const project = h.openRepo();
    const { store, runs, threads } = h.daemon.services;
    const chatOf = (chatId: string) => getChat(store.db, chatId) as Chat;
    const runOf = (chatId: string) => h.run(chatOf(chatId).orchestratorRunId as string);
    const bodies = (runId: string): StreamItemBody[] => listItems(store.db, runId, 0).map(item => item.body);
    const on = (ending: string, script: Script) => routes.push([prompt => messageOf(prompt).endsWith(ending), script]);
    const onPrompt = (matches: (prompt: string) => boolean, script: Script) => routes.push([matches, script]);
    /** Runs a tool of `run` as its agent would: the very definition its turn gets. */
    const exec = async (
        run: Run,
        name: string,
        input: Record<string, unknown> = {},
        signal = new AbortController().signal
    ): Promise<any> => {
        const tool = toolsFor(toolDeps(h.daemon.services), run, runs.modeOf(run)).find(
            candidate => candidate.name === name
        );

        if (!tool) {
            throw new Error(`${run.name} has no ${name} tool`);
        }

        return tool.execute(input, signal);
    };
    /** The notices of threads that stopped that reached the chat's orchestrator, oldest first: each is the threads of one message. */
    const noticesTo = (chatId: string): ThreadNotice[][] =>
        bodies(runOf(chatId).id).flatMap(body =>
            body.kind === 'user' && body.from?.kind === 'threadNotice' ? [body.from.threads] : []
        );
    const turnOf = (ending: string) => engine.turns.find(turn => messageOf(turn.prompt).endsWith(ending));
    /** Waits until the turn of the chat's message that ends with `ending` runs. */
    const running = (chatId: string, ending: string) =>
        waitFor(() => turnOf(ending) && runOf(chatId).status === 'running', `the turn on "${ending}"`);

    /** A chat the person starts with `text`, whose first turn holds until `gate` is released; resolves once it runs. */
    const root = async (text: string, gate: Latch, fields: Record<string, unknown> = {}) => {
        const { chat } = (await h.okAsync('chat.create', { projectId: project.id, ...fields })) as { chat: Chat };

        on(text, held(gate));
        h.ok('chat.send', { chatId: chat.id, text });
        await running(chat.id, text);

        return { chat: chatOf(chat.id), run: runOf(chat.id) };
    };

    /** A thread `caller` starts on `prompt`, whose turn runs `script` (a held turn by default); resolves once that turn runs, or ends with `settled`. */
    const spawn = async (
        caller: Run,
        prompt: string,
        script: Script = held(latch()),
        extra: Record<string, unknown> = {}
    ) => {
        on(prompt, script);

        const result = await exec(caller, 'thread_spawn', { prompt, ...extra });

        await waitFor(() => turnOf(prompt), `the thread on "${prompt}" to start`);

        return { ...result, run: () => runOf(result.threadId) } as {
            threadId: string;
            title: string;
            state: string;
            note: string;
            worktree?: { path: string; branch: string; base: string };
            run: () => Run;
        };
    };

    return {
        h,
        engine,
        project,
        store,
        chatOf,
        runOf,
        bodies,
        on,
        onPrompt,
        exec,
        noticesTo,
        turnOf,
        running,
        root,
        spawn,
    };
}

/** The address and credential of a session's MCP server, which the agent process gets in its environment. */
const mcpUrl = (access: { server?: { env: { name: string; value: string }[] } }) =>
    access.server?.env.find(entry => entry.name === 'CLOWDY_BRIDGE_URL')?.value;
const mcpToken = (access: { server?: { env: { name: string; value: string }[] } }) =>
    access.server?.env.find(entry => entry.name === 'CLOWDY_BRIDGE_TOKEN')?.value;

const fromChat = (chat: Chat): MessageSource => ({ kind: 'thread', chatId: chat.id, title: chat.title });
const told = (sender: Chat, text: string) => `[Message from thread "${sender.title}" (${sender.id})]\n\n${text}`;

test('a thread result reaches its parent after both resume from a usage limit', async () => {
    const { root, spawn, runOf, chatOf, noticesTo } = await setup({ timings: SHORT_TIMINGS });
    const parent = await root('parent waits', latch());
    const child = await spawn(parent.run, 'child hits limit', async function* ({ number, signal }) {
        yield { type: 'session', sessionId: `s-${number}` };
        yield { type: 'limit', status: 'rejected', resetsAt: Date.now() + 500 };
        await untilAborted(signal);
    });

    await waitFor(() => runOf(child.threadId).status === 'blocked', 'the child to wait for the limit');
    await waitFor(
        () => noticesTo(parent.chat.id).some(batch => batch.some(item => item.chatId === child.threadId)),
        'the parent to receive the result',
        10000
    );
    expect(chatOf(parent.chat.id).queuePaused).toBeUndefined();
    expect(chatOf(child.threadId).queuePaused).toBeUndefined();
});

test('a result arriving during the parent usage limit is delivered after recovery', async () => {
    const { root, spawn, runOf, chatOf, noticesTo } = await setup({ timings: SHORT_TIMINGS });
    const parent = await root('parent waiting for work', latch());
    const gate = latch();
    const child = await spawn(parent.run, 'independent child', answers(gate, 'finished'), { engine: 'claude' });
    await spawn(parent.run, 'limit trigger', async function* ({ number, signal }) {
        yield { type: 'session', sessionId: `s-${number}` };
        yield { type: 'limit', status: 'rejected', resetsAt: Date.now() + 1500 };
        await untilAborted(signal);
    });

    await waitFor(() => runOf(parent.chat.id).status === 'blocked', 'the parent to wait for the limit');
    gate.release();
    await waitFor(
        () => chatOf(parent.chat.id).queue?.some(item => item.from?.kind === 'threadNotice') === true,
        'the result to queue'
    );
    expect(chatOf(parent.chat.id).queuePaused).toBeUndefined();
    await waitFor(
        () => noticesTo(parent.chat.id).some(batch => batch.some(item => item.chatId === child.threadId)),
        'the result to be delivered',
        10000
    );
    expect(chatOf(parent.chat.id).queuePaused).toBeUndefined();
});
/** A turn’s system prompt before the system skill catalog, which names `ask_user` and the like themselves. */
const framed = (prompt: string | undefined) => prompt?.split('System skills are plain files')[0];
/** What a thread's agent is told of its parent for these facts (the daemon's wording is not under test), with the base of its own worktree when it has one. */
const toldOf = (parent: Chat, worktreeBase?: string) =>
    threadIntro({ id: parent.id, title: parent.title, ...(worktreeBase !== undefined && { worktreeBase }) }, true);

describe('chat.promote', () => {
    test('moves a thread with its descendants and persists it across restart', async () => {
        const { h, store, project, engine } = await setup();
        const parent = createChat(store, { projectId: project.id });
        const child = createChat(store, { projectId: project.id, parentChatId: parent.id });
        const grandchild = createChat(store, { projectId: project.id, parentChatId: child.id });
        const cursor = store.headCursor();
        const promoted = h.ok('chat.promote', { chatId: child.id }).chat as Chat;
        expect([promoted.id, promoted.parentChatId, getChat(store.db, grandchild.id)?.parentChatId]).toEqual([
            child.id,
            undefined,
            child.id,
        ]);
        expect(h.events(cursor).map(event => event.data)).toMatchObject([
            { type: 'chat.upserted', chat: { id: child.id } },
        ]);
        expect(h.ok('chat.promote', { chatId: child.id }).chat.parentChatId).toBeUndefined();
        await h.stop();
        const restarted = await restartHarness(h, { engines: scriptEngines(engine) });
        harnesses.push(restarted);
        expect(getChat(restarted.store.db, child.id)?.parentChatId).toBeUndefined();
        expect(getChat(restarted.store.db, grandchild.id)?.parentChatId).toBe(child.id);
    });

    test('continues in a fresh session and tells its former parent it moved', async () => {
        const { h, root, spawn, engine, runOf, chatOf, noticesTo } = await setup({
            timings: { ...SHORT_TIMINGS, noticeWindowMs: 1000 },
        });
        const gate = latch();
        const parent = await root('Parent for promotion', gate);
        const child = await spawn(
            parent.run,
            'Research for promotion and report to your parent',
            says('Research result')
        );
        await waitFor(() => runOf(child.threadId).status === 'succeeded', 'research ends');
        const previous = runOf(child.threadId).sessionId;
        h.ok('chat.promote', { chatId: child.threadId });
        h.ok('chat.send', { chatId: child.threadId, text: 'Continue development' });
        await waitFor(
            () => engine.turns.some(turn => messageOf(turn.prompt).endsWith('Continue development')),
            'continued turn'
        );
        const next = engine.turns.find(turn => messageOf(turn.prompt).endsWith('Continue development'))!;
        expect(next.resumeSessionId).toBeUndefined();
        expect(next.history?.()).toContain('Research result');
        expect(next.systemPrompt).not.toContain(parent.chat.id);
        expect(next.systemPrompt).toContain('former parent');
        expect(next.history?.()).toContain('report to your parent');
        await waitFor(() => runOf(child.threadId).status === 'succeeded', 'continued turn ends');
        expect(runOf(child.threadId).sessionId).not.toBe(previous);
        await Bun.sleep(1100);
        expect(
            chatOf(parent.chat.id).queue?.flatMap(item => (item.from?.kind === 'threadNotice' ? item.from.threads : []))
        ).toMatchObject([{ chatId: child.threadId, outcome: 'moved' }]);
        gate.release();
        await waitFor(() => noticesTo(parent.chat.id).length === 1, 'the former parent receives the move notice');
        expect(noticesTo(parent.chat.id)).toMatchObject([[{ chatId: child.threadId, outcome: 'moved' }]]);
        expect(engine.turns.at(-1)?.prompt).toContain('Do not wait for it or use thread tools to contact it');
    });

    test('preserves a held unread result while replacing its notice', async () => {
        const { h, store, root, spawn, runOf, chatOf } = await setup({
            timings: { ...SHORT_TIMINGS, noticeWindowMs: 10000 },
        });
        const gate = latch();
        const parent = await root('Held parent', gate);
        const child = await spawn(parent.run, 'Held research', says('Found the answer'));
        await waitFor(() => runOf(child.threadId).status === 'succeeded', 'thread ends');
        gate.release();
        await waitFor(() => runOf(parent.chat.id).status === 'succeeded', 'parent rests');
        store.tx(() => {
            const current = chatOf(parent.chat.id);
            h.daemon.services.queue.enqueueNotice({ ...current, queuePaused: 'stopped' }, runOf(parent.chat.id), [
                { chatId: child.threadId, title: 'Held research', outcome: 'finished', text: 'Found the answer' },
            ]);
            h.daemon.services.queue.enqueue(chatOf(parent.chat.id), runOf(parent.chat.id), {
                mode: 'queue',
                text: 'Continue',
                content: 'Continue',
                files: [],
            });
        });
        h.ok('chat.promote', { chatId: child.threadId });
        expect(chatOf(parent.chat.id)).toMatchObject({
            queuePaused: 'stopped',
            queue: [
                { from: { threads: [{ chatId: child.threadId, outcome: 'moved', text: 'Found the answer' }] } },
                { text: 'Continue' },
            ],
        });
        expect(runOf(parent.chat.id).status).toBe('succeeded');
    });

    test('keeps the move notice held for an archived parent', async () => {
        const { h, root, spawn, runOf, chatOf } = await setup({ timings: { ...SHORT_TIMINGS, noticeWindowMs: 10000 } });
        const gate = latch();
        const parent = await root('Archived parent', gate);
        const child = await spawn(parent.run, 'Archived research', says('Prior result'));
        await waitFor(() => runOf(child.threadId).status === 'succeeded', 'thread ends');
        gate.release();
        await waitFor(() => runOf(parent.chat.id).status === 'succeeded', 'parent rests');
        h.ok('chat.setArchived', { chatId: parent.chat.id, archived: true });
        h.ok('chat.promote', { chatId: child.threadId });
        expect(chatOf(parent.chat.id)).toMatchObject({
            archivedAt: expect.any(Number),
            queuePaused: 'stopped',
            queue: [{ from: { threads: [{ chatId: child.threadId, outcome: 'moved', text: 'Prior result' }] } }],
        });
        expect(runOf(parent.chat.id).status).toBe('succeeded');
    });

    test('publishes the move before an idle parent processes the notice', async () => {
        const { h, store, root, spawn, runOf, noticesTo } = await setup({
            timings: { ...SHORT_TIMINGS, noticeWindowMs: 10000 },
        });
        const gate = latch();
        const parent = await root('Idle parent', gate);
        const child = await spawn(parent.run, 'Idle research', says('Finished'));
        await waitFor(() => runOf(child.threadId).status === 'succeeded', 'thread ends');
        gate.release();
        await waitFor(() => runOf(parent.chat.id).status === 'succeeded', 'parent rests');
        const cursors: number[] = [];
        const unsubscribe = store.subscribe(events => cursors.push(...events.map(event => event.cursor)));
        h.ok('chat.promote', { chatId: child.threadId });
        await waitFor(() => noticesTo(parent.chat.id).length === 1, 'parent is notified');
        unsubscribe();
        expect(cursors.length).toBeGreaterThan(1);
        expect(cursors).toEqual([...cursors].sort((a, b) => a - b));
    });

    test('refuses promotion while a session copy is in progress', async () => {
        const { h, store, project } = await setup();
        const parent = createChat(store, { projectId: project.id });
        const child = createChat(store, { projectId: project.id, parentChatId: parent.id });
        const release = beginChatChange(store, child.id);
        expect(h.send('chat.promote', { chatId: child.id })).toMatchObject({ ok: false, error: { code: 'conflict' } });
        release();
        expect(h.ok('chat.promote', { chatId: child.id }).chat.parentChatId).toBeUndefined();
    });

    test('refuses an active thread without moving it', async () => {
        const { h, root, spawn, chatOf } = await setup();
        const parent = await root('Promotion parent', latch());
        const child = await spawn(parent.run, 'Running thread');
        expect(h.send('chat.promote', { chatId: child.threadId })).toMatchObject({
            ok: false,
            error: { code: 'conflict' },
        });
        expect(chatOf(child.threadId).parentChatId).toBe(parent.chat.id);
    });
});

describe('task_start', () => {
    test('starts an independent task root and refuses a concurrent duplicate', async () => {
        const { root, exec, chatOf, runOf } = await setup();
        const parent = await root('Start work', latch());
        const { task } = await exec(parent.run, 'task_create', { title: 'Independent work' });
        const results = await Promise.allSettled([
            exec(parent.run, 'task_start', { task: task.key, prompt: 'Implement only this task' }),
            exec(parent.run, 'task_start', { task: task.key, prompt: 'Implement only this task' }),
        ]);
        const started = results[0] as PromiseFulfilledResult<any>;
        expect(started.status).toBe('fulfilled');
        expect(results[1]).toMatchObject({ status: 'rejected', reason: { code: 'already_running' } });
        expect(chatOf(started.value.chatId)).toMatchObject({
            mode: 'default',
            engine: parent.run.engine,
        });
        expect(chatOf(started.value.chatId).parentChatId).toBeUndefined();
        expect(runOf(started.value.chatId).id).toBe(started.value.runId);
        expect(started.value.preparation).toBe('not_requested');
    });

    test('returns a planned root worktree and refuses parallel worktree starts for the same task', async () => {
        const { root, exec, chatOf } = await setup();
        const parent = await root('Prepare root worktree', latch());
        const { task } = await exec(parent.run, 'task_create', { title: 'Worktree task' });
        const results = await Promise.allSettled([
            exec(parent.run, 'task_start', { task: task.key, prompt: 'Implement scope', worktree: true }),
            exec(parent.run, 'task_start', { task: task.key, prompt: 'Implement scope', worktree: true }),
        ]);
        const successes = results.filter(result => result.status === 'fulfilled');
        expect(successes).toHaveLength(1);
        expect(results.filter(result => result.status === 'rejected')).toMatchObject([
            { reason: { code: 'already_running' } },
        ]);
        const started = (successes[0] as PromiseFulfilledResult<any>).value;
        expect(started.preparation).toBe('pending');
        expect(started.worktree.path).toBe(chatOf(started.chatId).workspace?.path);
        expect(chatOf(started.chatId).parentChatId).toBeUndefined();
    });

    test('preserves the requested scope and attribution in an independent root', async () => {
        const { root, exec, bodies, chatOf } = await setup();
        const parent = await root('Payload parent', latch());
        const { task } = await exec(parent.run, 'task_create', { title: 'Payload task' });
        const result = await exec(parent.run, 'task_start', {
            task: task.key,
            prompt: 'Only change the parser; no commits',
        });
        const user = bodies(result.runId).find(body => body.kind === 'user');
        expect(JSON.stringify(user)).toContain('Only change the parser; no commits');
        expect(JSON.stringify(user)).toContain('clowdy git pr-attribution');
        expect(chatOf(result.chatId).parentChatId).toBeUndefined();
    });

    test('refuses a previously obtained tool after delegation is revoked', async () => {
        const { h, root, exec, store } = await setup();
        const parent = await root('Permission parent', latch());
        const { task } = await exec(parent.run, 'task_create', { title: 'Denied task' });
        const tool = toolsFor(toolDeps(h.daemon.services), parent.run, 'default', 'mcp').find(
            item => item.name === 'task_start'
        )!;
        setDelegationSnapshot(store.db, parent.chat.id, { id: 'restricted', deny: { tools: ['thread_spawn'] } });
        await expect(
            tool.execute({ task: task.key, prompt: 'Do work' }, new AbortController().signal)
        ).rejects.toMatchObject({ code: 'invalid' });
        expect(
            toolsFor(toolDeps(h.daemon.services), parent.run, 'default', 'mcp').some(item => item.name === 'task_start')
        ).toBe(false);
    });

    test('inherits the caller model and accepts explicit overrides', async () => {
        const { root, exec, runOf } = await setup();
        const parent = await root('Model parent', latch(), { model: 'big', effort: 'high' });
        const { task } = await exec(parent.run, 'task_create', { title: 'Inherited model' });
        const inherited = await exec(parent.run, 'task_start', { task: task.key, prompt: 'Use caller selection' });
        expect(runOf(inherited.chatId)).toMatchObject({ model: 'big', effort: 'high' });
        const { task: other } = await exec(parent.run, 'task_create', { title: 'Override model' });
        const explicit = await exec(parent.run, 'task_start', {
            task: other.key,
            prompt: 'Use selected model',
            engine: 'claude',
            model: 'opus',
            effort: 'low',
        });
        expect(runOf(explicit.chatId)).toMatchObject({ engine: 'claude', model: 'opus', effort: 'low' });
    });

    test('refuses an unavailable base without consuming the task', async () => {
        const { root, exec, chatOf } = await setup();
        const parent = await root('Base parent', latch());
        const { task } = await exec(parent.run, 'task_create', { title: 'Retry base' });
        await expect(
            exec(parent.run, 'task_start', {
                task: task.key,
                prompt: 'Use worktree',
                worktree: true,
                base: 'missing-base',
            })
        ).rejects.toMatchObject({ code: 'invalid' });
        const started = await exec(parent.run, 'task_start', {
            task: task.key,
            prompt: 'Retry valid base',
            worktree: true,
            base: 'main',
        });
        expect(started.worktree).toMatchObject({ base: 'main' });
        expect(chatOf(started.chatId).parentChatId).toBeUndefined();
    });

    test('refuses task starts from a stopped caller', async () => {
        const { h, root, exec } = await setup();
        const parent = await root('Stopped caller', latch());
        const { task } = await exec(parent.run, 'task_create', { title: 'Do not start' });
        h.ok('run.cancel', { runId: parent.run.id });
        await expect(exec(parent.run, 'task_start', { task: task.key, prompt: 'Do work' })).rejects.toMatchObject({
            code: 'conflict',
        });
    });
});

describe('thread_spawn', () => {
    test('records a parent reply while a thread still works', async () => {
        const { root, spawn, chatOf } = await setup();
        const parentGate = latch();
        const childGate = latch();
        const parent = await root('Reply while nested', parentGate);
        await spawn(parent.run, 'Nested work', held(childGate));
        parentGate.release();
        await waitFor(() => !!chatOf(parent.chat.id).intermediateReply, 'the parent reply');
        expect(chatOf(parent.chat.id).intermediateReply).toMatchObject({ runId: parent.run.id });
        expect(chatOf(parent.chat.id).completion).toBeUndefined();
        childGate.release();
    });

    test('legacy stored choices migrate to pools with empty inheritance', async () => {
        const { h } = await setup();
        const choice = { kind: 'model' as const, engine: 'claude', model: 'sonnet' };
        h.store.db
            .query("INSERT INTO app_settings (key, value) VALUES ('delegation', ?)")
            .run(JSON.stringify({ default: choice, code: { kind: 'inherit' }, research: { kind: 'default' } }));
        expect(readDelegation(h.store.db)).toEqual({ default: [choice], code: [], research: [] });
    });

    test('balances usage before the reduction threshold', () => {
        const weight = (usedPercent: number) =>
            delegationWeight(
                { state: 'ok', windows: [{ id: 'session', label: 'Session', usedPercent }] },
                'sonnet',
                80,
                100
            );
        expect(weight(0)).toBe(1);
        expect(weight(20)).toBeGreaterThan(weight(70));
        expect(weight(70)).toBeGreaterThan(weight(80));
        expect(weight(80) - weight(90)).toBeGreaterThan(weight(70) - weight(80));
        expect(weight(94)).toBeLessThan(0.02);
        expect(weight(99)).toBeLessThan(0.001);
        expect(weight(100)).toBe(0);
    });

    test('compares reset time relative to window duration and respects the tightest quota', () => {
        const hour = 3_600_000;
        const now = 10 * hour;
        const session = { id: 'session', label: 'Session', usedPercent: 90, resetsAt: now + hour };
        const week = { id: 'weekly', label: 'Week', usedPercent: 90, resetsAt: now + (168 * hour) / 5 };
        const weight = (...windows: (typeof session)[]) =>
            delegationWeight({ state: 'ok', windows }, 'sonnet', 80, 100, now);
        expect(weight(session)).toBeCloseTo(weight(week), 10);
        expect(weight(session)).toBeCloseTo(weight({ ...session, id: 'daily', resetsAt: now + (24 * hour) / 5 }), 10);
        expect(weight(session)).toBeCloseTo(weight({ ...session, id: '5-hour' }), 10);
        const codex = codexWindows({
            rateLimits: {
                primary: { usedPercent: 90, windowDurationMins: 10080, resetsAt: week.resetsAt / 1000 },
            },
        });
        expect(delegationWeight({ state: 'ok', windows: codex }, 'sonnet', 80, 100, now)).toBeCloseTo(weight(week), 10);
        expect(delegationWeight({ state: 'ok', windows: [session] }, 'sonnet', 70, 90, now)).toBe(0);

        expect(weight(session)).toBeGreaterThan(weight({ ...session, resetsAt: now + 4 * hour }));
        expect(weight({ ...session, usedPercent: 50 })).toBeGreaterThan(weight(session));
        const tightWeek = { ...week, usedPercent: 99, resetsAt: now + 72 * hour };
        expect(weight({ ...session, usedPercent: 50 }, tightWeek)).toBe(weight(tightWeek));
        expect(weight({ ...week, usedPercent: 100, resetsAt: now + 1 })).toBe(0);
        expect(weight({ ...week, usedPercent: 100, resetsAt: now })).toBe(1);
        expect(weight({ ...session, usedPercent: 80.00001 })).toBeCloseTo(weight({ ...session, usedPercent: 80 }), 5);
    });

    test('quota weights use the highest active shared or matching scoped window', () => {
        const windows = [
            { id: 'session', label: 'Session', usedPercent: 90 },
            { id: 'weekly', label: 'Week', usedPercent: 100, resetsAt: 10 },
            { id: 'weekly:opus', label: 'Opus', kind: 'scoped' as const, usedPercent: 100 },
        ];
        expect(delegationWeight({ state: 'ok', windows }, 'sonnet', 80, 100, 10)).toBeCloseTo(0.06875);
        expect(delegationWeight({ state: 'ok', windows }, 'opus', 80, 100, 10)).toBe(0);
        expect(delegationWeight(undefined, 'sonnet', 80, 100, 10)).toBe(1);
        expect(delegationWeight({ state: 'error', windows }, 'opus', 80, 100, 10)).toBe(1);
    });

    test('uses another selected choice when a provider or scoped quota is exhausted', async () => {
        const { h, root, project } = await setup();
        const { run } = await root('Pool parent', latch());
        h.ok('settings.setDelegation', {
            settings: {
                default: [
                    { kind: 'model', engine: 'missing', model: 'x' },
                    { kind: 'model', engine: 'claude', model: 'opus' },
                    { kind: 'model', engine: 'claude', model: 'sonnet' },
                ],
            },
        });
        const { providers, threads } = h.daemon.services;
        const original = providers.usageOf.bind(providers);
        providers.usageOf = () => ({
            state: 'ok',
            windows: [{ id: 'weekly:opus', label: 'Opus', kind: 'scoped', usedPercent: 100 }],
        });
        try {
            expect(threads.resolveSelection(run, getProject(h.store.db, project.id)!, {})).toMatchObject({
                model: 'sonnet',
            });
            providers.usageOf = () => ({
                state: 'ok',
                windows: [{ id: 'weekly', label: 'Week', kind: 'quota', usedPercent: 100 }],
            });
            expect(() => threads.resolveSelection(run, getProject(h.store.db, project.id)!, {})).toThrow(
                'No configured model'
            );
        } finally {
            providers.usageOf = original;
        }
    });

    test('weights random selection rather than always taking the least used model', async () => {
        const { h, root, project } = await setup();
        const { run } = await root('Pool parent', latch());
        h.ok('settings.setDelegation', {
            settings: {
                default: [
                    { kind: 'model', engine: 'claude', model: 'opus' },
                    { kind: 'model', engine: 'claude', model: 'sonnet' },
                ],
            },
        });
        const { providers, threads } = h.daemon.services;
        const originalUsage = providers.usageOf.bind(providers);
        const originalRandom = Math.random;
        providers.usageOf = () => ({
            state: 'ok',
            windows: [{ id: 'weekly:opus', label: 'Opus', kind: 'scoped', usedPercent: 90 }],
        });
        try {
            const selection = () => threads.resolveSelection(run, getProject(h.store.db, project.id)!, {});
            Math.random = () => 0.03;
            expect(selection().model).toBe('opus');
            Math.random = () => 0.3;
            expect(selection().model).toBe('sonnet');
        } finally {
            Math.random = originalRandom;
            providers.usageOf = originalUsage;
        }
    });

    test.each([
        ['disabled', false, 60, 0.5, 'claude'],
        ['healthy parent quota', true, 60, 0.5, 'codex'],
        ['soft preference', true, 60, 0.001, 'claude'],
        ['nearly exhausted parent quota', true, 99, 0.5, 'claude'],
        ['exhausted parent quota', true, 100, 0.999, 'claude'],
    ] as const)(
        'prefers the parent provider within the role pool: %s',
        async (_case, preferParentProvider, usedPercent, draw, expected) => {
            const { h, root, spawn } = await setup();
            const parent = await root('Provider parent', latch(), { engine: 'codex', model: 'gpt-parent' });
            h.ok('settings.setDelegation', {
                settings: {
                    preferParentProvider,
                    research: [
                        { kind: 'model', engine: 'claude', model: 'sonnet', effort: 'low' },
                        { kind: 'model', engine: 'codex', model: 'gpt-research', effort: 'high' },
                    ],
                },
            });
            const { providers } = h.daemon.services;
            const originalUsage = providers.usageOf.bind(providers);
            const originalRandom = Math.random;
            providers.usageOf = engine => ({
                state: 'ok',
                windows: [{ id: 'weekly', label: 'Week', usedPercent: engine === 'codex' ? usedPercent : 0 }],
            });
            Math.random = () => draw;
            try {
                const thread = await spawn(parent.run, 'Research work', held(latch()), { role: 'research' });
                expect(thread.run()).toMatchObject(
                    expected === 'codex'
                        ? { engine: 'codex', model: 'gpt-research', effort: 'high' }
                        : { engine: 'claude', model: 'sonnet', effort: 'low' }
                );
            } finally {
                Math.random = originalRandom;
                providers.usageOf = originalUsage;
            }
        }
    );

    test('uses role and default pools with empty role inheritance', async () => {
        const { h, root, spawn, chatOf } = await setup();
        const parent = await root('Delegation parent', latch(), { model: 'big', effort: 'high' });
        h.ok('settings.setDelegation', {
            settings: {
                preferParentProvider: true,
                default: [{ kind: 'model', engine: 'claude', model: 'sonnet', effort: 'low' }],
                research: [{ kind: 'model', engine: 'claude', model: 'opus', effort: 'high' }],
                review: [],
            },
        });
        const research = await spawn(parent.run, 'Research task', held(latch()), { role: 'research' });
        const code = await spawn(parent.run, 'Code task', held(latch()), { role: 'code' });
        const review = await spawn(parent.run, 'Review task', held(latch()), { role: 'review' });
        expect(research.run()).toMatchObject({ engine: 'claude', model: 'opus', effort: 'high' });
        expect(code.run()).toMatchObject({ engine: 'claude', model: 'sonnet', effort: 'low' });
        expect(review.run()).toMatchObject({ engine: 'claude', model: 'sonnet', effort: 'low' });
        expect(chatOf(research.threadId).delegationRole).toEqual({ id: 'research', label: 'Research' });
        expect(chatOf(code.threadId).delegationRole).toEqual({ id: 'code', label: 'Code' });
        expect(chatOf(review.threadId).delegationRole).toEqual({ id: 'review', label: 'Review' });
        const fallback = await spawn(parent.run, 'Default task', held(latch()));
        expect(chatOf(fallback.threadId).delegationRole).toEqual({ id: 'default', label: 'Default' });
        expect(chatOf(parent.chat.id).delegationRole).toBeUndefined();
    });

    test('custom role instructions are private to the delegated chat and survive settings edits', async () => {
        const { h, root, spawn, project, turnOf, exec, on } = await setup();
        const parent = await root('Profile parent', latch());
        h.ok('settings.setDelegation', {
            settings: {
                profiles: [
                    {
                        id: 'custom-role',
                        label: 'Custom role',
                        description: 'Choose for documentation',
                        instructions: 'Private role instruction',
                        models: [],
                    },
                ],
            },
        });
        const service = h.daemon.services.threads;
        expect(service.roleCatalog()).toContainEqual({
            id: 'custom-role',
            label: 'Custom role',
            description: 'Choose for documentation',
        });
        expect(() =>
            service.resolveSelection(parent.run, getProject(h.store.db, project.id)!, { role: 'absent' })
        ).toThrow('Unknown delegation role');
        const gate = latch();
        const thread = await spawn(parent.run, 'Profile task', held(gate), { role: 'custom-role' });
        await waitFor(() => !!turnOf('Profile task'), 'profile turn');
        expect(turnOf('Profile task')?.systemPrompt).toContain('Private role instruction');
        expect(turnOf('Profile parent')?.systemPrompt).not.toContain('Private role instruction');
        expect(getChat(h.store.db, thread.threadId)?.delegationRole).toEqual({
            id: 'custom-role',
            label: 'Custom role',
        });
        h.ok('settings.setDelegation', { settings: {} });
        on('Profile followup', held(latch()));
        await exec(parent.run, 'thread_tell', { thread: thread.threadId, message: 'Profile followup', mode: 'queue' });
        gate.release();
        await waitFor(() => !!turnOf('Profile followup'), 'profile followup');
        expect(turnOf('Profile followup')?.systemPrompt).toContain('Private role instruction');
        expect(getChat(h.store.db, thread.threadId)?.delegationRole).toEqual({
            id: 'custom-role',
            label: 'Custom role',
        });
    });

    test('a role that denies Clowdy tools leaves them out of its threads, nested threads and workers, across settings edits and a restart', async () => {
        const { h, engine, root, spawn, turnOf, exec, on, runOf } = await setup();
        const parent = await root('Deny parent', latch());
        h.ok('settings.setDelegation', {
            settings: {
                profiles: [
                    {
                        id: 'reader',
                        label: 'Reader',
                        description: 'Reads only',
                        deny: { categories: ['tasks'], tools: ['chat_tell'] },
                    },
                    { id: 'code', label: 'Code', description: 'Writes code', deny: { tools: ['worktree_name'] } },
                ],
            },
        });
        const names = (prompt: string) => turnOf(prompt)?.tools.map(tool => tool.name) ?? [];
        const gate = latch();
        const thread = await spawn(parent.run, 'Deny task', held(gate), { role: 'reader' });
        expect(names('Deny task')).not.toContain('task_get');
        expect(names('Deny task')).not.toContain('task_create');
        expect(names('Deny task')).not.toContain('chat_tell');
        expect(names('Deny task')).toContain('thread_spawn');
        expect(names('Deny task')).toContain('chat_read');
        expect(turnOf('Deny task')?.systemPrompt).toContain('Your delegated role denies these Clowdy tools');
        expect(turnOf('Deny task')?.systemPrompt).toContain('task_create');
        expect(names('Deny parent')).toContain('task_create');
        expect(names('Deny parent')).toContain('chat_tell');
        await expect(exec(thread.run(), 'task_list')).rejects.toThrow('has no task_list tool');

        // A nested thread keeps its parent's denial whatever role it has, and adds its own role's.
        const nested = await spawn(thread.run(), 'Nested code task', held(latch()), { role: 'code' });
        expect(names('Nested code task')).not.toContain('task_list');
        expect(names('Nested code task')).not.toContain('chat_tell');
        expect(names('Nested code task')).not.toContain('worktree_name');
        const plain = await spawn(thread.run(), 'Nested default task');
        expect(names('Nested default task')).not.toContain('task_list');
        expect(names('Nested default task')).toContain('chat_read');

        // Settings edits apply to new threads only: the snapshot keeps the thread restricted on its next turn.
        h.ok('settings.setDelegation', { settings: {} });
        on('Deny followup', held(latch()));
        await exec(parent.run, 'thread_tell', { thread: thread.threadId, message: 'Deny followup', mode: 'queue' });
        gate.release();
        await waitFor(() => !!turnOf('Deny followup'), 'deny followup');
        expect(names('Deny followup')).not.toContain('task_list');
        expect(names('Deny followup')).not.toContain('chat_tell');

        // The bridge serves and calls only the tools it was given, through the `clowdy` command and the MCP server alike.
        const { ToolBridge } = await import('../src/engine/acp/bridge');
        const bridge = new ToolBridge();
        const ended = new AbortController();
        const run = runOf(thread.threadId);
        const cli = bridge.register(toolsFor(toolDeps(h.daemon.services), run, 'autopilot'), ended.signal);
        const mcp = bridge.register(toolsFor(toolDeps(h.daemon.services), run, 'autopilot', 'mcp'), ended.signal);
        try {
            const call = (access: typeof cli, name: string) =>
                fetch(`${access.cli?.url ?? mcpUrl(access)}/call`, {
                    method: 'POST',
                    headers: { authorization: `Bearer ${access.cli?.auth ?? mcpToken(access)}` },
                    body: JSON.stringify({ name, arguments: {} }),
                }).then(response => response.json());
            const listed = (access: typeof cli, path: string) =>
                fetch(`${access.cli?.url ?? mcpUrl(access)}${path}`, {
                    headers: { authorization: `Bearer ${access.cli?.auth ?? mcpToken(access)}` },
                })
                    .then(response => response.json())
                    .then(body => (body as { tools: { name: string }[] }).tools.map(tool => tool.name));
            expect(await listed(cli, '/cli/tools')).not.toContain('task_list');
            expect(await listed(cli, '/cli/tools')).toContain('thread_list');
            expect(await call(cli, 'task_list')).toEqual({ isError: true, text: 'Unknown tool task_list' });
            expect(await call(cli, 'chat_tell')).toEqual({ isError: true, text: 'Unknown tool chat_tell' });
            expect(await listed(mcp, '/tools')).toEqual([]);
            expect(await call(mcp, 'task_list')).toEqual({ isError: true, text: 'Unknown tool task_list' });
            expect((await call(cli, 'thread_list')).isError).toBe(false);
        } finally {
            ended.abort();
            cli.dispose();
            mcp.dispose();
        }

        // After a restart the snapshots still hold, the nested one with both denials.
        const nestedRun = runOf(nested.threadId);
        const plainRun = runOf(plain.threadId);
        await h.stop();
        const second = await restartHarness(h, { engines: scriptEngines(engine) });
        harnesses.push(second);
        const after = (run: Run) => toolsFor(toolDeps(second.daemon.services), run, 'autopilot').map(tool => tool.name);
        expect(after(run)).not.toContain('task_list');
        expect(after(nestedRun)).not.toContain('worktree_name');
        expect(after(nestedRun)).not.toContain('chat_tell');
        expect(after(plainRun)).not.toContain('task_get');
        expect(after(parent.run)).toContain('task_get');
    });

    test("a role's Claude Code tool denial reaches only Claude Code sessions, adds up down the tree and holds across settings edits", async () => {
        const { h, root, spawn, turnOf, exec, on } = await setup();
        const parent = await root('Native parent', latch());
        h.ok('settings.setDelegation', {
            settings: {
                profiles: [
                    { id: 'reader', label: 'Reader', description: 'Reads only', deny: { claude: ['shell'] } },
                    { id: 'offline', label: 'Offline', description: 'No web', deny: { claude: ['web'] } },
                ],
            },
        });
        const gate = latch();
        const thread = await spawn(parent.run, 'Native claude task', held(gate), { role: 'reader', engine: 'claude' });
        expect(turnOf('Native claude task')?.nativeToolDeny).toEqual({
            agent: 'claude',
            tools: ['Bash', 'Monitor', 'PowerShell'],
        });
        expect(turnOf('Native claude task')?.systemPrompt).toContain(
            'Your delegated role removes these Claude Code tools from your session: Bash, Monitor, PowerShell'
        );
        expect(turnOf('Native claude task')?.systemPrompt).toContain('the `clowdy` command is not available either');
        // No Clowdy tool is denied by a Claude Code denial.
        expect(turnOf('Native claude task')?.tools.map(tool => tool.name)).toContain('task_list');
        expect(turnOf('Native parent')?.nativeToolDeny).toBeUndefined();

        // Another agent has no way to remove its own tools, so its session is not told of any and its prompt claims nothing.
        await spawn(parent.run, 'Native fake task', held(latch()), { role: 'reader' });
        expect(turnOf('Native fake task')?.nativeToolDeny).toBeUndefined();
        expect(turnOf('Native fake task')?.systemPrompt).not.toContain('Claude Code tools');

        // A nested thread keeps the shell denial and adds its role's.
        await spawn(thread.run(), 'Native nested task', held(latch()), { role: 'offline', engine: 'claude' });
        expect(turnOf('Native nested task')?.nativeToolDeny).toEqual({
            agent: 'claude',
            tools: ['Bash', 'Monitor', 'PowerShell', 'WebFetch', 'WebSearch'],
        });

        // Settings edits apply to new threads only.
        h.ok('settings.setDelegation', { settings: {} });
        on('Native followup', held(latch()));
        await exec(parent.run, 'thread_tell', { thread: thread.threadId, message: 'Native followup', mode: 'queue' });
        gate.release();
        await waitFor(() => !!turnOf('Native followup'), 'native followup');
        expect(turnOf('Native followup')?.nativeToolDeny).toEqual({
            agent: 'claude',
            tools: ['Bash', 'Monitor', 'PowerShell'],
        });
    });

    test("a role's context choice reaches only sessions of its agent, narrows down the tree and holds across settings edits", async () => {
        const { h, root, spawn, turnOf, exec, on, store } = await setup();
        const parent = await root('Context parent', latch());
        h.ok('settings.setDelegation', {
            settings: {
                profiles: [
                    {
                        id: 'lean',
                        label: 'Lean',
                        description: 'Small sessions',
                        context: { claude: { mcpServers: [] }, codex: { skillCatalog: false, mcpServers: ['a', 'b'] } },
                    },
                    {
                        id: 'skills',
                        label: 'Skills',
                        description: 'No skill list',
                        context: { claude: { skillCatalog: false }, codex: { mcpServers: ['b', 'c'] } },
                    },
                ],
            },
        });
        const gate = latch();
        const thread = await spawn(parent.run, 'Context claude task', held(gate), { role: 'lean', engine: 'claude' });
        expect(turnOf('Context claude task')?.roleContext).toEqual({ agent: 'claude', context: { mcpServers: [] } });
        expect(turnOf('Context parent')?.roleContext).toBeUndefined();

        // A choice for another agent does not reach this one.
        await spawn(parent.run, 'Context fake task', held(latch()), { role: 'lean' });
        expect(turnOf('Context fake task')?.roleContext).toBeUndefined();

        // A nested thread keeps what the role above it left out and adds its own; server selections keep only what both keep.
        const nested = await spawn(thread.run(), 'Context nested task', held(latch()), {
            role: 'skills',
            engine: 'claude',
        });
        expect(turnOf('Context nested task')?.roleContext).toEqual({
            agent: 'claude',
            context: { skillCatalog: false, mcpServers: [] },
        });
        expect(getDelegationSnapshot(store.db, nested.threadId)?.context).toEqual({
            claude: { skillCatalog: false, mcpServers: [] },
            codex: { skillCatalog: false, mcpServers: ['b'] },
        });

        // Settings edits apply to new threads only.
        h.ok('settings.setDelegation', { settings: {} });
        on('Context followup', held(latch()));
        await exec(parent.run, 'thread_tell', { thread: thread.threadId, message: 'Context followup', mode: 'queue' });
        gate.release();
        await waitFor(() => !!turnOf('Context followup'), 'context followup');
        expect(turnOf('Context followup')?.roleContext).toEqual({ agent: 'claude', context: { mcpServers: [] } });
    });

    test("a role's context policy reaches sessions of every agent, keeps legacy choices and only narrows down the tree", async () => {
        const { h, root, spawn, turnOf, store } = await setup();
        const parent = await root('Policy parent', latch());
        h.ok('settings.setDelegation', {
            settings: {
                profiles: [
                    {
                        id: 'lean',
                        label: 'Lean',
                        description: 'No optional servers',
                        contextPolicy: { mcpServers: false },
                        context: { claude: { skillCatalog: false } },
                    },
                    {
                        id: 'skills',
                        label: 'Skills',
                        description: 'No skill list',
                        contextPolicy: { skillCatalog: false },
                    },
                    { id: 'open', label: 'Open', description: 'Usual context' },
                ],
            },
        });
        const thread = await spawn(parent.run, 'Policy claude task', held(latch()), { role: 'lean', engine: 'claude' });
        expect(turnOf('Policy claude task')?.roleContext).toEqual({
            agent: 'claude',
            context: { skillCatalog: false },
            policy: { mcpServers: false },
        });
        // Any agent gets the policy: the engine applies what that agent supports and leaves the rest.
        await spawn(parent.run, 'Policy fake task', held(latch()), { role: 'lean' });
        expect(turnOf('Policy fake task')?.roleContext).toEqual({ agent: 'fake', policy: { mcpServers: false } });

        const nested = await spawn(thread.run(), 'Policy nested task', held(latch()), {
            role: 'skills',
            engine: 'claude',
        });
        expect(getDelegationSnapshot(store.db, nested.threadId)).toMatchObject({
            context: { claude: { skillCatalog: false } },
            contextPolicy: { skillCatalog: false, mcpServers: false },
        });
        // A role with no policy below one that has it does not widen what the chat above left out.
        const open = await spawn(thread.run(), 'Policy open task', held(latch()), { role: 'open', engine: 'claude' });
        expect(getDelegationSnapshot(store.db, open.threadId)?.contextPolicy).toEqual({ mcpServers: false });
    });

    test('a Claude Code tool group a snapshot names but this version does not know fails the turn instead of denying nothing', async () => {
        const { root, exec, store, runOf, turnOf } = await setup();
        const parent = await root('Unknown group parent', latch());
        setDelegationSnapshot(store.db, parent.chat.id, { id: 'reader', deny: { claude: ['teleport'] } });
        const { threadId } = await exec(parent.run, 'thread_spawn', { prompt: 'Unknown group task', engine: 'claude' });
        await waitFor(() => runOf(threadId).status === 'failed', 'the thread to fail');
        expect(runOf(threadId).error).toContain('Unknown Claude Code tool group "teleport"');
        expect(turnOf('Unknown group task')).toBeUndefined();
    });

    // The post-commit sync is the git hook's call, switched by the auto-sync setting, not something a role grants an agent.
    test('every Clowdy tool a chat gets can be denied, except asking the user, the post-commit sync and returning a worker result', async () => {
        const { h, root } = await setup();
        const parent = await root('Catalog parent', latch(), { mode: 'default' });
        const names = toolsFor(toolDeps(h.daemon.services), parent.run, 'default', 'mcp').map(tool => tool.name);
        expect(names).toContain('ask_user');
        expect(names.filter(name => !(DELEGATION_TOOLS as string[]).includes(name))).toEqual([
            'git_post_commit',
            'ask_user',
        ]);
    });

    test('a role denial rejects an unknown category or tool when it is saved', async () => {
        const { h } = await setup();
        for (const deny of [{ categories: ['shell'] }, { tools: ['Bash'] }, { tools: ['workflow_result'] }]) {
            const result = h.send('settings.setDelegation', {
                settings: { profiles: [{ id: 'x', label: 'X', description: '', deny }] },
            });
            expect(result.ok).toBe(false);
        }
    });

    test('removed built-in roles are not advertised or selectable', async () => {
        const { h, root, project } = await setup();
        const parent = await root('Role parent', latch());
        const threads = h.daemon.services.threads;
        h.ok('settings.setDelegation', { settings: { removedBuiltinRoles: ['review', 'advisor'] } });
        expect(threads.roleCatalog().map(role => role.id)).not.toContain('review');
        expect(threads.roleCatalog().map(role => role.id)).not.toContain('advisor');
        expect(() =>
            threads.resolveSelection(parent.run, getProject(h.store.db, project.id)!, { role: 'review' })
        ).toThrow('Unknown delegation role');
        h.ok('settings.setDelegation', { settings: { removedBuiltinRoles: [] } });
        expect(
            threads.resolveSelection(parent.run, getProject(h.store.db, project.id)!, { role: 'advisor' })
                .delegationRole
        ).toEqual({ id: 'advisor', label: 'Advisor' });
    });

    test('an unreadable delegation row leaves the built-in role catalog instead of failing', async () => {
        const { h } = await setup();
        h.store.db
            .query(
                "INSERT INTO app_settings (key, value) VALUES ('delegation', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
            )
            .run('{"profiles":"bad"}');
        expect(h.daemon.services.threads.roleCatalog().map(role => role.id)).toEqual([
            'default',
            'research',
            'code',
            'review',
            'advisor',
            'qa',
            'design',
        ]);
    });

    test('explicit engine and model override an unavailable role choice', async () => {
        const { h, root, spawn } = await setup();
        const parent = await root('Override parent', latch(), { model: 'big', effort: 'high' });
        h.ok('settings.setDelegation', {
            settings: {
                preferParentProvider: true,
                research: [{ kind: 'model', engine: 'fake', model: 'gone', effort: 'low' }],
            },
        });
        const thread = await spawn(parent.run, 'Override task', held(latch()), {
            role: 'research',
            engine: 'claude',
            model: 'opus',
            effort: 'high',
        });
        expect(thread.run()).toMatchObject({ engine: 'claude', model: 'opus', effort: 'high' });
    });

    test('persists strict configured model selection until the model changes', async () => {
        const { h, engine, root, spawn } = await setup();
        const parent = await root('Persist parent', latch());
        h.ok('settings.setDelegation', {
            settings: { default: [{ kind: 'model', engine: 'claude', model: 'sonnet' }] },
        });
        const thread = await spawn(parent.run, 'Persist task');
        const runId = thread.run().id;
        expect(getRunWork(h.store.db, runId).strictModel).toBe(true);
        await h.stop();
        const second = await restartHarness(h, { engines: scriptEngines(engine) });
        harnesses.push(second);
        expect(getRunWork(second.store.db, runId).strictModel).toBe(true);
        second.ok('chat.setModel', { chatId: thread.threadId, effort: 'high' });
        expect(getRunWork(second.store.db, runId).strictModel).toBe(true);
        second.ok('chat.setModel', { chatId: thread.threadId, model: 'opus' });
        expect(getRunWork(second.store.db, runId).strictModel).toBeUndefined();
    });

    test('does not replace an unavailable configured provider', async () => {
        const { h, root, exec } = await setup();
        const parent = await root('Unavailable parent', latch());
        h.ok('settings.setDelegation', { settings: { default: [{ kind: 'model', engine: 'missing', model: 'x' }] } });
        await expect(exec(parent.run, 'thread_spawn', { prompt: 'Work' })).rejects.toThrow();
    });

    test("makes a chat below the caller's whose first message comes from the caller, and starts it on the caller's agent, model and level, in autopilot whatever the caller's mode", async () => {
        const { h, chatOf, runOf, bodies, exec, turnOf, root, spawn } = await setup();
        const parent = await root('Plan the release', latch(), { model: 'big', effort: 'high', mode: 'default' });
        const thread = await spawn(parent.run, 'Look into the cache\nand report what you find');

        expect(thread).toEqual({
            threadId: expect.stringMatching(/^cht_/),
            title: 'Look into the cache',
            state: 'working',
            note: expect.stringContaining('Do not poll'),
            run: expect.any(Function),
        });
        expect(chatOf(thread.threadId)).toMatchObject({
            parentChatId: parent.chat.id,
            projectId: parent.chat.projectId,
            title: 'Look into the cache',
            mode: 'autopilot',
            engine: 'fake',
            model: 'big',
            effort: 'high',
        });

        const run = thread.run();

        // Its own root run, not a child of the caller's.
        expect(run).toMatchObject({
            chatId: thread.threadId,
            rootRunId: run.id,
            role: 'orchestrator',
            engine: 'fake',
            model: 'big',
            effort: 'high',
        });
        expect(run.parentRunId).toBeUndefined();
        expect(bodies(run.id)[0]).toEqual({
            kind: 'user',
            text: 'Look into the cache\nand report what you find',
            from: fromChat(parent.chat),
        });
        expect(turnOf('and report what you find')).toMatchObject({
            prompt: withAttribution(
                '<clowdy-instruction>Follow clowdy:orchestrate.</clowdy-instruction>\n\nLook into the cache\nand report what you find'
            ),
            model: 'big',
            effort: 'high',
        });
        await waitFor(() => runOf(thread.threadId).status === 'running', 'the thread to run');

        // The parent's chat is not touched: no item, no queue.
        expect(chatOf(parent.chat.id).queue).toBeUndefined();
        expect(bodies(parent.run.id).filter(body => body.kind === 'user')).toHaveLength(1);

        // A title is the chat's own; a model of its own leaves the caller's level behind.
        const named = await spawn(parent.run, 'Audit the logs', says('Audited'), {
            title: 'Log audit',
            model: 'small',
        });

        await waitFor(() => named.run().status === 'succeeded', 'the named thread to finish');
        expect(chatOf(named.threadId)).toMatchObject({ title: 'Log audit', mode: 'autopilot', model: 'small' });
        expect(named.run()).toMatchObject({ model: 'small' });
        expect(named.run().effort).toBeUndefined();
        expect(h.run(parent.run.id).status).toBe('running');
    });

    test('a thread is told nothing of asking and has no tool to ask the person, whatever its chat is stored as', async () => {
        const { h, root, spawn, on, turnOf } = await setup();
        const parent = await root('Settle the plan', latch(), { mode: 'default' });
        const thread = await spawn(parent.run, 'Check the cache', says('Checked'));
        const toolsOf = (ending: string) => turnOf(ending)?.tools?.map(tool => tool.name);

        await waitFor(() => thread.run().status === 'succeeded', 'the thread to finish');
        // A thread made before threads were always autopilot may be stored as default.
        h.ok('chat.setMode', { chatId: thread.threadId, mode: 'default' });
        on('Go on', says('Going on'));
        h.ok('chat.send', { chatId: thread.threadId, text: 'Go on' });
        await waitFor(() => turnOf('Go on'), 'the thread to take the message');

        expect(toolsOf('Settle the plan')).toContain('ask_user');
        expect(framed(turnOf('Settle the plan')?.systemPrompt)).toContain('ask_user');

        for (const ending of ['Check the cache', 'Go on']) {
            expect(toolsOf(ending)).not.toContain('ask_user');
            expect(framed(turnOf(ending)?.systemPrompt)).not.toContain('ask_user');
            expect(framed(turnOf(ending)?.systemPrompt)).not.toContain('assumption');
        }
    });

    test('applies a mode changed while the orchestrator works from its next turn', async () => {
        const { h, root, on, turnOf, runOf, chatOf } = await setup();
        const gate = latch();
        const parent = await root('Settle the plan', gate, { mode: 'default' });
        const toolsOf = (ending: string) => turnOf(ending)?.tools?.map(tool => tool.name);

        expect(h.ok('chat.setMode', { chatId: parent.chat.id, mode: 'autopilot' }).chat.mode).toBe('autopilot');
        expect(chatOf(parent.chat.id).mode).toBe('autopilot');

        gate.release();
        await waitFor(() => runOf(parent.chat.id).status === 'succeeded', 'the first turn to finish');
        on('Go on', says('Going on'));
        h.ok('chat.send', { chatId: parent.chat.id, text: 'Go on' });
        await waitFor(() => turnOf('Go on'), 'the next turn to start');

        expect(toolsOf('Settle the plan')).toContain('ask_user');
        expect(framed(turnOf('Settle the plan')?.systemPrompt)).toContain('ask_user');
        expect(toolsOf('Go on')).not.toContain('ask_user');
        expect(framed(turnOf('Go on')?.systemPrompt)).not.toContain('ask_user');
        expect(framed(turnOf('Go on')?.systemPrompt)).toContain('assumption');
    });

    test("works in the folder of its parent's chat, and the run's own cwd still wins", async () => {
        const { h, engine, chatOf, on, turnOf, spawn } = await setup();
        const parentDir = tempDir('clowdy-thread-folders');

        for (const name of ['web', 'api']) {
            mkdirSync(join(parentDir, name));
        }

        const { project } = h.ok('project.add', {
            name: 'Shop',
            folders: ['web', 'api'].map(name => join(parentDir, name)),
        });
        const [web, api] = project.folders as { id: string; path: string }[];
        const inApi = h.ok('chat.create', { projectId: project.id, folderId: api.id }).chat as Chat;
        const inMain = h.ok('chat.create', { projectId: project.id }).chat as Chat;
        const runOfChat = (chatId: string) => h.run(chatOf(chatId).orchestratorRunId as string);

        for (const [chat, text] of [
            [inApi, 'Plan in the api'],
            [inMain, 'Plan in the web'],
        ] as const) {
            on(text, held(latch()));
            h.ok('chat.send', { chatId: chat.id, text });
            await waitFor(() => turnOf(text), `the turn on "${text}" to start`);
        }

        const threadOfApi = await spawn(runOfChat(inApi.id), 'Look into the api');
        const threadOfMain = await spawn(runOfChat(inMain.id), 'Look into the web');
        const elsewhere = tempDir('clowdy-thread-own');
        const own = await spawn(runOfChat(inApi.id), 'Look elsewhere', held(latch()), { cwd: elsewhere });

        expect(chatOf(threadOfApi.threadId).folderId).toBe(api.id);
        expect(chatOf(threadOfMain.threadId)).not.toHaveProperty('folderId');
        expect(chatOf(own.threadId).folderId).toBe(api.id);
        expect(turnOf('Look into the api')?.cwd).toBe(api.path);
        expect(turnOf('Look into the web')?.cwd).toBe(web.path);
        expect(turnOf('Look elsewhere')?.cwd).toBe(elsewhere);
        expect(engine.turns).toHaveLength(5);
    });

    test('works in the folder it names, and refuses a folder that is not an absolute existing one, the fake engine and an unknown one, leaving nothing behind', async () => {
        const { store, exec, root, spawn } = await setup();
        const parent = await root('Plan the release', latch());
        const folder = tempDir('clowdy-thread-cwd');
        const thread = await spawn(parent.run, 'Work over there', held(latch()), { cwd: folder });

        expect(getRunWork(store.db, thread.run().id).cwd).toBe(folder);
        await waitFor(() => thread.run().status === 'running', 'the thread to run');

        await expect(exec(parent.run, 'thread_spawn', { prompt: 'Nope', cwd: 'relative/path' })).rejects.toThrow(
            'cwd must be the absolute path of an existing folder: relative/path'
        );
        await expect(
            exec(parent.run, 'thread_spawn', { prompt: 'Nope', cwd: join(folder, 'missing') })
        ).rejects.toThrow(/absolute path of an existing folder/);
        await expect(exec(parent.run, 'thread_spawn', { prompt: 'Nope', engine: 'fake' })).rejects.toThrow(
            /fake engine is not available to agents/
        );
        await expect(exec(parent.run, 'thread_spawn', { prompt: 'Nope', engine: 'nobody' })).rejects.toThrow(
            /not available in this daemon/
        );
        await expect(exec(parent.run, 'thread_spawn', {})).rejects.toThrow(/Invalid input for thread_spawn/);

        expect(
            (await exec(parent.run, 'thread_list')).threads.map((entry: { threadId: string }) => entry.threadId)
        ).toEqual([thread.threadId]);
    });

    test("assigns the thread's run to its tasks and links its chat, refuses a task another run works on, and lets a chat started from a task hand it on", async () => {
        const { h, store, chatOf, exec, root, spawn, running, on } = await setup();
        const parent = await root('Plan the release', latch());
        const { task: a } = await exec(parent.run, 'task_create', { title: 'A' });
        const { task: b } = await exec(parent.run, 'task_create', { title: 'B', dependsOn: [a.key] });
        const first = await spawn(parent.run, 'Do A', held(latch()), { tasks: [a.key] });

        expect(
            store.db
                .query("SELECT run_id, relation FROM run_task_links WHERE task_id = ? AND relation = 'assigned'")
                .all(a.id)
        ).toEqual([{ run_id: first.run().id, relation: 'assigned' }]);
        expect(
            store.db.query('SELECT chat_id FROM chat_task_links WHERE task_id = ? ORDER BY rowid').all(a.id)
        ).toContainEqual({ chat_id: first.threadId });
        await waitFor(() => first.run().status === 'running', 'the thread on A to run');
        expect((await exec(parent.run, 'task_get', { taskId: a.key })).task.category).toBe('todo');

        // A second thread on the same task would do the work twice.
        const twice = exec(parent.run, 'thread_spawn', { prompt: 'Do A again', tasks: [a.key] });

        await expect(twice).rejects.toMatchObject({
            code: 'already_running',
            message: expect.stringContaining(`Task ${a.key} already has an active run`),
        });

        // The thread starts even while its prerequisite is unfinished.
        on('Do B', held(latch()));
        const waiting = await exec(parent.run, 'thread_spawn', { prompt: 'Do B', tasks: [b.key] });

        expect(waiting.state).toBe('working');
        await waitFor(
            () => h.run(chatOf(waiting.threadId).orchestratorRunId as string).status === 'running',
            'the dependent thread to run'
        );

        // The run of a chat started from a task may give the task to a thread of its own; then the thread has it.
        const { task: c } = await exec(parent.run, 'task_create', { title: 'C' });

        const bound = boundNote({ key: c.key } as Task);

        on(bound, held(latch()));

        const started = h.ok('task.start', { taskId: c.id });

        await running(started.chatId, bound);

        const handed = await spawn(h.run(started.runId), 'Do C', held(latch()), { tasks: [c.key] });

        expect(handed.state).toBe('working');
        await expect(
            exec(h.run(started.runId), 'thread_spawn', { prompt: 'Do C twice', tasks: [c.key] })
        ).rejects.toMatchObject({ code: 'already_running' });
    });
});

describe('thread_spawn on an archived task', () => {
    test('refuses the task, says to restore it first, opens no thread, and takes it once it is restored', async () => {
        const { h, exec, root, spawn } = await setup();
        const parent = await root('Plan the release', latch());
        const { task } = await exec(parent.run, 'task_create', { title: 'Finished', status: 'done' });

        await exec(parent.run, 'task_archive', { taskId: [task.key] });
        await expect(
            exec(parent.run, 'thread_spawn', { prompt: 'Do it again', tasks: [task.key] })
        ).rejects.toMatchObject({ code: 'invalid', message: `Task ${task.key} is archived: restore it first` });
        expect((await exec(parent.run, 'thread_list')).threads).toEqual([]);

        h.ok('task.unarchive', { taskId: task.id });

        const thread = await spawn(parent.run, 'Do it again', held(latch()), { tasks: [task.key] });

        expect(thread.state).toBe('working');
    });
});

describe('thread_tell', () => {
    test('steers a busy thread, queues for its next turn, starts a turn of one at rest, and marks every message with its sender', async () => {
        const { engine, chatOf, bodies, exec, running, root, spawn } = await setup();
        const parent = await root('Plan the release', latch());
        const gate = latch();
        const thread = await spawn(parent.run, 'Fix the header', held(gate));
        const users = () => bodies(thread.run().id).filter(body => body.kind === 'user');

        await running(thread.threadId, 'Fix the header');
        engine.steerAnswer = () => true;

        // Steer, the default: the running turn takes it, and the stream shows it where the agent got it.
        expect(
            await exec(parent.run, 'thread_tell', { thread: thread.threadId, message: 'Also check the footer' })
        ).toEqual({ delivery: 'queued' });
        await waitFor(() => users().length === 2, 'the steer to reach the stream');
        expect(engine.steered).toEqual([told(parent.chat, 'Also check the footer')]);
        expect(users()[1]).toEqual({ kind: 'user', text: 'Also check the footer', from: fromChat(parent.chat) });
        expect(chatOf(thread.threadId).queue).toBeUndefined();

        // Queue: it waits in the thread's queue with its sender, and is the next turn.
        expect(
            await exec(parent.run, 'thread_tell', {
                thread: thread.threadId,
                message: 'Then the header',
                mode: 'queue',
            })
        ).toEqual({ delivery: 'queued' });
        expect(chatOf(thread.threadId).queue).toEqual([
            {
                id: expect.stringMatching(/^que_/),
                mode: 'queue',
                text: 'Then the header',
                content: told(parent.chat, 'Then the header'),
                from: fromChat(parent.chat),
                createdAt: expect.any(Number),
            },
        ]);
        gate.release();
        await waitFor(
            () => engine.turns.some(turn => messageOf(turn.prompt) === told(parent.chat, 'Then the header')),
            'the queued turn'
        );
        await waitFor(() => thread.run().status === 'succeeded', 'the thread to rest');
        expect(users()[2]).toEqual({ kind: 'user', text: 'Then the header', from: fromChat(parent.chat) });

        // At rest: a turn starts on it at once.
        expect(await exec(parent.run, 'thread_tell', { thread: thread.threadId, message: 'One more thing' })).toEqual({
            delivery: 'started',
        });
        await waitFor(
            () => engine.turns.some(turn => messageOf(turn.prompt) === told(parent.chat, 'One more thing')),
            'the turn at rest'
        );
        expect(users()[3]).toEqual({ kind: 'user', text: 'One more thing', from: fromChat(parent.chat) });
    });

    test('reaches the parent and a sibling, and refuses a chat outside the tree, the caller itself, an archived chat, and a stopped caller', async () => {
        const { h, project, chatOf, exec, root, spawn } = await setup();
        const parent = await root('Plan the release', latch());
        const first = await spawn(parent.run, 'First job', held(latch()));
        const second = await spawn(parent.run, 'Second job', held(latch()));

        await waitFor(
            () => first.run().status === 'running' && second.run().status === 'running',
            'both threads to run'
        );

        // Up to the busy parent: it waits in the parent's queue, from the thread.
        expect(
            await exec(first.run(), 'thread_tell', { thread: parent.chat.id, message: 'Found a bug', mode: 'queue' })
        ).toEqual({ delivery: 'queued' });
        expect(chatOf(parent.chat.id).queue?.[0]).toMatchObject({
            text: 'Found a bug',
            content: told(chatOf(first.threadId), 'Found a bug'),
            from: fromChat(chatOf(first.threadId)),
        });

        // Across to a sibling.
        expect(
            await exec(first.run(), 'thread_tell', {
                thread: second.threadId,
                message: 'Use the new API',
                mode: 'queue',
            })
        ).toEqual({ delivery: 'queued' });
        expect(chatOf(second.threadId).queue?.[0]).toMatchObject({
            text: 'Use the new API',
            from: fromChat(chatOf(first.threadId)),
        });

        const { chat: stranger } = h.ok('chat.create', { projectId: project.id, title: 'Somebody else' });

        await expect(exec(first.run(), 'thread_tell', { thread: stranger.id, message: 'Hi' })).rejects.toThrow(
            `Chat ${stranger.id} is not in your thread tree`
        );
        await expect(exec(first.run(), 'thread_tell', { thread: first.threadId, message: 'Hi' })).rejects.toThrow(
            'That is your own chat'
        );
        await expect(exec(first.run(), 'thread_tell', { thread: 'cht_nope', message: 'Hi' })).rejects.toThrow(
            'Thread cht_nope does not exist'
        );

        // An archived thread takes no messages from threads.
        const done = await spawn(parent.run, 'Short job', says('Short answer'));

        await waitFor(() => done.run().status === 'succeeded', 'the short thread to finish');
        h.ok('chat.setArchived', { chatId: done.threadId, archived: true });
        await expect(exec(parent.run, 'thread_tell', { thread: done.threadId, message: 'Hi' })).rejects.toThrow(
            /is archived and takes no messages from threads/
        );
        expect(chatOf(done.threadId).archivedAt).toBeGreaterThan(0);

        // A stopped orchestrator whose session still makes a call starts nothing.
        h.ok('run.cancel', { runId: second.run().id });
        await expect(exec(second.run(), 'thread_tell', { thread: parent.chat.id, message: 'Late' })).rejects.toThrow(
            /is cancelled and cannot start threads or message them/
        );
        // The short thread's notice may wait there too; of the threads' messages only the first did.
        expect(chatOf(parent.chat.id).queue?.filter(item => item.from?.kind === 'thread')).toHaveLength(1);
    });
});

describe('thread_stop', () => {
    test("stops a thread below the caller as the person's Stop does, holds its queue, leaves its own threads going, and refuses one that is not below", async () => {
        const { chatOf, exec, root, spawn } = await setup();
        const parent = await root('Plan the release', latch());
        const child = await spawn(parent.run, 'Child job', held(latch()));

        await waitFor(() => child.run().status === 'running', 'the child to run');

        const grandchild = await spawn(child.run(), 'Grandchild job', held(latch()));

        await waitFor(() => grandchild.run().status === 'running', 'the grandchild to run');
        await exec(parent.run, 'thread_tell', { thread: child.threadId, message: 'Waiting message', mode: 'queue' });

        // Neither a chat above the caller nor the caller itself is below it.
        await expect(exec(grandchild.run(), 'thread_stop', { thread: child.threadId })).rejects.toThrow(
            /is not below you/
        );
        await expect(exec(child.run(), 'thread_stop', { thread: child.threadId })).rejects.toThrow(/is not below you/);

        expect(await exec(parent.run, 'thread_stop', { thread: child.threadId })).toEqual({
            stopped: true,
            state: 'stopped',
        });
        await waitFor(() => child.run().status === 'cancelled', 'the child to stop');
        expect(child.run().statusReason).toBe('Stopped by Plan the release');
        expect(chatOf(child.threadId)).toMatchObject({
            queuePaused: 'stopped',
            queue: [expect.objectContaining({ text: 'Waiting message' })],
        });

        // Its thread goes on; the caller can stop that one too, and a thread whose work is over is left as it is.
        expect(grandchild.run().status).toBe('running');
        expect(await exec(parent.run, 'thread_stop', { thread: child.threadId })).toEqual({
            stopped: false,
            state: 'stopped',
        });
        expect(await exec(parent.run, 'thread_stop', { thread: grandchild.threadId })).toEqual({
            stopped: true,
            state: 'stopped',
        });
        await waitFor(() => grandchild.run().status === 'cancelled', 'the grandchild to stop');
    });

    test('stops a thread with an unfinished dependency, and leaves one that has no run yet', async () => {
        const { h, store, project, chatOf, exec, root, on } = await setup();
        const parent = await root('Plan the release', latch());
        const { task: a } = await exec(parent.run, 'task_create', { title: 'A' });
        const { task: b } = await exec(parent.run, 'task_create', { title: 'B', dependsOn: [a.key] });
        on('Do B', held(latch()));
        const waiting = await exec(parent.run, 'thread_spawn', { prompt: 'Do B', tasks: [b.key] });
        const run = () => h.run(chatOf(waiting.threadId).orchestratorRunId as string);

        await waitFor(() => run().status === 'running', 'the dependent thread to run');
        expect(await exec(parent.run, 'thread_stop', { thread: waiting.threadId })).toEqual({
            stopped: true,
            state: 'stopped',
        });
        expect(run()).toMatchObject({ status: 'cancelled', statusReason: 'Stopped by Plan the release' });

        const fresh = createChat(store, {
            projectId: project.id,
            title: 'Not started yet',
            parentChatId: parent.chat.id,
        });

        expect(await exec(parent.run, 'thread_stop', { thread: fresh.id })).toEqual({ stopped: false, state: 'new' });
    });
});

describe('thread_archive', () => {
    test('archives a finished or stopped thread with its descendants, refuses active or non-descendant threads, and drops pending notices', async () => {
        const { h, chatOf, exec, noticesTo, on, root, runOf, spawn } = await setup();
        const parentGate = latch();
        const parent = await root('Plan the release', parentGate);
        const childGate = latch();
        const child = await spawn(parent.run, 'Child job', held(childGate));

        await waitFor(() => child.run().status === 'running', 'the child to run');

        const grandchildGate = latch();
        const grandchild = await spawn(child.run(), 'Grandchild job', held(grandchildGate));

        await waitFor(() => grandchild.run().status === 'running', 'the grandchild to run');

        await expect(exec(grandchild.run(), 'thread_archive', { thread: child.threadId })).rejects.toThrow(
            /is not below you/
        );
        await expect(exec(child.run(), 'thread_archive', { thread: child.threadId })).rejects.toThrow(
            /is not below you/
        );
        await expect(exec(parent.run, 'thread_archive', { thread: child.threadId })).rejects.toThrow(/still working/);

        childGate.release();
        await waitFor(() => child.run().status === 'succeeded', 'the child to finish');
        await expect(exec(parent.run, 'thread_archive', { thread: child.threadId })).rejects.toThrow(/still working/);

        // Wait until child's completion notice is either pending in thread_notices or queued on parent.
        await waitFor(
            () =>
                h.store.db
                    .query('SELECT 1 FROM thread_notices WHERE parent_chat_id = ? AND thread_id = ?')
                    .get(parent.chat.id, child.threadId) !== null ||
                Boolean(
                    chatOf(parent.chat.id).queue?.some(
                        item =>
                            item.from?.kind === 'threadNotice' &&
                            item.from.threads.some(notice => notice.chatId === child.threadId)
                    )
                ),
            'child notice to be recorded'
        );

        grandchildGate.release();
        await waitFor(() => grandchild.run().status === 'succeeded', 'the grandchild to finish');

        expect(await exec(parent.run, 'thread_archive', { thread: child.threadId })).toEqual({
            threadId: child.threadId,
            title: child.title,
            archived: true,
        });
        expect(chatOf(child.threadId).archivedAt).toBeDefined();
        expect(chatOf(grandchild.threadId).archivedAt).toBeDefined();
        expect(
            h.store.db
                .query('SELECT 1 FROM thread_notices WHERE parent_chat_id = ? AND thread_id = ?')
                .get(parent.chat.id, child.threadId)
        ).toBeNull();
        expect(
            chatOf(parent.chat.id).queue?.some(
                item =>
                    item.from?.kind === 'threadNotice' &&
                    item.from.threads.some(notice => notice.chatId === child.threadId)
            ) ?? false
        ).toBe(false);
        expect(await exec(parent.run, 'thread_archive', { thread: child.threadId })).toEqual({
            threadId: child.threadId,
            title: child.title,
            archived: true,
        });

        // If a descendant is restored and running while the parent thread is already archived, archiving again still refuses.
        h.ok('chat.setArchived', { chatId: grandchild.threadId, archived: false });
        const resumeGate = latch();
        on('Resume', held(resumeGate));
        await exec(parent.run, 'thread_tell', { thread: grandchild.threadId, message: 'Resume' });
        await waitFor(() => grandchild.run().status === 'running', 'restored grandchild to run');
        await expect(exec(parent.run, 'thread_archive', { thread: child.threadId })).rejects.toThrow(/still working/);
        resumeGate.release();
        await waitFor(() => grandchild.run().status === 'succeeded', 'restored grandchild to finish');
        expect(await exec(parent.run, 'thread_archive', { thread: child.threadId })).toEqual({
            threadId: child.threadId,
            title: child.title,
            archived: true,
        });
        expect(chatOf(grandchild.threadId).archivedAt).toBeDefined();

        parentGate.release();
        await waitFor(() => runOf(parent.chat.id).status === 'succeeded', 'parent to settle');
        expect(noticesTo(parent.chat.id)).toEqual([]);
    });
});

describe('thread_output and thread_log', () => {
    test("output is the latest turn's complete final answer; a failed thread says why; background work it keeps open is listed", async () => {
        const { h, engine, exec, root, spawn, on } = await setup();
        const parent = await root('Plan the release', latch());
        const answered = await spawn(
            parent.run,
            'Check the cache',
            says(`First I looked around. ${'Still looking. '.repeat(300)}`, 'The cache is fine.')
        );

        // Its final answer, whole: what it said on the way, however long, is not part of it.
        await waitFor(() => answered.run().status === 'succeeded', 'the thread to answer');
        expect(await exec(parent.run, 'thread_output', { thread: answered.threadId })).toEqual({
            threadId: answered.threadId,
            title: 'Check the cache',
            state: 'idle',
            text: 'The cache is fine.',
            open: [],
        });

        // Only what the latest turn said.
        on('And the database?', says('The database is fine too.'));
        await exec(parent.run, 'thread_tell', { thread: answered.threadId, message: 'And the database?' });
        await waitFor(
            () =>
                engine.turns.some(turn => messageOf(turn.prompt).endsWith('And the database?')) &&
                answered.run().status === 'succeeded',
            'the second answer'
        );
        expect((await exec(parent.run, 'thread_output', { thread: answered.threadId })).text).toBe(
            'The database is fine too.'
        );

        const report = `${'x'.repeat(4000)}😀${'y'.repeat(1000)}`;
        const long = await spawn(parent.run, 'Write a lot', says(report));

        await waitFor(() => long.run().status === 'succeeded', 'the long answer');
        expect((await exec(parent.run, 'thread_output', { thread: long.threadId })).text).toBe(report);

        const failed = await spawn(parent.run, 'Fall over', async function* ({ number }) {
            yield { type: 'session', sessionId: `s-${number}` };
            yield { type: 'error', message: 'The agent fell over' };
        });

        await waitFor(() => failed.run().status === 'failed', 'the thread to fail');
        expect(await exec(parent.run, 'thread_output', { thread: failed.threadId })).toMatchObject({
            state: 'failed',
            text: null,
            error: 'The agent fell over',
        });

        // A session that keeps background work open: idle, and its work is listed.
        engine.sendAnswer = () => true;

        const lingering = await spawn(parent.run, 'Start the build', async function* (turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            yield { type: 'text', delta: 'Started the build', done: true };
            yield { type: 'background', items: [{ id: 'bg-1', kind: 'command', title: 'bun run build' }] };
            yield { type: 'done', result: 'Started the build' };
            await turn.hold(latch());
        });

        await waitFor(() => lingering.run().status === 'waiting_background', 'the thread to wait for its build');
        expect(await exec(parent.run, 'thread_output', { thread: lingering.threadId })).toMatchObject({
            state: 'idle',
            reason: 'Waiting for background work',
            text: 'Started the build',
            open: ['bun run build'],
        });
        expect(
            (await exec(parent.run, 'thread_list')).threads.find(
                (entry: { threadId: string }) => entry.threadId === lingering.threadId
            )
        ).toMatchObject({ state: 'idle', open: ['bun run build'] });

        // Its agent asks for permission in a turn it starts by itself while the session waits for the build: the run keeps its status, and the thread reads as asking,
        // with the reason that says so and the build still listed. Once the request is gone it is idle again.
        const withdraw = new AbortController();
        const asked = h.daemon.services.runs.askApproval(
            lingering.run().id,
            {
                toolCallId: 'call-ls',
                title: 'Run ls',
                subject: { kind: 'command', command: 'ls' },
                decisions: ['allow_once', 'reject'],
                key: 'command:ls',
            },
            withdraw.signal
        );

        expect(lingering.run().status).toBe('waiting_background');
        expect(await exec(parent.run, 'thread_output', { thread: lingering.threadId })).toMatchObject({
            state: 'asking',
            reason: 'Waiting for you',
            open: ['bun run build'],
        });
        expect(
            (await exec(parent.run, 'thread_list')).threads.find(
                (entry: { threadId: string }) => entry.threadId === lingering.threadId
            )
        ).toMatchObject({ state: 'asking', open: ['bun run build'] });
        withdraw.abort();
        expect(await asked).toBeUndefined();
        expect(await exec(parent.run, 'thread_output', { thread: lingering.threadId })).toMatchObject({
            state: 'idle',
            reason: 'Waiting for background work',
            open: ['bun run build'],
        });
    });

    test('log shows the last lines with their numbers and who wrote each message', async () => {
        const { h, exec, root, spawn, on } = await setup();
        const parent = await root('Plan the release', latch());
        const thread = await spawn(parent.run, 'Check the tasks', async function* (turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            yield* turn.call('task_list');
            yield { type: 'text', delta: 'All clear\nnothing to do', done: true };
            yield { type: 'done', result: 'All clear' };
        });

        await waitFor(() => thread.run().status === 'succeeded', 'the thread to answer');
        on('Person here', says('Hello'));
        h.ok('chat.send', { chatId: thread.threadId, text: 'Person here' });
        await waitFor(
            () => thread.run().status === 'succeeded' && h.run(thread.run().id).result === 'Hello',
            'the answer to the person'
        );

        const { lines } = await exec(parent.run, 'thread_log', { thread: thread.threadId });

        expect(lines).toEqual([
            `#1 thread "Plan the release" (${parent.chat.id}): Check the tasks`,
            '#2 tool task_list (done)',
            '#3 assistant: All clear nothing to do',
            '#4 person: Person here',
            '#5 assistant: Hello',
        ]);
        expect(await exec(parent.run, 'thread_log', { thread: thread.threadId, limit: 2 })).toEqual({
            threadId: thread.threadId,
            title: 'Check the tasks',
            state: 'idle',
            lines: lines.slice(3),
        });
        await expect(exec(parent.run, 'thread_log', { thread: thread.threadId, limit: 101 })).rejects.toThrow(
            /Invalid input for thread_log/
        );

        // The thread reads its parent's log too: any chat of the tree.
        expect((await exec(thread.run(), 'thread_log', { thread: parent.chat.id })).lines[0]).toBe(
            '#1 person: Plan the release'
        );
    });
});

describe('thread_log and reasoning', () => {
    test('leaves out what the thread thought, and the limit counts the lines it shows', async () => {
        const { exec, root, spawn } = await setup();
        const parent = await root('Plan the release', latch());
        const thought = (text: string): EngineEvent[] => [
            { type: 'thought', delta: text, done: false },
            { type: 'thought', delta: '', done: true },
        ];
        const thread = await spawn(parent.run, 'Check the tasks', async function* (turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            yield* thought('Let me look at the tasks first.');
            yield* turn.call('task_list');
            yield* thought('Nothing to do.');
            yield* thought('Really nothing.');
            yield { type: 'text', delta: 'All clear', done: true };
            yield { type: 'done', result: 'All clear' };
        });

        await waitFor(() => thread.run().status === 'succeeded', 'the thread to answer');

        const { lines } = await exec(parent.run, 'thread_log', { thread: thread.threadId });

        // Items 2, 4 and 5 are thoughts: the numbers keep their place in the stream.
        expect(lines).toEqual([
            `#1 thread "Plan the release" (${parent.chat.id}): Check the tasks`,
            '#3 tool task_list (done)',
            '#6 assistant: All clear',
        ]);
        // The two lines of the rest, though the last two items of the stream are a thought and a message.
        expect((await exec(parent.run, 'thread_log', { thread: thread.threadId, limit: 2 })).lines).toEqual(
            lines.slice(1)
        );
    });
});

describe('thread_list', () => {
    test("lists the caller's own threads, or every chat below it with its depth and parent", async () => {
        const { exec, root, spawn } = await setup();
        const parent = await root('Plan the release', latch());
        const a = await spawn(parent.run, 'Job A', held(latch()));
        const b = await spawn(parent.run, 'Job B', says('B is done'), { model: 'small' });

        await waitFor(() => a.run().status === 'running' && b.run().status === 'succeeded', 'A to run and B to finish');

        const a1 = await spawn(a.run(), 'Job A1', held(latch()));
        const own = (await exec(parent.run, 'thread_list')).threads;

        expect(own).toEqual([
            {
                threadId: a.threadId,
                title: 'Job A',
                parent: parent.chat.id,
                state: 'working',
                engine: 'fake',
                open: [],
                updatedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
            },
            {
                threadId: b.threadId,
                title: 'Job B',
                parent: parent.chat.id,
                state: 'idle',
                engine: 'fake',
                model: 'small',
                open: [],
                updatedAt: expect.any(String),
            },
        ]);

        const all = (await exec(parent.run, 'thread_list', { all: true })).threads;

        expect(
            all.map((entry: { threadId: string; depth: number; parent: string }) => [
                entry.threadId,
                entry.depth,
                entry.parent,
            ])
        ).toEqual([
            [a.threadId, 1, parent.chat.id],
            [b.threadId, 1, parent.chat.id],
            [a1.threadId, 2, a.threadId],
        ]);
        expect(
            (await exec(a.run(), 'thread_list')).threads.map((entry: { threadId: string }) => entry.threadId)
        ).toEqual([a1.threadId]);
        expect((await exec(a1.run(), 'thread_list', { all: true })).threads).toEqual([]);
    });
});

describe('thread limits', () => {
    test('workflow concurrency persists independently of thread limits after restart', async () => {
        const { h, engine } = await setup({ workflowMaxConcurrentAgents: 12 });
        expect((await (await h.fetch('/v1/snapshot')).json()).workflowMaxConcurrentAgents).toBe(12);
        h.ok('settings.setWorkflowConcurrency', { value: 4 });
        h.ok('settings.setThreadLimit', { key: 'maxThreads', value: 50 });
        await h.stop();
        const restarted = await restartHarness(h, { engines: scriptEngines(engine) });
        harnesses.push(restarted);
        expect(await (await restarted.fetch('/v1/snapshot')).json()).toMatchObject({
            workflowMaxConcurrentAgents: 4,
            threadLimits: { maxThreads: 50 },
        });
    });

    test('snapshot keeps each configured limit and role independently after restart', async () => {
        const { h, engine } = await setup({ maxActiveThreads: 12, maxThreads: 120 });
        h.ok('settings.setThreadLimit', { key: 'maxThreads', value: 50 });
        h.ok('settings.setDelegation', { settings: { default: [] } });
        h.ok('settings.setThreadLimit', { key: 'maxThreadDepth', value: 2 });
        await h.stop();
        const restarted = await restartHarness(h, { engines: scriptEngines(engine) });
        harnesses.push(restarted);
        const response = await restarted.fetch('/v1/snapshot');
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            threadLimits: { maxActiveThreads: 12, maxThreads: 50, maxThreadDepth: 2 },
            delegation: { default: [] },
        });
    });

    test('a saved active limit applies to new threads without a restart', async () => {
        const { h, exec, root, spawn } = await setup();
        const parent = await root('Plan the release', latch());
        h.ok('settings.setThreadLimit', { key: 'maxActiveThreads', value: 1 });
        await spawn(parent.run, 'First job', held(latch()));
        await expect(exec(parent.run, 'thread_spawn', { prompt: 'Second job' })).rejects.toMatchObject({
            code: 'conflict',
        });
        h.ok('settings.setThreadLimit', { key: 'maxActiveThreads', value: 2 });
        expect((await spawn(parent.run, 'Second job', held(latch()))).state).toBe('working');
    });

    test('a saved total limit counts finished threads', async () => {
        const { h, exec, root, spawn } = await setup();
        const parent = await root('Plan the release', latch());
        h.ok('settings.setThreadLimit', { key: 'maxThreads', value: 1 });
        const first = await spawn(parent.run, 'First job', says('One'));
        await waitFor(() => first.run().status === 'succeeded', 'the first thread to finish');
        await expect(exec(parent.run, 'thread_spawn', { prompt: 'Second job' })).rejects.toMatchObject({
            code: 'conflict',
        });
    });

    test('a saved depth limit applies to existing chats', async () => {
        const { h, exec, root } = await setup();
        const parent = await root('Plan the release', latch());
        h.ok('settings.setThreadLimit', { key: 'maxThreadDepth', value: 1 });
        await expect(exec(parent.run, 'thread_spawn', { prompt: 'Child job' })).rejects.toMatchObject({
            code: 'conflict',
        });
    });

    test('a tree is three levels deep: a thread of a thread starts none', async () => {
        const { exec, root, spawn } = await setup();
        const parent = await root('Plan the release', latch());
        const child = await spawn(parent.run, 'Child job', held(latch()));

        await waitFor(() => child.run().status === 'running', 'the child to run');

        const grandchild = await spawn(child.run(), 'Grandchild job', held(latch()));

        await waitFor(() => grandchild.run().status === 'running', 'the grandchild to run');
        await expect(exec(grandchild.run(), 'thread_spawn', { prompt: 'Too deep' })).rejects.toMatchObject({
            code: 'conflict',
            message: expect.stringContaining(
                'Threads nest 3 levels deep at most, counting the chat the user started, and this chat is level 3'
            ),
        });
        expect((await exec(grandchild.run(), 'thread_list')).threads).toEqual([]);
    });

    test('a chat has at most so many threads at work, a thread without a run counting, and room comes back when one stops', async () => {
        const { store, project, exec, root, spawn } = await setup({ maxActiveThreads: 2 });
        const parent = await root('Plan the release', latch());
        const first = await spawn(parent.run, 'First job', held(latch()));

        createChat(store, { projectId: project.id, title: 'Not started yet', parentChatId: parent.chat.id });
        await expect(exec(parent.run, 'thread_spawn', { prompt: 'Third job' })).rejects.toThrow(
            'This chat has 2 threads at work, the most it may have at once; a thread whose turn is over counts while its background work runs. Start the next when one is done (you are told each time one stops)'
        );

        await exec(parent.run, 'thread_stop', { thread: first.threadId });
        await waitFor(() => first.run().status === 'cancelled', 'the first thread to stop');

        expect((await spawn(parent.run, 'Third job', says('Third done'))).state).toBe('working');
    });

    test('a chat starts at most so many threads over its life, finished ones counting', async () => {
        const { exec, root, spawn } = await setup({ maxThreads: 2 });
        const parent = await root('Plan the release', latch());
        const first = await spawn(parent.run, 'First job', says('One'));
        const second = await spawn(parent.run, 'Second job', says('Two'));

        await waitFor(
            () => first.run().status === 'succeeded' && second.run().status === 'succeeded',
            'both threads to finish'
        );
        await expect(exec(parent.run, 'thread_spawn', { prompt: 'Third job' })).rejects.toThrow(
            'This chat has started 2 threads, the most one chat may start'
        );
    });
});

describe('archive and delete', () => {
    /** A finished chat with a thread A and A's thread A1, both finished, and the notices of their stops answered up the tree. */
    async function tree() {
        const context = await setup();
        const { root, spawn, chatOf, noticesTo } = context;
        const gate = latch();
        const parent = await root('Plan the release', gate);
        const childGate = latch();
        const child = await spawn(parent.run, 'Child job', held(childGate));

        await waitFor(() => child.run().status === 'running', 'the child to run');

        const grandchild = await spawn(child.run(), 'Grandchild job', says('Grandchild done'));

        gate.release();
        childGate.release();
        // The child answers its thread's notice ("Done"), and the parent hears of that answer last.
        await waitFor(
            () =>
                noticesTo(parent.chat.id)
                    .at(-1)
                    ?.some(notice => notice.chatId === child.threadId && notice.text === 'Done') &&
                [parent.run.id, child.run().id, grandchild.run().id].every(
                    id => context.h.run(id).status === 'succeeded'
                ) &&
                !chatOf(parent.chat.id).queue &&
                !chatOf(child.threadId).queue,
            'the tree to finish'
        );

        return { ...context, parent, child, grandchild };
    }

    test('archiving a chat archives its threads, bringing it back brings only the chat, and a thread at work refuses the archive', async () => {
        const { h, chatOf, parent, child, grandchild, exec, on } = await tree();
        const ids = [parent.chat.id, child.threadId, grandchild.threadId];

        h.ok('chat.setArchived', { chatId: parent.chat.id, archived: true });

        const archivedAt = chatOf(parent.chat.id).archivedAt;

        expect(ids.map(id => chatOf(id).archivedAt)).toEqual([archivedAt, archivedAt, archivedAt]);

        h.ok('chat.setArchived', { chatId: parent.chat.id, archived: false });
        expect(ids.map(id => chatOf(id).archivedAt)).toEqual([undefined, archivedAt, archivedAt]);

        // A message to the parent brings it to work again, and the thread it starts keeps the archive from happening.
        on('Again', async function* (turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            yield* turn.call('thread_spawn', { prompt: 'Busy job', title: 'Busy thread' });
            yield { type: 'done', result: 'Started it' };
        });
        on('Busy job', async function* ({ number, signal }) {
            yield { type: 'session', sessionId: `s-${number}` };
            await untilAborted(signal);
        });
        h.ok('chat.send', { chatId: parent.chat.id, text: 'Again' });
        await waitFor(
            () => h.run(parent.run.id).status === 'succeeded' && h.run(parent.run.id).result === 'Started it',
            'the parent to start a thread'
        );

        const busy = (await exec(h.run(parent.run.id), 'thread_list')).threads.find(
            (entry: { title: string }) => entry.title === 'Busy thread'
        );

        await waitFor(
            () => h.run(chatOf(busy.threadId).orchestratorRunId as string).status === 'running',
            'the busy thread to run'
        );
        expect(h.send('chat.setArchived', { chatId: parent.chat.id, archived: true })).toMatchObject({
            ok: false,
            error: {
                code: 'conflict',
                message: 'The thread "Busy thread" below this chat is still working. Stop it first.',
            },
        });
        expect(ids.map(id => chatOf(id).archivedAt)).toEqual([undefined, archivedAt, archivedAt]);
        expect(chatOf(busy.threadId).archivedAt).toBeUndefined();
    });

    test('deleting a chat deletes every thread below it with its runs, announcing each chat, the deepest first', async () => {
        const { h, store, parent, child, grandchild } = await tree();
        const runIds = [grandchild.run().id, child.run().id, parent.run.id];
        const cursor = store.headCursor();

        h.ok('chat.delete', { chatId: parent.chat.id });

        const deleted = h.events(cursor).map(event => event.data as { type: string; chatId: string; runIds: string[] });

        expect(deleted.map(event => [event.type, event.chatId, event.runIds])).toEqual([
            ['chat.deleted', grandchild.threadId, [runIds[0]]],
            ['chat.deleted', child.threadId, [runIds[1]]],
            ['chat.deleted', parent.chat.id, [runIds[2]]],
        ]);
        expect([parent.chat.id, child.threadId, grandchild.threadId].map(id => getChat(store.db, id))).toEqual([
            undefined,
            undefined,
            undefined,
        ]);
        expect(
            store.db
                .query(`SELECT COUNT(*) AS n FROM runs WHERE id IN (${runIds.map(() => '?').join(', ')})`)
                .get(...runIds)
        ).toEqual({ n: 0 });
    });

    test('a delete is refused while a thread below the chat works, naming it, and deletes nothing', async () => {
        const { h, store, chatOf, root, spawn } = await setup();
        const gate = latch();
        const parent = await root('Plan the release', gate);
        const child = await spawn(parent.run, 'Long job', held(latch()), { title: 'Long thread' });

        gate.release();
        await waitFor(
            () => h.run(parent.run.id).status === 'succeeded' && child.run().status === 'running',
            'the parent to finish while its thread works'
        );
        expect(h.send('chat.delete', { chatId: parent.chat.id })).toMatchObject({
            ok: false,
            error: {
                code: 'conflict',
                message: 'The thread "Long thread" below this chat is still working. Stop it first.',
            },
        });
        expect(chatOf(parent.chat.id)).toBeDefined();
        expect(chatOf(child.threadId)).toBeDefined();
        expect(store.db.query('SELECT COUNT(*) AS n FROM chats WHERE parent_chat_id = ?').get(parent.chat.id)).toEqual({
            n: 1,
        });
    });
});

describe('a scripted orchestrator', () => {
    test('spawns a thread, steers it, queues for it, reads its output and log, and stops it, each through its tools', async () => {
        const { h, engine, project, chatOf, bodies, on, runOf } = await setup();
        const results: Record<string, any> = {};

        engine.steerAnswer = () => true;
        on('Worker job', async function* ({ number, signal }) {
            yield { type: 'session', sessionId: `s-${number}` };
            yield { type: 'text', delta: 'Working on it', done: true };
            await untilAborted(signal);
        });
        on('Coordinate the work', async function* (turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            results.spawned = yield* turn.call('thread_spawn', { prompt: 'Worker job', title: 'Worker' });

            const thread = results.spawned.threadId as string;

            await waitFor(
                () =>
                    runOf(thread).status === 'running' &&
                    engine.turns.some(options => messageOf(options.prompt).endsWith('Worker job')),
                'the worker to run'
            );
            results.steer = yield* turn.call('thread_tell', { thread, message: 'Steer this' });
            await waitFor(() => engine.steered.length === 1, 'the steer to reach the worker');
            results.queue = yield* turn.call('thread_tell', { thread, message: 'Queue this', mode: 'queue' });
            results.output = yield* turn.call('thread_output', { thread });
            results.log = yield* turn.call('thread_log', { thread });
            results.stop = yield* turn.call('thread_stop', { thread });
            yield { type: 'text', delta: 'Coordinated', done: true };
            yield { type: 'done', result: 'Coordinated' };
        });

        const { chat } = h.ok('chat.create', { projectId: project.id }) as { chat: Chat };
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Coordinate the work' });

        await waitFor(() => h.run(runId).status === 'succeeded', 'the orchestrator to finish', 8000);

        const thread = results.spawned.threadId as string;
        const parent = chatOf(chat.id);

        expect(results.spawned).toMatchObject({ title: 'Worker', state: 'working' });
        expect(results.steer).toEqual({ delivery: 'queued' });
        expect(results.queue).toEqual({ delivery: 'queued' });
        expect(results.output).toMatchObject({ threadId: thread, title: 'Worker', state: 'working' });
        expect(results.log.lines[0]).toBe(`#1 thread "Coordinate the work" (${chat.id}): Worker job`);
        expect(results.log.lines).toContain(`#3 thread "Coordinate the work" (${chat.id}): Steer this`);
        expect(results.stop).toEqual({ stopped: true, state: 'stopped' });
        expect(engine.steered).toEqual([told(parent, 'Steer this')]);
        expect(chatOf(thread)).toMatchObject({
            parentChatId: chat.id,
            queuePaused: 'stopped',
            queue: [expect.objectContaining({ text: 'Queue this', from: fromChat(parent) })],
        });
        await waitFor(() => runOf(thread).status === 'cancelled', 'the worker to stop');

        // Each call is a tool card in the orchestrator's stream.
        expect(bodies(runId).flatMap(body => (body.kind === 'tool' ? [[body.name, body.state]] : []))).toEqual([
            ['thread_spawn', 'done'],
            ['thread_tell', 'done'],
            ['thread_tell', 'done'],
            ['thread_output', 'done'],
            ['thread_log', 'done'],
            ['thread_stop', 'done'],
        ]);
    });
});

/** The line every notice ends with. */
const RULE =
    'Do not reply to this message just to acknowledge it, and do not message a thread unless you need something from it.';

/** Long enough for the notice window that every test waits through to have passed several times over. */
const QUIET_MS = 200;

const finished = (chatId: string, title: string, text: string): ThreadNotice => ({
    chatId,
    title,
    outcome: 'finished',
    text,
});

describe('chat completion', () => {
    test('does not publish completion for a stopped root', async () => {
        const { h, root, chatOf } = await setup();
        const parent = await root('Plan the release', latch());
        h.ok('run.cancel', { runId: parent.run.id });
        await waitFor(() => h.run(parent.run.id).status === 'cancelled', 'the root to stop');
        await Bun.sleep(QUIET_MS);
        expect(chatOf(parent.chat.id).completion).toBeUndefined();
    });

    test('removing a held message after stopping does not publish completion', async () => {
        const { h, root, chatOf } = await setup();
        const parent = await root('Plan the release', latch());
        h.ok('chat.send', { chatId: parent.chat.id, text: 'Queued', mode: 'queue' });
        h.ok('run.cancel', { runId: parent.run.id });
        await waitFor(() => h.run(parent.run.id).status === 'cancelled', 'the root to stop');
        const queued = chatOf(parent.chat.id).queue;
        expect(queued).toHaveLength(1);
        h.ok('chat.removeQueued', { chatId: parent.chat.id, itemId: queued![0].id });
        await Bun.sleep(QUIET_MS);
        expect(chatOf(parent.chat.id).completion).toBeUndefined();
    });

    test('does not publish completion for a failed root', async () => {
        const { h, project, on, chatOf } = await setup();
        on('Fail', async function* () {
            yield { type: 'session', sessionId: 's' };
            yield { type: 'error', message: 'Failed' };
        });
        const { chat } = h.ok('chat.create', { projectId: project.id }) as { chat: Chat };
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Fail' }) as { runId: string };
        await waitFor(() => h.run(runId).status === 'failed', 'the root to fail');
        await Bun.sleep(QUIET_MS);
        expect(chatOf(chat.id).completion).toBeUndefined();
    });

    test('does not publish completion for a root interrupted by restart', async () => {
        const { h, engine, root } = await setup();
        const parent = await root('Plan the release', latch());
        await h.stop();
        const restarted = await restartHarness(h, { engines: scriptEngines(engine) });
        harnesses.push(restarted);
        expect(restarted.run(parent.run.id).status).toBe('interrupted');
        await Bun.sleep(QUIET_MS);
        expect(getChat(restarted.store.db, parent.chat.id)?.completion).toBeUndefined();
    });

    test('an archived stopped descendant with a held queue does not prevent completion', async () => {
        const { h, root, spawn, chatOf } = await setup();
        const gate = latch();
        const parent = await root('Plan the release', gate);
        const child = await spawn(parent.run, 'Archived job', held(latch()));
        h.ok('chat.send', { chatId: child.threadId, text: 'Queued for later', mode: 'queue' });
        gate.release();
        await waitFor(() => h.run(parent.run.id).status === 'succeeded', 'parent to rest');
        h.ok('run.cancel', { runId: child.run().id });
        await waitFor(() => child.run().status === 'cancelled', 'child to stop');
        expect(chatOf(parent.chat.id).completion).toBeUndefined();
        h.ok('chat.setArchived', { chatId: child.threadId, archived: true });
        const completion = await waitFor(() => chatOf(parent.chat.id).completion, 'completion after archive');
        expect(completion.runId).toBe(parent.run.id);
        expect(chatOf(child.threadId).queue).toHaveLength(1);
    });

    test('waits for a silent descendant, publishes once and survives a restart', async () => {
        const { h, engine, root, spawn, chatOf } = await setup();
        const rootGate = latch();
        const childGate = latch();
        const parent = await root('Plan the release', rootGate);
        const child = await spawn(parent.run, 'Silent job', async function* ({ number, signal }) {
            yield { type: 'session', sessionId: `s-${number}` };
            await childGate.wait(signal);
            yield { type: 'done' };
        });
        rootGate.release();
        await waitFor(() => h.run(parent.run.id).status === 'succeeded', 'parent turn to end');
        expect(chatOf(parent.chat.id).completion).toBeUndefined();
        childGate.release();
        const completion = await waitFor(() => chatOf(parent.chat.id).completion, 'parent completion');
        expect(typeof completion.id).toBe('string');
        expect(completion.runId).toBe(parent.run.id);
        expect(completion.at).toBeGreaterThanOrEqual(child.run().finishedAt!);
        const events = h.store
            .eventsAfter(0, parent.chat.projectId, 10000)
            .filter(
                event =>
                    event.data.type === 'chat.upserted' &&
                    event.data.chat.id === parent.chat.id &&
                    event.data.chat.completion?.id === completion.id
            );
        expect(events).toHaveLength(1);
        await h.stop();
        const restarted = await restartHarness(h, { engines: scriptEngines(engine) });
        harnesses.push(restarted);
        expect(getChat(restarted.store.db, parent.chat.id)?.completion).toEqual(completion);
        const snapshot = (await (await restarted.fetch('/v1/snapshot')).json()) as { activity: { chats: Chat[] } };
        expect(snapshot.activity.chats.find(chat => chat.id === parent.chat.id)?.completion).toEqual(completion);
    });

    test('waits for a nested thread stopped after its silent parent has finished', async () => {
        const { h, root, spawn, chatOf } = await setup();
        const rootGate = latch();
        const childGate = latch();
        const parent = await root('Plan the release', rootGate);
        const child = await spawn(parent.run, 'Silent parent', async function* (turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            await childGate.wait(turn.signal);
            yield { type: 'done' };
        });
        const grandchild = await spawn(child.run(), 'Nested job', held(latch()));
        rootGate.release();
        childGate.release();
        await waitFor(
            () => h.run(parent.run.id).status === 'succeeded' && child.run().status === 'succeeded',
            'the parent turns to finish'
        );
        expect(chatOf(parent.chat.id).completion).toBeUndefined();
        h.ok('run.cancel', { runId: grandchild.run().id });
        await waitFor(() => grandchild.run().status === 'cancelled', 'the nested thread to stop');
        const completion = await waitFor(() => chatOf(parent.chat.id).completion, 'completion after the nested stop');
        expect(completion.at).toBeGreaterThanOrEqual(grandchild.run().finishedAt!);
    });

    test('a descendant with no run does not prevent completion', async () => {
        const { h, root, chatOf } = await setup();
        const gate = latch();
        const parent = await root('Plan the release', gate);
        createChat(h.store, { projectId: parent.chat.projectId, parentChatId: parent.chat.id, title: 'Not started' });
        gate.release();
        const completion = await waitFor(() => chatOf(parent.chat.id).completion, 'completion with a new thread');
        expect(completion.runId).toBe(parent.run.id);
    });

    test('a detached stopped thread no longer holds its former parent', async () => {
        const { h, root, spawn, chatOf } = await setup();
        const gate = latch();
        const parent = await root('Plan the release', gate);
        const child = await spawn(parent.run, 'Detached job', held(latch()));
        h.ok('chat.send', { chatId: child.threadId, text: 'Queued for later', mode: 'queue' });
        gate.release();
        await waitFor(() => h.run(parent.run.id).status === 'succeeded', 'parent to rest');
        h.ok('run.cancel', { runId: child.run().id });
        await waitFor(() => child.run().status === 'cancelled', 'child to stop');
        expect(chatOf(parent.chat.id).completion).toBeUndefined();
        h.ok('chat.promote', { chatId: child.threadId });
        const completion = await waitFor(() => chatOf(parent.chat.id).completion, 'completion after moving the thread');
        expect(completion.runId).toBe(parent.run.id);
        expect(chatOf(child.threadId).parentChatId).toBeUndefined();
    });

    test('waits for a buffered report and the parent turn it starts', async () => {
        const { h, root, spawn, onPrompt, chatOf } = await setup({
            timings: { ...SHORT_TIMINGS, noticeWindowMs: 200 },
        });
        const parentGate = latch();
        const childGate = latch();
        const reportGate = latch();
        const parent = await root('Plan the release', parentGate);
        const child = await spawn(parent.run, 'Report job', answers(childGate, 'Report ready'));
        onPrompt(prompt => prompt.includes('[Thread "Report job"'), held(reportGate, 'Reviewed'));
        parentGate.release();
        await waitFor(() => h.run(parent.run.id).status === 'succeeded', 'parent to rest');
        childGate.release();
        await waitFor(() => child.run().status === 'succeeded', 'child to finish');
        expect(chatOf(parent.chat.id).completion).toBeUndefined();
        await waitFor(() => h.run(parent.run.id).status === 'running', 'parent to receive report');
        expect(chatOf(parent.chat.id).completion).toBeUndefined();
        reportGate.release();
        const completion = await waitFor(() => chatOf(parent.chat.id).completion, 'completion after report');
        expect(completion.at).toBeGreaterThanOrEqual(h.run(parent.run.id).finishedAt!);
    });

    test('invalidates a previous completion as soon as another turn begins', async () => {
        const { h, root, on, chatOf } = await setup();
        const gate = latch();
        const parent = await root('Plan the release', gate);
        gate.release();
        const first = await waitFor(() => chatOf(parent.chat.id).completion, 'first completion');
        const again = latch();
        on('Continue', held(again));
        h.ok('chat.send', { chatId: parent.chat.id, text: 'Continue' });
        expect(chatOf(parent.chat.id).completion).toBeUndefined();
        again.release();
        const next = await waitFor(() => chatOf(parent.chat.id).completion, 'next completion');
        expect(next.id).not.toBe(first.id);
        expect(next.runId).toBe(parent.run.id);
    });
});

describe('notices to the parent', () => {
    test("a thread's turn that ends tells its parent at rest once, with its final answer, and the parent starts a turn on it", async () => {
        const { h, engine, chatOf, exec, root, spawn, noticesTo, bodies } = await setup();
        const gate = latch();
        const parent = await root('Plan the release', gate);
        const threadGate = latch();
        const thread = await spawn(parent.run, 'Check the cache', answers(threadGate, 'The cache is fine'));
        const content = `[Thread "Check the cache" (${thread.threadId}) finished]\n\nThe cache is fine\n\n${RULE}`;

        gate.release();
        await waitFor(() => h.run(parent.run.id).status === 'succeeded', 'the parent to rest');
        threadGate.release();
        await waitFor(
            () => engine.prompts.includes(withAttribution(content)) && h.run(parent.run.id).status === 'succeeded',
            "the parent's turn on the notice"
        );

        // A notice has no words of its own: the stream draws it from `from`, and the agent reads the content.
        expect(
            bodies(parent.run.id)
                .filter(body => body.kind === 'user')
                .at(-1)
        ).toEqual({
            kind: 'user',
            text: '',
            from: {
                kind: 'threadNotice',
                threads: [finished(thread.threadId, 'Check the cache', 'The cache is fine')],
            },
        });
        expect(engine.turns.find(turn => turn.prompt === withAttribution(content))?.resumeSessionId).toBe('s-1');
        expect(chatOf(parent.chat.id).queue).toBeUndefined();
        await Bun.sleep(QUIET_MS);
        expect(noticesTo(parent.chat.id)).toHaveLength(1);
        expect(h.run(parent.run.id)).toMatchObject({ status: 'succeeded', result: 'Done' });
        // The parent's log says how the thread stopped.
        expect((await exec(thread.run(), 'thread_log', { thread: parent.chat.id })).lines.slice(-2)).toEqual([
            '#3 notice: "Check the cache" finished',
            '#4 assistant: Done',
        ]);
    });

    test('two stops of one thread inside the window are one notice with the latest answer', async () => {
        const { h, engine, root, spawn, on, noticesTo } = await setup({
            timings: { ...SHORT_TIMINGS, noticeWindowMs: 500 },
        });
        const gate = latch();
        const parent = await root('Plan the release', gate);
        const threadGate = latch();
        const thread = await spawn(parent.run, 'Check the cache', answers(threadGate, 'First answer'));

        on('Look again', says('Second answer'));
        gate.release();
        await waitFor(() => h.run(parent.run.id).status === 'succeeded', 'the parent to rest');
        threadGate.release();
        await waitFor(
            () => thread.run().status === 'succeeded' && thread.run().result === 'First answer',
            'the first answer'
        );
        h.ok('chat.send', { chatId: thread.threadId, text: 'Look again' });
        await waitFor(
            () => thread.run().status === 'succeeded' && thread.run().result === 'Second answer',
            'the second answer'
        );
        await waitFor(
            () => noticesTo(parent.chat.id).length > 0 && h.run(parent.run.id).status === 'succeeded',
            'the notice'
        );
        await Bun.sleep(600);

        expect(noticesTo(parent.chat.id)).toEqual([[finished(thread.threadId, 'Check the cache', 'Second answer')]]);
        expect(engine.prompts.filter(prompt => prompt.includes('[Thread "Check the cache"'))).toEqual([
            withAttribution(`[Thread "Check the cache" (${thread.threadId}) finished]\n\nSecond answer\n\n${RULE}`),
        ]);
    });

    test('stops of two threads inside the window are one message with an entry for each', async () => {
        const { h, engine, root, spawn, noticesTo } = await setup({
            timings: { ...SHORT_TIMINGS, noticeWindowMs: 300 },
        });
        const gate = latch();
        const parent = await root('Plan the release', gate);
        const gateA = latch();
        const gateB = latch();
        const report = `${'x'.repeat(4000)}😀 end`;
        const a = await spawn(parent.run, 'Job A', answers(gateA, report));
        const b = await spawn(parent.run, 'Job B', answers(gateB, 'B is done'));

        gate.release();
        await waitFor(() => h.run(parent.run.id).status === 'succeeded', 'the parent to rest');
        gateA.release();
        gateB.release();
        await waitFor(
            () => noticesTo(parent.chat.id).length > 0 && h.run(parent.run.id).status === 'succeeded',
            'the notice'
        );
        await Bun.sleep(400);

        const [notice] = noticesTo(parent.chat.id);
        const block = (entry: ThreadNotice) => `[Thread "${entry.title}" (${entry.chatId}) finished]\n\n${entry.text}`;

        expect(noticesTo(parent.chat.id)).toHaveLength(1);
        expect([...notice].sort((x, y) => x.title.localeCompare(y.title))).toEqual([
            finished(a.threadId, 'Job A', report),
            finished(b.threadId, 'Job B', 'B is done'),
        ]);
        expect(engine.prompts).toContain(
            withAttribution(`Threads that stopped:\n\n${block(notice[0])}\n\n${block(notice[1])}\n\n${RULE}`)
        );
    });

    test("a thread whose session waits for background work says so with the work's titles, and its own report turn tells the parent again", async () => {
        const { h, engine, root, spawn, noticesTo } = await setup();
        const gate = latch();
        const begin = latch();
        const build = latch();
        const sessionEnd = latch();

        engine.sendAnswer = () => true;

        const parent = await root('Plan the release', gate);
        const thread = await spawn(parent.run, 'Start the build', async function* (turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            await turn.hold(begin);
            yield { type: 'text', delta: 'Started the build', done: true };
            yield { type: 'background', items: [{ id: 'bg-1', kind: 'command', title: 'bun run build' }] };
            yield { type: 'done', result: 'Started the build' };

            if (!(await turn.hold(build))) {
                return;
            }

            // The agent reports by itself once the build is over, and its session stays a while longer before it ends.
            yield { type: 'background', items: [] };
            yield { type: 'text', delta: 'The build passed', done: true };
            yield { type: 'done', result: 'The build passed' };
            await turn.hold(sessionEnd);
        });
        const waiting = `[Thread "Start the build" (${thread.threadId}) finished its turn and still has work running in the background: bun run build]\n\nStarted the build\n\nThis is not its final result; it will report again when that work finishes.\n\n${RULE}`;

        gate.release();
        await waitFor(() => h.run(parent.run.id).status === 'succeeded', 'the parent to rest');
        begin.release();
        await waitFor(
            () => engine.prompts.includes(withAttribution(waiting)) && h.run(parent.run.id).status === 'succeeded',
            'the first notice'
        );
        expect(thread.run().status).toBe('waiting_background');
        expect(noticesTo(parent.chat.id)).toEqual([
            [
                {
                    chatId: thread.threadId,
                    title: 'Start the build',
                    outcome: 'finished',
                    text: 'Started the build',
                    background: ['bun run build'],
                },
            ],
        ]);

        build.release();
        await waitFor(
            () => noticesTo(parent.chat.id).length === 2 && h.run(parent.run.id).status === 'succeeded',
            'the second notice'
        );
        expect(noticesTo(parent.chat.id)[1]).toEqual([
            finished(thread.threadId, 'Start the build', 'The build passed'),
        ]);
        expect(engine.prompts).toContain(
            withAttribution(`[Thread "Start the build" (${thread.threadId}) finished]\n\nThe build passed\n\n${RULE}`)
        );

        // The session's end after the report is no turn of its own: the parent was told already.
        sessionEnd.release();
        await waitFor(() => thread.run().status === 'succeeded', "the thread's session to end");
        await Bun.sleep(QUIET_MS);
        expect(noticesTo(parent.chat.id)).toHaveLength(2);
    });

    test('a session that ends without the report its notice promised tells the parent that the thread finished', async () => {
        const { h, engine, root, spawn, noticesTo } = await setup();
        const gate = latch();
        const begin = latch();
        const gone = latch();

        engine.sendAnswer = () => true;

        const parent = await root('Plan the release', gate);
        const thread = await spawn(parent.run, 'Start the build', async function* (turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            await turn.hold(begin);
            yield { type: 'text', delta: 'Started the build', done: true };
            yield { type: 'background', items: [{ id: 'bg-1', kind: 'command', title: 'bun run build' }] };
            yield { type: 'done', result: 'Started the build' };
            // The process goes away with the work: no report turn.
            await turn.hold(gone);
        });

        gate.release();
        await waitFor(() => h.run(parent.run.id).status === 'succeeded', 'the parent to rest');
        begin.release();
        await waitFor(
            () => noticesTo(parent.chat.id).length === 1 && h.run(parent.run.id).status === 'succeeded',
            'the first notice'
        );
        gone.release();
        await waitFor(() => noticesTo(parent.chat.id).length === 2, 'the second notice');

        expect(thread.run()).toMatchObject({ status: 'succeeded', result: 'Started the build' });
        expect(noticesTo(parent.chat.id)[1]).toEqual([
            finished(thread.threadId, 'Start the build', 'Started the build'),
        ]);
    });

    test("a report turn of the agent's own that says nothing tells the parent that the thread finished, without the words of the turn before it", async () => {
        const { h, engine, root, spawn, noticesTo } = await setup();
        const gate = latch();
        const begin = latch();
        const build = latch();
        const sessionEnd = latch();

        engine.sendAnswer = () => true;

        const parent = await root('Plan the release', gate);
        const thread = await spawn(parent.run, 'Start the build', async function* (turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            await turn.hold(begin);
            yield { type: 'text', delta: 'Started the build', done: true };
            yield { type: 'background', items: [{ id: 'bg-1', kind: 'command', title: 'bun run build' }] };
            yield { type: 'done', result: 'Started the build' };

            if (!(await turn.hold(build))) {
                return;
            }

            // The agent's own turn after the build looks at it and says nothing, and its `done` carries no result.
            yield { type: 'background', items: [] };
            yield {
                type: 'tool',
                toolCallId: 'look',
                name: 'Read',
                input: { title: 'Read build.log' },
                state: 'done',
                output: 'ok',
            };
            yield { type: 'done' };
            await turn.hold(sessionEnd);
        });

        gate.release();
        await waitFor(() => h.run(parent.run.id).status === 'succeeded', 'the parent to rest');
        begin.release();
        await waitFor(
            () => noticesTo(parent.chat.id).length === 1 && h.run(parent.run.id).status === 'succeeded',
            'the first notice'
        );
        expect(thread.run().status).toBe('waiting_background');

        build.release();
        await waitFor(
            () => noticesTo(parent.chat.id).length === 2 && h.run(parent.run.id).status === 'succeeded',
            'the second notice'
        );
        expect(noticesTo(parent.chat.id)[1]).toEqual([
            { chatId: thread.threadId, title: 'Start the build', outcome: 'finished' },
        ]);

        // The session's end after it tells nothing more: the parent knows the thread is done.
        sessionEnd.release();
        await waitFor(() => thread.run().status === 'succeeded', "the thread's session to end");
        await Bun.sleep(QUIET_MS);
        expect(noticesTo(parent.chat.id)).toHaveLength(2);
    });

    test('a turn that says nothing and leaves nothing open tells nothing', async () => {
        const { h, root, spawn, on, noticesTo } = await setup();
        const gate = latch();
        const begin = latch();
        const parent = await root('Plan the release', gate);
        const thread = await spawn(parent.run, 'Stay quiet', async function* (turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            await turn.hold(begin);
            yield { type: 'done' };
        });

        // An agent whose `done` carries no result: its last message is the turn's text.
        on('Say something', async function* (turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            yield { type: 'text', delta: 'Now I speak', done: true };
            yield { type: 'done' };
        });
        gate.release();
        await waitFor(() => h.run(parent.run.id).status === 'succeeded', 'the parent to rest');
        begin.release();
        await waitFor(() => thread.run().status === 'succeeded', 'the quiet turn to end');
        await Bun.sleep(QUIET_MS);
        expect(noticesTo(parent.chat.id)).toEqual([]);

        // The same thread's next turn says something, and that one is told.
        h.ok('chat.send', { chatId: thread.threadId, text: 'Say something' });
        await waitFor(() => noticesTo(parent.chat.id).length === 1, 'the notice of the turn that spoke');
        expect(noticesTo(parent.chat.id)).toEqual([[finished(thread.threadId, 'Stay quiet', 'Now I speak')]]);
    });

    test("a thread stopped by thread_stop or by the person's Stop tells nothing", async () => {
        const { h, exec, root, spawn, noticesTo } = await setup();
        const gate = latch();
        const parent = await root('Plan the release', gate);
        const byParent = await spawn(parent.run, 'Job A', held(latch()));
        const byPerson = await spawn(parent.run, 'Job B', held(latch()));
        const lastGate = latch();
        const last = await spawn(parent.run, 'Job C', answers(lastGate, 'C is done'));

        gate.release();
        await waitFor(
            () =>
                h.run(parent.run.id).status === 'succeeded' &&
                byParent.run().status === 'running' &&
                byPerson.run().status === 'running',
            'the parent to rest while A and B work'
        );
        expect(await exec(parent.run, 'thread_stop', { thread: byParent.threadId })).toMatchObject({ stopped: true });
        h.ok('run.cancel', { runId: byPerson.run().id });
        await waitFor(
            () => byParent.run().status === 'cancelled' && byPerson.run().status === 'cancelled',
            'both to stop'
        );
        await Bun.sleep(QUIET_MS);
        expect(noticesTo(parent.chat.id)).toEqual([]);

        lastGate.release();
        await waitFor(() => noticesTo(parent.chat.id).length === 1, 'the notice of the thread that finished');
        await Bun.sleep(QUIET_MS);
        expect(noticesTo(parent.chat.id)).toEqual([[finished(last.threadId, 'Job C', 'C is done')]]);
    });

    test('a compact turn of a thread tells nothing, though the agent says something about it', async () => {
        const { h, root, spawn, onPrompt, noticesTo } = await setup();
        const gate = latch();
        const parent = await root('Plan the release', gate);
        const thread = await spawn(parent.run, 'Check the cache', says('The cache is fine'), { engine: 'claude' });

        onPrompt(prompt => prompt === '/compact', says('Compacted the conversation'));
        gate.release();
        await waitFor(
            () =>
                noticesTo(parent.chat.id).length === 1 &&
                h.run(parent.run.id).status === 'succeeded' &&
                thread.run().status === 'succeeded',
            'the notice of the first answer'
        );

        h.ok('chat.compact', { chatId: thread.threadId });
        await waitFor(
            () => thread.run().status === 'succeeded' && thread.run().result === 'Compacted the conversation',
            'the compact turn'
        );
        await Bun.sleep(QUIET_MS);
        expect(noticesTo(parent.chat.id)).toEqual([
            [finished(thread.threadId, 'Check the cache', 'The cache is fine')],
        ]);
    });

    test('a thread that fails always tells its parent, with the error and how to look at it', async () => {
        const { h, engine, root, spawn, noticesTo } = await setup();
        const gate = latch();
        const begin = latch();
        const parent = await root('Plan the release', gate);
        const thread = await spawn(parent.run, 'Fall over', async function* (turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            await turn.hold(begin);
            yield { type: 'text', delta: 'Trying', done: true };
            yield { type: 'error', message: 'The agent fell over' };
        });

        gate.release();
        await waitFor(() => h.run(parent.run.id).status === 'succeeded', 'the parent to rest');
        begin.release();
        await waitFor(
            () => noticesTo(parent.chat.id).length === 1 && h.run(parent.run.id).status === 'succeeded',
            'the notice'
        );

        expect(thread.run().status).toBe('failed');
        expect(noticesTo(parent.chat.id)).toEqual([
            [{ chatId: thread.threadId, title: 'Fall over', outcome: 'failed', text: 'The agent fell over' }],
        ]);
        expect(engine.prompts).toContain(
            withAttribution(
                `[Thread "Fall over" (${thread.threadId}) failed]\n\nThe agent fell over\n\nLook at it with clowdy thread log ${thread.threadId} before deciding what to do.\n\n${RULE}`
            )
        );
    });

    test('a thread that a restart interrupted tells its parent once, and the next start does not tell it again', async () => {
        const { h, engine, root, spawn } = await setup();
        const gate = latch();
        const parent = await root('Plan the release', gate);
        const thread = await spawn(parent.run, 'Long job', held(latch()));
        const notices = (harness: Harness) =>
            listItems(harness.store.db, parent.run.id, 0).filter(
                item => item.body.kind === 'user' && item.body.from?.kind === 'threadNotice'
            );
        const content = `[Thread "Long job" (${thread.threadId}) was interrupted because the daemon restarted]\n\n${RULE}`;

        gate.release();
        await waitFor(
            () => h.run(parent.run.id).status === 'succeeded' && thread.run().status === 'running',
            'the parent to rest while its thread works'
        );

        const threadRunId = thread.run().id;

        await h.stop();

        const second = await restartHarness(h, { engines: scriptEngines(engine) });

        harnesses.push(second);
        await waitFor(
            () => engine.prompts.includes(withAttribution(content)) && second.run(parent.run.id).status === 'succeeded',
            "the parent's turn on the notice"
        );
        expect(second.run(threadRunId).status).toBe('interrupted');
        expect(notices(second).map(item => item.body)).toEqual([
            {
                kind: 'user',
                text: '',
                from: {
                    kind: 'threadNotice',
                    threads: [{ chatId: thread.threadId, title: 'Long job', outcome: 'interrupted' }],
                },
            },
        ]);

        await second.stop();

        const third = await restartHarness(second, { engines: scriptEngines(engine) });

        harnesses.push(third);
        await Bun.sleep(QUIET_MS);
        expect(notices(third)).toHaveLength(1);
        expect(engine.prompts.filter(prompt => prompt === withAttribution(content))).toHaveLength(1);
    });

    test('a restart interruption notice survives another restart before delivery', async () => {
        const { h, engine, root, spawn } = await setup({ timings: { ...SHORT_TIMINGS, noticeWindowMs: 10000 } });
        const parentGate = latch();
        const parent = await root('Plan the release', parentGate);
        const thread = await spawn(parent.run, 'Long job', held(latch()));
        parentGate.release();
        await waitFor(
            () => h.run(parent.run.id).status === 'succeeded' && thread.run().status === 'running',
            'parent rests and thread works'
        );
        const threadRunId = thread.run().id;
        await h.stop();
        const second = await restartHarness(h, { engines: scriptEngines(engine) });
        harnesses.push(second);
        expect(second.run(threadRunId).status).toBe('interrupted');
        await second.stop();
        const third = await restartHarness(second, { engines: scriptEngines(engine) });
        harnesses.push(third);
        const notices = () =>
            listItems(third.store.db, parent.run.id, 0).filter(
                item => item.body.kind === 'user' && item.body.from?.kind === 'threadNotice'
            );
        await waitFor(() => notices().length === 1, 'the recovered interruption notice');
        expect(notices().map(item => item.body)).toEqual([
            {
                kind: 'user',
                text: '',
                from: {
                    kind: 'threadNotice',
                    threads: [{ chatId: thread.threadId, title: 'Long job', outcome: 'interrupted' }],
                },
            },
        ]);
    });

    test('a notice in the batching window survives a restart', async () => {
        const { h, engine, root, spawn } = await setup({ timings: { ...SHORT_TIMINGS, noticeWindowMs: 10000 } });
        const gate = latch();
        const parent = await root('Plan the release', gate);
        const thread = await spawn(parent.run, 'Quick job', says('Quick answer'));
        gate.release();
        await waitFor(
            () => h.run(parent.run.id).status === 'succeeded' && thread.run().status === 'succeeded',
            'both turns to finish'
        );
        await h.stop();
        const restarted = await restartHarness(h, { engines: scriptEngines(engine) });
        harnesses.push(restarted);
        const notices = () =>
            listItems(restarted.store.db, parent.run.id, 0).filter(
                item => item.body.kind === 'user' && item.body.from?.kind === 'threadNotice'
            );
        await waitFor(
            () => notices().length === 1 && restarted.run(parent.run.id).status === 'succeeded',
            'the recovered notice to be answered'
        );
        expect(notices().map(item => item.body)).toEqual([
            {
                kind: 'user',
                text: '',
                from: {
                    kind: 'threadNotice',
                    threads: [finished(thread.threadId, 'Quick job', 'Quick answer')],
                },
            },
        ]);
        await restarted.stop();
        const again = await restartHarness(restarted, { engines: scriptEngines(engine) });
        harnesses.push(again);
        await Bun.sleep(QUIET_MS);
        expect(
            listItems(again.store.db, parent.run.id, 0).filter(
                item => item.body.kind === 'user' && item.body.from?.kind === 'threadNotice'
            )
        ).toHaveLength(1);
    });

    test('a notice that waits in the queue survives a restart, held with the queue of the parent the restart interrupted', async () => {
        const { h, engine, chatOf, root, spawn } = await setup();
        const parent = await root('Plan the release', latch());

        await spawn(parent.run, 'Quick job', says('Quick answer'));
        await waitFor(() => chatOf(parent.chat.id).queue?.length === 1, "the notice in the busy parent's queue");

        const waiting = chatOf(parent.chat.id).queue;

        await h.stop();

        const second = await restartHarness(h, { engines: scriptEngines(engine) });

        harnesses.push(second);
        expect(getChat(second.store.db, parent.chat.id)).toMatchObject({ queuePaused: 'failed', queue: waiting });
        expect(second.run(parent.run.id).status).toBe('interrupted');
    });

    test("a busy parent gets the notice in its queue, merged with the next of the same thread and with another thread's, and takes it as its next turn", async () => {
        const { h, engine, chatOf, root, spawn, on, noticesTo, bodies } = await setup();
        const gate = latch();
        const parent = await root('Plan the release', gate);
        const gateA = latch();
        const gateB = latch();
        const a = await spawn(parent.run, 'Job A', answers(gateA, 'A first'));
        const b = await spawn(parent.run, 'Job B', answers(gateB, 'B is done'));
        const queued = () => chatOf(parent.chat.id).queue ?? [];
        const threadsOf = (index = 0) => {
            const from = queued()[index]?.from;

            return from?.kind === 'threadNotice' ? from.threads : [];
        };

        gateA.release();
        await waitFor(() => queued().length === 1, "the notice to wait in the parent's queue");
        expect(queued()).toEqual([
            {
                id: expect.stringMatching(/^que_/),
                mode: 'queue',
                text: 'Thread "Job A" finished',
                content: `[Thread "Job A" (${a.threadId}) finished]\n\nA first\n\n${RULE}`,
                from: { kind: 'threadNotice', threads: [finished(a.threadId, 'Job A', 'A first')] },
                createdAt: expect.any(Number),
            },
        ]);

        const [{ id, createdAt }] = queued();

        // The same thread stops again: its entry is replaced, in the same item.
        on('Look again', says('A second'));
        h.ok('chat.send', { chatId: a.threadId, text: 'Look again' });
        await waitFor(() => threadsOf()[0]?.text === 'A second', 'the second notice of A to replace the first');
        expect(queued()).toHaveLength(1);

        // Another thread joins it.
        gateB.release();
        await waitFor(() => threadsOf().length === 2, 'B to join the notice');

        const content = `Threads that stopped:\n\n[Thread "Job A" (${a.threadId}) finished]\n\nA second\n\n[Thread "Job B" (${b.threadId}) finished]\n\nB is done\n\n${RULE}`;

        expect(queued()).toEqual([
            {
                id,
                mode: 'queue',
                text: '2 threads stopped',
                content,
                from: {
                    kind: 'threadNotice',
                    threads: [finished(a.threadId, 'Job A', 'A second'), finished(b.threadId, 'Job B', 'B is done')],
                },
                createdAt,
            },
        ]);
        expect(noticesTo(parent.chat.id)).toEqual([]);

        // Nothing steers the running turn: it goes when the parent rests.
        gate.release();
        await waitFor(
            () => engine.prompts.includes(withAttribution(content)) && h.run(parent.run.id).status === 'succeeded',
            "the parent's turn on the notice"
        );
        expect(chatOf(parent.chat.id).queue).toBeUndefined();
        expect(engine.steered).toEqual([]);
        expect(
            bodies(parent.run.id)
                .filter(body => body.kind === 'user')
                .at(-1)
        ).toEqual({
            kind: 'user',
            text: '',
            from: {
                kind: 'threadNotice',
                threads: [finished(a.threadId, 'Job A', 'A second'), finished(b.threadId, 'Job B', 'B is done')],
            },
        });
    });

    test('a queue a Stop holds keeps the notice, and so does the queue of a stopped parent that had nothing waiting, until the person sends it', async () => {
        const { h, engine, chatOf, root, spawn, noticesTo } = await setup();
        const gate = latch();
        const parent = await root('Plan the release', gate);
        const threadGate = latch();
        const thread = await spawn(parent.run, 'Check the cache', answers(threadGate, 'The cache is fine'));

        h.ok('chat.send', { chatId: parent.chat.id, text: 'Then do this' });
        h.ok('run.cancel', { runId: parent.run.id });
        await waitFor(() => h.run(parent.run.id).status === 'cancelled', 'the parent to stop');
        threadGate.release();
        await waitFor(() => (chatOf(parent.chat.id).queue ?? []).length === 2, 'the notice to join the held queue');
        await Bun.sleep(QUIET_MS);
        expect(chatOf(parent.chat.id)).toMatchObject({
            queuePaused: 'stopped',
            queue: [
                expect.objectContaining({ text: 'Then do this' }),
                expect.objectContaining({
                    text: 'Thread "Check the cache" finished',
                    from: expect.objectContaining({ kind: 'threadNotice' }),
                }),
            ],
        });
        expect(h.run(parent.run.id).status).toBe('cancelled');
        expect(noticesTo(parent.chat.id)).toEqual([]);

        // A parent stopped with nothing in its queue holds the notice all the same.
        const otherGate = latch();
        const other = await root('Plan the launch', otherGate);
        const otherThreadGate = latch();
        const otherThread = await spawn(other.run, 'Check the docs', answers(otherThreadGate, 'The docs are fine'));

        h.ok('run.cancel', { runId: other.run.id });
        await waitFor(() => h.run(other.run.id).status === 'cancelled', 'the other parent to stop');
        otherThreadGate.release();
        await waitFor(
            () => chatOf(other.chat.id).queue?.length === 1,
            "the notice to wait in the other parent's queue"
        );
        await Bun.sleep(QUIET_MS);
        expect(chatOf(other.chat.id).queuePaused).toBe('stopped');
        expect(h.run(other.run.id).status).toBe('cancelled');

        // The person sends it: the parent takes it as a turn.
        const content = `[Thread "Check the docs" (${otherThread.threadId}) finished]\n\nThe docs are fine\n\n${RULE}`;

        h.ok('chat.sendQueued', { chatId: other.chat.id, itemId: (chatOf(other.chat.id).queue ?? [])[0].id });
        await waitFor(
            () => engine.prompts.includes(withAttribution(content)) && h.run(other.run.id).status === 'succeeded',
            "the other parent's turn on the notice"
        );
        expect(noticesTo(other.chat.id)).toEqual([
            [finished(otherThread.threadId, 'Check the docs', 'The docs are fine')],
        ]);
        expect(thread.run().status).toBe('succeeded');
    });

    test('a parent that waits for background work gets the notice in its live session', async () => {
        const { h, engine, project, on, spawn, noticesTo, runOf } = await setup();
        const threadGate = latch();

        engine.sendAnswer = () => true;
        on('Watch the build', async function* (turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            yield { type: 'text', delta: 'Started the build', done: true };
            yield { type: 'background', items: [{ id: 'bg-1', kind: 'command', title: 'bun run build' }] };
            yield { type: 'done', result: 'Started the build' };

            for (let text = await turn.received(); text !== undefined; text = await turn.received()) {
                yield { type: 'text', delta: 'Noted', done: true };
                yield { type: 'done', result: 'Noted' };
            }
        });

        const { chat } = h.ok('chat.create', { projectId: project.id }) as { chat: Chat };

        h.ok('chat.send', { chatId: chat.id, text: 'Watch the build' });
        await waitFor(() => runOf(chat.id).status === 'waiting_background', 'the parent to wait for its build');

        const sessions = engine.turns.length;
        const thread = await spawn(runOf(chat.id), 'Check the cache', answers(threadGate, 'The cache is fine'));
        const content = `[Thread "Check the cache" (${thread.threadId}) finished]\n\nThe cache is fine\n\n${RULE}`;

        threadGate.release();
        await waitFor(
            () =>
                engine.sent.includes(withAttribution(content)) &&
                runOf(chat.id).status === 'waiting_background' &&
                runOf(chat.id).statusReason === 'Waiting for background work' &&
                noticesTo(chat.id).length === 1,
            'the notice in the live session'
        );
        // No new session for the parent: only the thread's turn started.
        expect(engine.turns).toHaveLength(sessions + 1);
        expect(engine.sent).toEqual([withAttribution(content)]);
    });

    test('an archived parent is told nothing', async () => {
        const { h, chatOf, root, spawn, on, noticesTo } = await setup();
        const gate = latch();
        const parent = await root('Plan the release', gate);
        const threadGate = latch();
        const thread = await spawn(parent.run, 'Check the cache', answers(threadGate, 'The cache is fine'));

        gate.release();
        threadGate.release();
        await waitFor(
            () =>
                noticesTo(parent.chat.id).length === 1 &&
                h.run(parent.run.id).status === 'succeeded' &&
                thread.run().status === 'succeeded',
            'the first notice to be answered'
        );
        h.ok('chat.setArchived', { chatId: parent.chat.id, archived: true });

        // The person writes to the archived thread, which brings only the thread back; its answer tells the archived parent nothing.
        on('Look again', says('Still fine'));
        h.ok('chat.send', { chatId: thread.threadId, text: 'Look again' });
        await waitFor(
            () => thread.run().status === 'succeeded' && thread.run().result === 'Still fine',
            "the thread's second answer"
        );
        await Bun.sleep(QUIET_MS);

        expect(chatOf(parent.chat.id).archivedAt).toBeGreaterThan(0);
        expect(chatOf(parent.chat.id).queue).toBeUndefined();
        expect(noticesTo(parent.chat.id)).toHaveLength(1);
    });

    test('a thread of a thread wakes its parent, whose answer wakes the chat above it', async () => {
        const { h, root, spawn, onPrompt, noticesTo } = await setup();
        const gate = latch();
        const middleGate = latch();
        const leafGate = latch();
        const parent = await root('Plan the release', gate);
        const middle = await spawn(parent.run, 'Middle job', held(middleGate, 'Middle started'));

        await waitFor(() => middle.run().status === 'running', 'the middle thread to run');

        const leaf = await spawn(middle.run(), 'Leaf job', answers(leafGate, 'Leaf result'));

        onPrompt(prompt => prompt.startsWith('[Thread "Leaf job"'), says('Middle relays: Leaf result'));
        gate.release();
        middleGate.release();
        await waitFor(
            () =>
                noticesTo(parent.chat.id).length === 1 &&
                h.run(parent.run.id).status === 'succeeded' &&
                middle.run().status === 'succeeded',
            "the middle thread's first notice"
        );

        leafGate.release();
        await waitFor(
            () => noticesTo(parent.chat.id).length === 2 && h.run(parent.run.id).status === 'succeeded',
            "the middle thread's answer to reach the top"
        );
        expect(noticesTo(middle.threadId)).toEqual([[finished(leaf.threadId, 'Leaf job', 'Leaf result')]]);
        expect(noticesTo(parent.chat.id)).toEqual([
            [finished(middle.threadId, 'Middle job', 'Middle started')],
            [finished(middle.threadId, 'Middle job', 'Middle relays: Leaf result')],
        ]);
    });
});

describe('thread_wait', () => {
    test('answers at once for a thread that is not working, waits for one that is, and gives up at its timeout', async () => {
        const { exec, root, spawn } = await setup();
        const parent = await root('Plan the release', latch());
        const quick = await spawn(parent.run, 'Quick job', says('Quick answer'));

        await waitFor(() => quick.run().status === 'succeeded', 'the quick thread to finish');

        let started = Date.now();

        expect(await exec(parent.run, 'thread_wait', { thread: quick.threadId })).toEqual({
            threadId: quick.threadId,
            title: 'Quick job',
            state: 'idle',
            text: 'Quick answer',
            open: [],
            timedOut: false,
        });
        expect(Date.now() - started).toBeLessThan(500);

        const lateGate = latch();
        const late = await spawn(parent.run, 'Late job', answers(lateGate, 'Late answer'));
        let answered = false;
        const waiting = exec(parent.run, 'thread_wait', { thread: late.threadId, timeoutSeconds: 10 }).finally(() => {
            answered = true;
        });

        await Bun.sleep(150);
        expect(answered).toBe(false);
        lateGate.release();
        expect(await waiting).toMatchObject({
            threadId: late.threadId,
            state: 'idle',
            text: 'Late answer',
            timedOut: false,
        });

        const slow = await spawn(parent.run, 'Slow job', held(latch(), 'Still at it'));

        await waitFor(() => slow.run().status === 'running', 'the slow thread to run');
        started = Date.now();
        expect(await exec(parent.run, 'thread_wait', { thread: slow.threadId, timeoutSeconds: 1 })).toMatchObject({
            state: 'working',
            text: 'Still at it',
            timedOut: true,
        });
        expect(Date.now() - started).toBeGreaterThanOrEqual(950);
    });

    test("answers at once for a thread that waits for the person's permission, ends with the caller's stop, and takes only threads below the caller", async () => {
        const { h, exec, root, spawn } = await setup();
        const parent = await root('Plan the release', latch());
        const asking = await spawn(parent.run, 'Ask the person');
        const withdraw = new AbortController();
        const asked = h.daemon.services.runs.askApproval(
            asking.run().id,
            {
                toolCallId: 'call-ls',
                title: 'Run ls',
                subject: { kind: 'command', command: 'ls' },
                decisions: ['allow_once', 'reject'],
                key: 'command:ls',
            },
            withdraw.signal
        );

        expect(await exec(parent.run, 'thread_wait', { thread: asking.threadId })).toMatchObject({
            state: 'asking',
            timedOut: false,
        });

        const busy = await spawn(parent.run, 'Busy job', held(latch()));
        const stop = new AbortController();
        const waiting = exec(parent.run, 'thread_wait', { thread: busy.threadId }, stop.signal);

        await Bun.sleep(50);
        stop.abort(new Error('The caller was stopped'));
        await expect(waiting).rejects.toThrow('The caller was stopped');

        await expect(exec(busy.run(), 'thread_wait', { thread: asking.threadId })).rejects.toThrow(/is not below you/);
        await expect(exec(busy.run(), 'thread_wait', { thread: parent.chat.id })).rejects.toThrow(/is not below you/);
        await expect(exec(parent.run, 'thread_wait', { thread: busy.threadId, timeoutSeconds: 0 })).rejects.toThrow(
            /Invalid input for thread_wait/
        );
        await expect(exec(parent.run, 'thread_wait', { thread: busy.threadId, timeoutSeconds: 601 })).rejects.toThrow(
            /Invalid input for thread_wait/
        );
        withdraw.abort();
        expect(await asked).toBeUndefined();
    });
});

describe('reading a thread instead of its notice', () => {
    test('a parent that waited for its thread is not told of that stop again, and is not woken for it', async () => {
        const { h, chatOf, exec, root, spawn, noticesTo } = await setup();
        const gate = latch();
        const parent = await root('Plan the release', gate);
        const threadGate = latch();
        const thread = await spawn(parent.run, 'Check the cache', answers(threadGate, 'The cache is fine'));
        const waiting = exec(parent.run, 'thread_wait', { thread: thread.threadId });

        threadGate.release();
        expect(await waiting).toMatchObject({ state: 'idle', text: 'The cache is fine', timedOut: false });
        await Bun.sleep(QUIET_MS);
        expect(chatOf(parent.chat.id).queue).toBeUndefined();

        gate.release();
        await waitFor(() => h.run(parent.run.id).status === 'succeeded', 'the parent to rest');
        await Bun.sleep(QUIET_MS);
        expect(noticesTo(parent.chat.id)).toEqual([]);
        expect(h.run(parent.run.id).result).toBe('working');
    });

    test("thread_output of the parent takes its thread out of the queued notice; a sibling's reading leaves it", async () => {
        const { chatOf, exec, root, spawn } = await setup();
        const parent = await root('Plan the release', latch());
        const gateA = latch();
        const gateB = latch();
        const a = await spawn(parent.run, 'Job A', answers(gateA, 'A is done'));
        const b = await spawn(parent.run, 'Job B', answers(gateB, 'B is done'));
        const sibling = await spawn(parent.run, 'Job C', held(latch()));
        const queued = () => chatOf(parent.chat.id).queue ?? [];

        await waitFor(() => sibling.run().status === 'running', 'the sibling to run');
        gateA.release();
        gateB.release();
        await waitFor(
            () => queued().length === 1 && queued()[0].text === '2 threads stopped',
            'both notices in the queue'
        );

        // A sibling reads A: the parent's notice stays whole.
        expect((await exec(sibling.run(), 'thread_output', { thread: a.threadId })).text).toBe('A is done');
        expect(queued()[0]).toMatchObject({ text: '2 threads stopped' });

        // The parent reads A: only B is left, with its own line and content.
        expect((await exec(parent.run, 'thread_output', { thread: a.threadId })).text).toBe('A is done');
        expect(queued()).toEqual([
            expect.objectContaining({
                text: 'Thread "Job B" finished',
                content: `[Thread "Job B" (${b.threadId}) finished]\n\nB is done\n\n${RULE}`,
                from: { kind: 'threadNotice', threads: [finished(b.threadId, 'Job B', 'B is done')] },
            }),
        ]);

        // And then B: the notice is gone.
        await exec(parent.run, 'thread_output', { thread: b.threadId });
        expect(chatOf(parent.chat.id).queue).toBeUndefined();
    });

    test('a read that finds the thread at work again leaves the notice of its stop, whose answer the read did not have', async () => {
        const { h, chatOf, exec, root, spawn, on, bodies } = await setup();
        const parent = await root('Plan the release', latch());
        const threadGate = latch();
        const thread = await spawn(parent.run, 'Check the cache', answers(threadGate, 'The cache is fine'));
        const queued = () => chatOf(parent.chat.id).queue ?? [];
        const notice: MessageSource = {
            kind: 'threadNotice',
            threads: [finished(thread.threadId, 'Check the cache', 'The cache is fine')],
        };

        // The thread's next message waits in its queue, so the thread is at work again in the moment its turn ends.
        on('Look again', held(latch(), 'Looking again'));
        h.ok('chat.send', { chatId: thread.threadId, text: 'Look again' });
        expect(chatOf(thread.threadId).queue).toHaveLength(1);

        const waiting = exec(parent.run, 'thread_wait', { thread: thread.threadId });

        threadGate.release();
        expect(await waiting).toMatchObject({ state: 'working', text: null, timedOut: false });
        await waitFor(() => queued().length === 1, "the notice in the busy parent's queue");
        expect(queued()[0].from).toEqual(notice);

        // Reading it while it works shows the new turn's words, not the answer: the notice stays too.
        await waitFor(
            () => bodies(thread.run().id).some(body => body.kind === 'assistant' && body.text === 'Looking again'),
            "the thread's next turn to speak"
        );
        expect(await exec(parent.run, 'thread_output', { thread: thread.threadId })).toMatchObject({
            state: 'working',
            text: 'Looking again',
        });
        expect(queued().map(item => item.from)).toEqual([notice]);
    });
});

describe('worktree_name', () => {
    const id8 = (chatId: string) => chatId.slice(-8);

    test('renames the branch of the worktree a chat was made with where it stands, once: the folder, the session and the stream of the chat are the same', async () => {
        const { h, project, store, chatOf, turnOf, exec, root } = await setup();
        const gate = latch();
        const parent = await root('Fix the login', gate, { workspace: { mode: 'new' } });
        const { path, branch: placeholder } = parent.chat.workspace!;

        // The chat is told to name its branch, in the very turn that made the worktree.
        expect(placeholder).toBe(`clowdy/${id8(parent.chat.id)}`);
        expect(framed(turnOf('Fix the login')?.systemPrompt)).toContain('clowdy worktree name');

        const named = await exec(parent.run, 'worktree_name', { name: 'Fix login redirect!' });

        expect(named).toMatchObject({ branch: 'clowdy/fix-login-redirect', previous: placeholder });
        // Git moved the branch under the worktree: nothing else did.
        expect(git(path, 'branch', '--show-current')).toBe('clowdy/fix-login-redirect');
        expect(git(project.path, 'branch', '--list', placeholder!)).toBe('');
        expect(chatOf(parent.chat.id).workspace).toMatchObject({
            path,
            branch: 'clowdy/fix-login-redirect',
            ready: true,
        });
        expect(getWorkspace(store.db, parent.chat.workspace!.id)?.branch).toBe('clowdy/fix-login-redirect');
        expect(h.run(parent.run.id).status).toBe('running');

        // Once: the command is gone for a chat whose branch has a name, and the next turn does not ask for one, and says the new name.
        await expect(exec(h.run(parent.run.id), 'worktree_name', { name: 'Again' })).rejects.toThrow(
            'has no worktree_name tool'
        );
        gate.release();
        await waitFor(() => h.run(parent.run.id).status === 'succeeded', 'the turn to end');
        h.ok('chat.send', { chatId: parent.chat.id, text: 'Go on' });
        await waitFor(() => turnOf('Go on'), 'the next turn');

        expect(framed(turnOf('Go on')?.systemPrompt)).not.toContain('clowdy worktree name');
        expect(turnOf('Go on')?.systemPrompt).toContain('on the branch clowdy/fix-login-redirect');
        expect(turnOf('Go on')?.cwd).toBe(path);
    });

    test("keeps the worktree's removal working on the new name: the branch that goes with the chat is the renamed one", async () => {
        const { h, project, root, exec } = await setup();
        const gate = latch();
        const parent = await root('Fix the login', gate, { workspace: { mode: 'new' } });
        const { path } = parent.chat.workspace!;

        await exec(parent.run, 'worktree_name', { name: 'cleanup-me' });
        gate.release();
        await waitFor(() => h.run(parent.run.id).status === 'succeeded', 'the turn to end');
        // Nothing is committed in it, so its work is in the base and it may go with the chat.
        await h.okAsync('chat.delete', { chatId: parent.chat.id, removeWorkspace: true });

        expect(existsSync(path)).toBe(false);
        expect(git(project.path, 'branch', '--list', 'clowdy/cleanup-me')).toBe('');
    });

    test("adds the end of the chat's id when the name is taken, and refuses words with no letter in English, a branch that was pushed, and a worktree on another branch", async () => {
        const { project, exec, root } = await setup();
        const first = await root('Fix the login', latch(), { workspace: { mode: 'new' } });
        const second = await root('Fix the logout', latch(), { workspace: { mode: 'new' } });
        const third = await root('Fix the profile', latch(), { workspace: { mode: 'new' } });
        const fourth = await root('Fix the cart', latch(), { workspace: { mode: 'new' } });

        await exec(first.run, 'worktree_name', { name: 'fix-auth' });

        const taken = await exec(second.run, 'worktree_name', { name: 'fix-auth' });

        expect(taken.branch).toBe(`clowdy/fix-auth-${id8(second.chat.id).slice(-4).toLowerCase()}`);
        await expect(exec(third.run, 'worktree_name', { name: 'Починить вход' })).rejects.toMatchObject({
            code: 'invalid',
            message: expect.stringContaining('words in English'),
        });

        // The branch has an upstream: a new name would leave the remote's behind.
        git(project.path, 'config', `branch.${third.chat.workspace!.branch}.remote`, 'origin');
        await expect(exec(third.run, 'worktree_name', { name: 'fix-profile' })).rejects.toMatchObject({
            code: 'invalid',
            message: expect.stringContaining('has an upstream'),
        });

        // The agent moved to a branch of its own: the one the worktree was made with is not what it is on.
        git(fourth.chat.workspace!.path, 'switch', '-q', '-c', 'mine');
        await expect(exec(fourth.run, 'worktree_name', { name: 'fix-cart' })).rejects.toMatchObject({
            code: 'invalid',
            message: expect.stringContaining('not on clowdy/'),
        });
    });

    test("moves the base of a thread's own worktree, which was started from the branch that is renamed, so the thread can be merged, removed and made again", async () => {
        const { h, project, store, chatOf, root, spawn, exec } = await setup();
        const gate = latch();
        const parent = await root('Fix the login', gate, { workspace: { mode: 'new' } });
        const placeholder = parent.chat.workspace!.branch!;
        const threadGate = latch();
        const thread = await spawn(parent.run, 'Rework the importer', held(threadGate), {
            worktree: true,
            base: placeholder,
        });
        const rowOf = () => getWorkspace(store.db, chatOf(thread.threadId).workspace!.id)!;

        expect(rowOf().base).toBe(placeholder);

        await exec(parent.run, 'worktree_name', { name: 'fix-login' });

        // The thread's row has the renamed branch for its base, and says so in what the parent reads of it.
        expect(rowOf().base).toBe('clowdy/fix-login');
        expect(git(thread.worktree!.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(thread.worktree!.branch);

        gate.release();
        threadGate.release();
        await waitFor(
            () => h.run(parent.run.id).status === 'succeeded' && thread.run().status === 'succeeded',
            'both turns to end'
        );
        // Its work is in the base (nothing was committed), so the thread's own worktree may go with it, as it could not when the base was a name that was gone.
        await h.okAsync('chat.delete', { chatId: thread.threadId, removeWorkspace: true });

        expect(existsSync(thread.worktree!.path)).toBe(false);
        expect(git(project.path, 'branch', '--list', thread.worktree!.branch)).toBe('');
    });

    test('goes on when git renames the branch and then fails on its settings, takes a prefix with a slash, and refuses a branch a remote has', async () => {
        const { project, root, exec } = await setup();
        const slashed = await root('Fix the login', latch(), {
            workspace: { mode: 'new', branchPrefix: 'max/threads' },
        });
        const locked = await root('Fix the logout', latch(), { workspace: { mode: 'new' } });
        const pushed = await root('Fix the profile', latch(), { workspace: { mode: 'new' } });

        expect((await exec(slashed.run, 'worktree_name', { name: 'fix-it' })).branch).toBe('max/threads/fix-it');

        // Another git holds the repository's config: the ref is renamed and the command fails after it. The branch is what counts.
        writeFileSync(join(project.path, '.git', 'config.lock'), '');

        try {
            expect((await exec(locked.run, 'worktree_name', { name: 'fix-out' })).branch).toBe('clowdy/fix-out');
            expect(git(locked.chat.workspace!.path, 'branch', '--show-current')).toBe('clowdy/fix-out');
        } finally {
            rmSync(join(project.path, '.git', 'config.lock'));
        }

        // Pushed with no -u: no upstream is set, but the remote's branch is there under the old name.
        git(project.path, 'update-ref', `refs/remotes/origin/${pushed.chat.workspace!.branch}`, 'HEAD');
        await expect(exec(pushed.run, 'worktree_name', { name: 'fix-profile' })).rejects.toMatchObject({
            code: 'invalid',
            message: expect.stringContaining('A remote has a branch called'),
        });
    });

    test("is for a chat the person started in a worktree Clowdy made for it: not for a chat in the folder itself, a found worktree, a thread, or one that shares its parent's", async () => {
        const { project, exec, root, spawn } = await setup();
        const plain = await root('Plan the release', latch());
        const found = join(tempDir('worktree-name'), 'found');

        git(project.path, 'worktree', 'add', '-q', '-b', 'found', found);

        const inFound = await root('Read the importer', latch(), { workspace: { mode: 'existing', path: found } });
        const own = await root('Fix the login', latch(), { workspace: { mode: 'new' } });
        const thread = await spawn(own.run, 'Rework the importer', held(latch()), { worktree: true });
        const sharing = await spawn(own.run, 'Read the parser');

        for (const run of [plain.run, inFound.run, thread.run(), sharing.run()]) {
            await expect(exec(run, 'worktree_name', { name: 'whatever' })).rejects.toThrow('has no worktree_name tool');
        }

        // A thread's branch is what its parent was told when it started it, so a name from the thread would leave the parent with one that is gone.
        expect(thread.worktree?.branch).toBe(`clowdy/${id8(thread.threadId)}`);
        await expect(exec(own.run, 'worktree_name', { name: 'fix-login' })).resolves.toMatchObject({
            branch: 'clowdy/fix-login',
        });
    });
});

describe('thread_spawn with a worktree', () => {
    /** The part of a chat's id its worktree and branch are named after. */
    const id8 = (chatId: string) => chatId.slice(-8);

    test('keeps the prefix after a daemon restart', async () => {
        const { h, engine, project, on } = await setup();
        on('After restart', held(latch()));
        h.ok('settings.setBranchPrefix', { prefix: 'team/alice' });
        await h.stop();
        const restarted = await restartHarness(h, { engines: scriptEngines(engine) });
        harnesses.push(restarted);
        expect((await (await restarted.fetch('/v1/snapshot')).json()).branchPrefix).toBe('team/alice');
        const { chat } = restarted.ok('chat.create', { projectId: project.id });
        restarted.ok('chat.send', { chatId: chat.id, text: 'After restart' });
        await waitFor(() => {
            const current = getChat(restarted.store.db, chat.id);
            return current?.orchestratorRunId && restarted.run(current.orchestratorRunId).status === 'running';
        }, 'parent to start');
        const current = getChat(restarted.store.db, chat.id)!;
        const run = restarted.run(current.orchestratorRunId!);
        const thread = await restarted.daemon.services.threads.spawn(run, {
            prompt: 'After restart thread',
            worktree: true,
            branch: 'persisted',
        });
        await waitFor(() => existsSync(thread.worktree!.path), 'worktree to be made');
        expect(git(thread.worktree!.path, 'branch', '--show-current')).toBe('team/alice/persisted');
    });

    test('uses the configured prefix for project and nested threads, collisions and later changes', async () => {
        const { h, project, root, spawn, exec } = await setup();
        const parent = await root('Plan prefix test', latch());
        const saved = new Map([['clowdy:branch-prefix', '"team/alice"']]);
        const preference = new BranchPrefixPreference({
            getItem: key => saved.get(key) ?? null,
            setItem: (key, value) => {
                saved.set(key, value);
            },
        });
        await preference.connect(undefined, async prefix => {
            const response = await h.fetch('/v1/commands', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ type: 'settings.setBranchPrefix', prefix, requestId: crypto.randomUUID() }),
            });
            return ((await response.json()) as { ok: boolean }).ok ? 'ok' : 'refused';
        });
        git(project.path, 'branch', 'team/alice/inspect-cache');
        const first = await spawn(parent.run, 'Inspect cache', held(latch()), {
            worktree: true,
            title: 'Inspect cache',
        });
        expect(first.worktree?.branch).toBe(`team/alice/inspect-cache-${id8(first.threadId).slice(-4).toLowerCase()}`);
        expect(git(first.worktree!.path, 'branch', '--show-current')).toBe(first.worktree!.branch);
        const nested = await spawn(first.run(), 'Nested work', held(latch()), { worktree: true, branch: 'nested' });
        expect(nested.worktree).toMatchObject({ branch: 'team/alice/nested', base: 'main' });
        expect(git(nested.worktree!.path, 'branch', '--show-current')).toBe('team/alice/nested');
        await expect(
            exec(parent.run, 'thread_spawn', { prompt: 'Collision', worktree: true, branch: 'nested' })
        ).rejects.toMatchObject({ code: 'invalid' });
        preference.setValue('');
        await waitFor(
            () =>
                h.store.db
                    .query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'branchPrefix'")
                    .get()?.value === 'clowdy',
            'prefix delivery'
        );
        const next = await spawn(parent.run, 'Default work', held(latch()), { worktree: true, branch: 'default-work' });
        expect(git(next.worktree!.path, 'branch', '--show-current')).toBe('clowdy/default-work');
        expect(git(first.worktree!.path, 'branch', '--show-current')).toBe(first.worktree!.branch);
    });

    test("gives the thread a worktree of its own on a branch of its own from the default branch, which its first turn makes and its agent works in, while one without it works in its parent's place", async () => {
        const { h, project, store, chatOf, runOf, bodies, turnOf, root, spawn } = await setup();
        const parent = await root('Plan the release', latch());
        const own = await spawn(parent.run, 'Rework the importer', held(latch()), { worktree: true });
        const plain = await spawn(parent.run, 'Read the importer');
        const path = join(h.config.workspacesDir, 'repo', id8(own.threadId), 'repo');
        const branch = `clowdy/${id8(own.threadId)}`;
        const folderId = getProject(store.db, project.id)!.folders[0].id;

        // The answer says where the thread is and what to merge; the parent is told that bringing the branch back is its job.
        expect(own.worktree).toEqual({ path, branch, base: 'main' });
        expect(own.note).toContain(`its own git worktree at ${path}, on the branch ${branch}, started from main`);
        expect(own.note).toContain('Bringing the work back is yours');
        expect(plain.worktree).toBeUndefined();

        // Its own row, pinned to the folder, made by the thread's first turn.
        expect(chatOf(own.threadId).workspace).toEqual({
            id: expect.stringMatching(/^wks_/),
            folderId,
            path,
            branch,
            managed: true,
            ready: true,
        });
        expect(chatOf(own.threadId).folderId).toBe(folderId);
        expect(getWorkspace(store.db, chatOf(own.threadId).workspace!.id)).toMatchObject({
            projectId: project.id,
            folderId,
            path,
            branch,
            base: 'main',
            managed: true,
        });
        expect(git(project.path, 'worktree', 'list')).toContain(path.replaceAll('\\', '/'));
        expect(git(path, 'branch', '--show-current')).toBe(branch);
        expect(git(path, 'rev-parse', 'HEAD')).toBe(git(project.path, 'rev-parse', 'main'));

        // The thread's stream starts with the message and the `Prepare workspace` item, which has git's lines.
        const items = bodies(runOf(own.threadId).id);

        expect(items.slice(0, 2).map(item => item.kind)).toEqual(['user', 'tool']);
        expect(items[1]).toMatchObject({
            kind: 'tool',
            name: WORKSPACE_TOOL,
            state: 'done',
            input: { path, branch, base: 'main' },
            output: expect.stringContaining(`new branch '${branch}'`),
        });

        // Its agent works there, is told so, and is told what is left to its parent; the main checkout is not handed to it.
        expect(turnOf('Rework the importer')).toMatchObject({
            cwd: path,
            additionalDirectories: [join(project.path, '.git')],
        });
        expect(turnOf('Rework the importer')?.systemPrompt).toContain(path);
        expect(turnOf('Rework the importer')?.systemPrompt).toContain(branch);
        expect(turnOf('Rework the importer')?.systemPrompt).toContain(toldOf(parent.chat, 'main'));

        // One without the option is where its parent is, with no worktree and no word of one.
        expect(chatOf(plain.threadId)).not.toHaveProperty('workspace');
        expect(turnOf('Read the importer')?.cwd).toBe(project.path);
        expect(turnOf('Read the importer')?.systemPrompt).toContain(toldOf(parent.chat));
        expect(listWorkspacesOfProject(store.db, project.id)).toHaveLength(1);
    });

    test("knows a worktree is the thread's own by the folder the thread's id names, whatever its branch is called, and the parent's shared one is not", async () => {
        const { h, project, store, chatOf, turnOf, root, spawn, on } = await setup();
        const parent = await root('Plan the release', latch(), { workspace: { mode: 'new', branchPrefix: 'max' } });
        const mine = parent.chat.workspace!;

        expect(mine.branch).toBe(`max/${id8(parent.chat.id)}`);

        // A thread that shares the parent's worktree stands in the folder of the parent's id: not its own.
        const sharing = await spawn(parent.run, 'Read the importer');

        expect(chatOf(sharing.threadId).workspace).toEqual(mine);
        expect(turnOf('Read the importer')?.systemPrompt).toContain(toldOf(parent.chat));

        // One that asks for a worktree of its own gets the daemon's own prefix (a thread has no say in the app's setting), and is told it is its own.
        const own = await spawn(parent.run, 'Rework the importer', held(latch()), { worktree: true });

        expect(own.worktree?.branch).toBe(`clowdy/${id8(own.threadId)}`);
        expect(turnOf('Rework the importer')?.systemPrompt).toContain(toldOf(parent.chat, 'main'));

        // A thread whose worktree was made with another prefix is recognised the same way: it stands in the folder of its id.
        const chat = createChat(
            store,
            {
                projectId: project.id,
                title: 'Rework the parser',
                parentChatId: parent.chat.id,
                folderId: mine.folderId,
                workspace: { mode: 'new', branchPrefix: 'max/threads' },
                repository: await readRepository(
                    getProject(store.db, project.id)!.folders.find(folder => folder.id === mine.folderId)!
                ),
            },
            h.config
        );

        expect(chat.workspace?.branch).toBe(`max/threads/${id8(chat.id)}`);
        on('Rework the parser', held(latch()));
        h.ok('chat.send', { chatId: chat.id, text: 'Rework the parser' });
        await waitFor(() => turnOf('Rework the parser'), 'the turn of the thread on its worktree');
        expect(turnOf('Rework the parser')?.systemPrompt).toContain(toldOf(parent.chat, 'main'));
        expect(getWorkspace(store.db, chat.workspace!.id)).toMatchObject({
            branch: chat.workspace!.branch!,
            managed: true,
        });
    });

    test('starts from an explicitly selected parent branch, with its commits and none of its uncommitted files, and the branch comes back with a merge by the parent', async () => {
        const { h, store, chatOf, turnOf, root, spawn } = await setup();
        const parent = await root('Plan the release', latch(), { workspace: { mode: 'new' } });
        const mine = parent.chat.workspace!;
        const sibling = await spawn(parent.run, 'Read the importer');

        // The parent commits in its worktree and leaves a file uncommitted.
        writeFileSync(join(mine.path, 'parent.txt'), 'parent work\n');
        git(mine.path, 'add', 'parent.txt');
        git(mine.path, 'commit', '-q', '-m', 'Parent work');
        writeFileSync(join(mine.path, 'wip.txt'), 'not committed\n');

        const own = await spawn(parent.run, 'Rework the importer', held(latch()), {
            worktree: true,
            base: mine.branch,
        });
        const path = join(h.config.workspacesDir, 'repo', id8(own.threadId), 'repo');
        const branch = `clowdy/${id8(own.threadId)}`;

        expect(own.worktree).toEqual({ path, branch, base: mine.branch! });
        expect(chatOf(own.threadId).workspace).toMatchObject({
            id: expect.not.stringMatching(mine.id),
            path,
            branch,
            managed: true,
            ready: true,
        });
        expect(getWorkspace(store.db, chatOf(own.threadId).workspace!.id)?.base).toBe(mine.branch!);
        expect(chatOf(own.threadId).folderId).toBe(mine.folderId);
        expect(turnOf('Rework the importer')?.cwd).toBe(path);
        expect(readFileSync(join(path, 'parent.txt'), 'utf8')).toBe('parent work\n');
        expect(existsSync(join(path, 'wip.txt'))).toBe(false);
        expect(git(path, 'rev-parse', 'HEAD')).toBe(git(mine.path, 'rev-parse', 'HEAD'));

        // The sibling that asked for no worktree is in the parent's, which the thread with its own is not.
        expect(chatOf(sibling.threadId).workspace).toEqual(mine);
        expect(chatsOfWorkspace(store.db, mine.id)).toEqual([parent.chat.id, sibling.threadId]);
        expect(turnOf('Read the importer')?.cwd).toBe(mine.path);

        // The parent's tree is as it was. What the thread commits stays on its branch until the parent merges it, which is the parent's job.
        expect(git(mine.path, 'status', '--porcelain')).toBe('?? wip.txt');
        writeFileSync(join(path, 'thread.txt'), 'thread work\n');
        git(path, 'add', 'thread.txt');
        git(path, 'commit', '-q', '-m', 'Thread work');
        expect(existsSync(join(mine.path, 'thread.txt'))).toBe(false);
        git(mine.path, 'merge', '--no-edit', branch);
        expect(readFileSync(join(mine.path, 'thread.txt'), 'utf8')).toBe('thread work\n');
        expect(h.run(parent.run.id).status).toBe('running');
    });

    test('starts from the branch the parent has checked out in the folder itself, not from the default branch', async () => {
        const { project, store, chatOf, turnOf, root, spawn } = await setup();
        const parent = await root('Plan the release', latch());

        // The parent works in the project's own folder, which is on a feature branch with a commit of its own: the thread builds on that.
        git(project.path, 'switch', '-q', '-c', 'feature/checkout');
        writeFileSync(join(project.path, 'feature.txt'), 'feature work\n');
        git(project.path, 'add', 'feature.txt');
        git(project.path, 'commit', '-q', '-m', 'Feature work');

        const own = await spawn(parent.run, 'Rework the importer', held(latch()), { worktree: true });

        expect(own.worktree).toMatchObject({ base: 'feature/checkout' });
        expect(getWorkspace(store.db, chatOf(own.threadId).workspace!.id)?.base).toBe('feature/checkout');
        expect(readFileSync(join(own.worktree!.path, 'feature.txt'), 'utf8')).toBe('feature work\n');
        expect(turnOf('Rework the importer')?.cwd).toBe(own.worktree!.path);

        // On a detached HEAD there is no branch to say, and the repository's default one stands.
        git(project.path, 'switch', '-q', '--detach');

        const other = await spawn(parent.run, 'Rework the parser', held(latch()), { worktree: true });

        expect(other.worktree).toMatchObject({ base: 'main' });
    });

    test('starts from the base it is given, a branch of the repository, and is refused for one that is not', async () => {
        const { project, root, spawn, exec } = await setup();
        const parent = await root('Plan the release', latch());

        git(project.path, 'branch', 'release/2');

        const own = await spawn(parent.run, 'Rework the importer', held(latch()), {
            worktree: true,
            base: 'release/2',
        });

        expect(own.worktree).toMatchObject({ base: 'release/2' });
        await expect(
            exec(parent.run, 'thread_spawn', { prompt: 'Nope', worktree: true, base: 'nowhere' })
        ).rejects.toMatchObject({
            code: 'invalid',
            message: expect.stringContaining('nowhere is not a branch of this repository'),
        });
        // The options go with the worktree: without it there is no branch to start or to name.
        await expect(exec(parent.run, 'thread_spawn', { prompt: 'Nope', base: 'main' })).rejects.toMatchObject({
            code: 'invalid',
            message: expect.stringContaining('they go with worktree'),
        });
        await expect(exec(parent.run, 'thread_spawn', { prompt: 'Nope', branch: 'x' })).rejects.toMatchObject({
            code: 'invalid',
            message: expect.stringContaining('they go with worktree'),
        });
    });

    test("names the branch after the thread's title, in the folder the thread's id names, and has the thread know the worktree is its own", async () => {
        const { h, project, store, chatOf, turnOf, root, spawn } = await setup();
        const parent = await root('Plan the release', latch());
        const own = await spawn(parent.run, 'Rework the importer', held(latch()), {
            worktree: true,
            title: 'Fix the login redirect!',
        });
        const path = join(h.config.workspacesDir, 'repo', id8(own.threadId), 'repo');

        // The branch has the title's words; the folder has the id, and is where the agent works.
        expect(own.worktree).toEqual({ path, branch: 'clowdy/fix-the-login-redirect', base: 'main' });
        expect(git(path, 'branch', '--show-current')).toBe('clowdy/fix-the-login-redirect');
        expect(getWorkspace(store.db, chatOf(own.threadId).workspace!.id)).toMatchObject({
            path,
            branch: 'clowdy/fix-the-login-redirect',
        });
        expect(turnOf('Rework the importer')?.cwd).toBe(path);
        expect(turnOf('Rework the importer')?.systemPrompt).toContain(toldOf(parent.chat, 'main'));
        expect(listWorkspacesOfProject(store.db, project.id)).toHaveLength(1);
    });

    test('keeps the id for a branch name when the title has no words in ASCII, cuts a long one at a word, and tells two threads with one title apart', async () => {
        const { root, spawn } = await setup();
        const parent = await root('Plan the release', latch());
        const russian = await spawn(parent.run, 'Rework the importer', held(latch()), {
            worktree: true,
            title: 'Починить редирект',
        });
        const long = await spawn(parent.run, 'Rework the parser', held(latch()), {
            worktree: true,
            title: 'Rework the importer so that it reads the long files in small pieces and keeps going',
        });
        const first = await spawn(parent.run, 'Check the cache', held(latch()), {
            worktree: true,
            title: 'Check the cache',
        });
        const second = await spawn(parent.run, 'Check the cache again', held(latch()), {
            worktree: true,
            title: 'Check the cache',
        });

        expect(russian.worktree?.branch).toBe(`clowdy/${id8(russian.threadId)}`);
        // Cut at a word, leaving room for the end of the id that tells a second thread with the same title apart.
        expect(long.worktree?.branch).toBe('clowdy/rework-the-importer-so-that-it-reads-the');
        expect(first.worktree?.branch).toBe('clowdy/check-the-cache');
        expect(second.worktree?.branch).toBe(`clowdy/check-the-cache-${id8(second.threadId).slice(-4).toLowerCase()}`);
    });

    test('takes the branch name the caller gives, refuses one git would not like or one that is taken, and leaves nothing behind', async () => {
        const { project, store, root, spawn, exec } = await setup();
        const parent = await root('Plan the release', latch());
        const own = await spawn(parent.run, 'Rework the importer', held(latch()), {
            worktree: true,
            title: 'Anything',
            branch: 'importer-rework',
        });
        const rows = () => listWorkspacesOfProject(store.db, project.id).length;

        // The explicit name wins over the title.
        expect(own.worktree?.branch).toBe('clowdy/importer-rework');
        expect(rows()).toBe(1);

        for (const [branch, message] of [
            ['importer-rework', 'The branch name clowdy/importer-rework is taken'],
            ['Fix Login', 'lower-case letters'],
            ['x'.repeat(60), 'longer than 48'],
            ['two..dots', 'two dots'],
        ] as const) {
            await expect(
                exec(parent.run, 'thread_spawn', { prompt: 'Nope', worktree: true, branch })
            ).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining(message) });
        }

        expect(rows()).toBe(1);
    });

    test('does not take a name that has branches below it, or that a worktree still to be made is below or above of: a name derived from a title gives way, one that was given is refused', async () => {
        const { project, root, spawn, exec } = await setup();
        const parent = await root('Plan the release', latch());

        // `clowdy/fix/login` exists, so `clowdy/fix` cannot be made (git keeps a branch as a file).
        git(project.path, 'branch', 'clowdy/fix/login');

        const derived = await spawn(parent.run, 'Rework the importer', held(latch()), { worktree: true, title: 'Fix' });

        expect(derived.worktree?.branch).toBe(`clowdy/fix-${id8(derived.threadId).slice(-4).toLowerCase()}`);
        await expect(
            exec(parent.run, 'thread_spawn', { prompt: 'Nope', worktree: true, branch: 'fix' })
        ).rejects.toMatchObject({
            code: 'invalid',
            message: expect.stringContaining('The branch name clowdy/fix is taken'),
        });

        // A thread that is not made yet (a worktree row with its branch) counts as well, above and below.
        await expect(
            exec(parent.run, 'thread_spawn', { prompt: 'Nope', worktree: true, branch: 'fix-here' })
        ).resolves.toBeDefined();
        await expect(
            exec(parent.run, 'thread_spawn', { prompt: 'Nope', worktree: true, branch: 'fix-here' })
        ).rejects.toMatchObject({
            code: 'invalid',
            message: expect.stringContaining('The branch name clowdy/fix-here is taken'),
        });
    });

    test('reads an empty base or branch as left out, takes a base for a parent on a detached HEAD, and does not take the name of a device Windows keeps', async () => {
        const { project, root, spawn, exec } = await setup();
        const parent = await root('Plan the release', latch(), { workspace: { mode: 'new' } });
        const own = await spawn(parent.run, 'Rework the importer', held(latch()), {
            worktree: true,
            base: '',
            branch: '',
        });

        expect(own.worktree).toMatchObject({ base: expect.any(String), branch: `clowdy/${id8(own.threadId)}` });
        // Left out with no worktree it is no refusal either: an empty string says nothing.
        await expect(
            exec(parent.run, 'thread_spawn', { prompt: 'Plain', base: '', branch: '' })
        ).resolves.toBeDefined();

        // A detached parent does not affect the default; an explicit base still wins.
        git(parent.chat.workspace!.path, 'switch', '-q', '--detach');
        const defaulted = await spawn(parent.run, 'Default checkout', held(latch()), { worktree: true });
        expect(defaulted.worktree).toMatchObject({ base: 'main' });

        const based = await spawn(parent.run, 'Rework the parser', held(latch()), { worktree: true, base: 'main' });

        expect(based.worktree).toMatchObject({ base: 'main' });

        // `con` is a device on Windows: a title of it takes the end of the id, a name that was given is refused.
        const device = await spawn(parent.run, 'Rework the cache', held(latch()), {
            worktree: true,
            base: 'main',
            title: 'Con',
        });

        expect(device.worktree?.branch).toBe(`clowdy/con-${id8(device.threadId).slice(-4).toLowerCase()}`);
        await expect(
            exec(parent.run, 'thread_spawn', { prompt: 'Nope', worktree: true, base: 'main', branch: 'nul' })
        ).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('device') });
        expect(project.path).toBeDefined();
    });

    test('is refused with cwd or by a caller that works in a folder named with cwd, leaving nothing behind', async () => {
        const { project, store, exec, root, spawn } = await setup();
        const parent = await root('Plan the release', latch(), { workspace: { mode: 'new' } });
        const folder = tempDir('clowdy-thread-cwd');
        const listed = async () =>
            (await exec(parent.run, 'thread_list')).threads.map((entry: { threadId: string }) => entry.threadId);
        const refused = async (input: Record<string, unknown>, message: RegExp) => {
            await expect(exec(parent.run, 'thread_spawn', { prompt: 'Nope', ...input })).rejects.toMatchObject({
                code: 'invalid',
                message: expect.stringMatching(message),
            });
            expect(await listed()).toEqual([]);
            expect(listWorkspacesOfProject(store.db, project.id)).toHaveLength(1);
        };

        // Two ways to say where the thread works.
        await refused(
            { worktree: true, cwd: folder },
            /^worktree and cwd both say where the thread works, so give one/
        );
        await refused({ worktree: true, cwd: 'relative/path' }, /^worktree and cwd both say where the thread works/);

        // A thread that works where its parent named has no branch of its own to start another from.
        const named = await spawn(parent.run, 'Look elsewhere', held(latch()), { cwd: folder });

        await expect(exec(named.run(), 'thread_spawn', { prompt: 'Nested', worktree: true })).rejects.toMatchObject({
            code: 'invalid',
            message: expect.stringContaining('named with cwd'),
        });
    });

    test('can explicitly start from the branch the parent has checked out now', async () => {
        const { h, store, chatOf, turnOf, root, spawn } = await setup();
        const parent = await root('Plan the release', latch(), { workspace: { mode: 'new' } });
        const mine = parent.chat.workspace!;

        // The parent's agent branches off in its worktree and commits there; the row still says the branch the worktree was made on.
        git(mine.path, 'switch', '-q', '-c', 'feature/mine');
        writeFileSync(join(mine.path, 'parent.txt'), 'parent work\n');
        git(mine.path, 'add', 'parent.txt');
        git(mine.path, 'commit', '-q', '-m', 'Parent work');

        const own = await spawn(parent.run, 'Rework the importer', held(latch()), {
            worktree: true,
            base: 'feature/mine',
        });

        expect(chatOf(parent.chat.id).workspace?.branch).toBe(mine.branch);
        expect(own.worktree).toMatchObject({ base: 'feature/mine' });
        expect(getWorkspace(store.db, chatOf(own.threadId).workspace!.id)?.base).toBe('feature/mine');
        expect(readFileSync(join(own.worktree!.path, 'parent.txt'), 'utf8')).toBe('parent work\n');
        expect(git(own.worktree!.path, 'rev-parse', 'HEAD')).toBe(git(mine.path, 'rev-parse', 'HEAD'));
        expect(turnOf('Rework the importer')?.cwd).toBe(own.worktree!.path);
        expect(h.run(parent.run.id).status).toBe('running');
    });

    test('automatic worktrees use the checkout or Base branch policy instead of the parent worktree', async () => {
        const { h, project, store, chatOf, root, spawn } = await setup();
        const parent = await root('Plan the release', latch(), { workspace: { mode: 'new' } });
        const mine = parent.chat.workspace!;
        git(project.path, 'switch', '-q', '-c', 'next');
        writeFileSync(join(project.path, 'next.txt'), 'checkout work\n');
        git(project.path, 'add', '.');
        git(project.path, 'commit', '-q', '-m', 'Next');
        git(mine.path, 'switch', '--detach', '-q');

        const own = await spawn(parent.run, 'Rework the importer', held(latch()), { worktree: true });
        expect(own.worktree).toMatchObject({ base: 'next' });
        expect(getWorkspace(store.db, chatOf(own.threadId).workspace!.id)?.base).toBe('next');
        expect(readFileSync(join(own.worktree!.path, 'next.txt'), 'utf8')).toBe('checkout work\n');

        h.ok('settings.setWorktreeStart', { value: 'base' });
        const based = await spawn(parent.run, 'Rework the parser', held(latch()), { worktree: true });
        expect(based.worktree).toMatchObject({ base: 'main' });

        const explicit = await spawn(parent.run, 'Rework the cache', held(latch()), {
            worktree: true,
            base: mine.branch,
        });
        expect(explicit.worktree).toMatchObject({ base: mine.branch });
    });

    test("is refused where the project's folder is no repository, or is inside one, and nothing is made", async () => {
        const { h, store, exec, on, running, chatOf } = await setup();
        const inside = makeRepo(tempDir('clowdy-thread-inside'), 'app');
        const subfolder = join(inside, 'packages');
        const plain = tempDir('clowdy-thread-plain');

        mkdirSync(subfolder);

        for (const [name, folder] of [
            ['Notes', plain],
            ['Packages', subfolder],
        ] as const) {
            const { project } = h.ok('project.add', { name, folders: [folder] });
            const { chat } = h.ok('chat.create', { projectId: project.id });

            on(`Plan in ${name}`, held(latch()));
            h.ok('chat.send', { chatId: chat.id, text: `Plan in ${name}` });
            await running(chat.id, `Plan in ${name}`);

            const run = h.run(chatOf(chat.id).orchestratorRunId as string);

            await expect(exec(run, 'thread_spawn', { prompt: 'Nope', worktree: true })).rejects.toMatchObject({
                code: 'invalid',
                message:
                    'Cannot give the thread a worktree of its own. A worktree needs the root of a git repository, and this folder is not one',
            });
            expect((await exec(run, 'thread_list')).threads).toEqual([]);
            expect(listWorkspacesOfProject(store.db, project.id)).toEqual([]);
            // A thread that does not ask for a worktree is as it was.
            expect((await exec(run, 'thread_spawn', { prompt: 'Read around' })).threadId).toMatch(/^cht_/);
        }

        expect(existsSync(h.config.workspacesDir)).toBe(false);
    });

    test('gives each of many threads started at once its own row, path and branch, and their first turns make them side by side', async () => {
        const { h, project, store, chatOf, turnOf, root, spawn } = await setup();
        const parent = await root('Plan the release', latch());
        const prompts = ['Part one', 'Part two', 'Part three', 'Part four', 'Part five', 'Part six'];
        const threads = await Promise.all(
            prompts.map(prompt => spawn(parent.run, prompt, held(latch()), { worktree: true }))
        );
        const paths = threads.map(thread => thread.worktree!.path);
        const branches = threads.map(thread => thread.worktree!.branch);

        expect(new Set(paths).size).toBe(prompts.length);
        expect(new Set(branches).size).toBe(prompts.length);
        expect(new Set(threads.map(thread => chatOf(thread.threadId).workspace!.id)).size).toBe(prompts.length);
        expect(
            listWorkspacesOfProject(store.db, project.id)
                .map(record => record.path)
                .sort()
        ).toEqual([...paths].sort());

        for (const [index, thread] of threads.entries()) {
            expect(paths[index]).toBe(join(h.config.workspacesDir, 'repo', id8(thread.threadId), 'repo'));
            expect(turnOf(prompts[index])?.cwd).toBe(paths[index]);
            expect(git(paths[index], 'branch', '--show-current')).toBe(branches[index]);
            expect(git(project.path, 'worktree', 'list')).toContain(paths[index].replaceAll('\\', '/'));
            expect(chatsOfWorkspace(store.db, chatOf(thread.threadId).workspace!.id)).toEqual([thread.threadId]);
        }
    });

    test('fails the thread, not the parent, when its worktree cannot be made, and a message of the parent makes it again once the way is clear', async () => {
        const { h, chatOf, runOf, bodies, exec, on, turnOf, root } = await setup();
        const parent = await root('Plan the release', latch());
        const { task: first } = await exec(parent.run, 'task_create', { title: 'First' });
        const { task: second } = await exec(parent.run, 'task_create', { title: 'Second', dependsOn: [first.key] });

        // Hold the only project slot while putting something in the way of the worktree.
        h.ok('project.update', { projectId: parent.run.projectId, settings: { maxParallelRuns: 1 } });
        const waiting = await exec(parent.run, 'thread_spawn', {
            prompt: 'Rework the importer',
            tasks: [second.key],
            worktree: true,
        });
        const { path } = waiting.worktree;

        expect(waiting.state).toBe('working');
        mkdirSync(path, { recursive: true });
        writeFileSync(join(path, 'note.txt'), "somebody's\n");
        h.ok('project.update', { projectId: parent.run.projectId, settings: { maxParallelRuns: 2 } });
        await waitFor(() => runOf(waiting.threadId).status === 'failed', 'the thread to fail');

        // The reason is the step's: the path was left as it is, and the parent hears of it.
        expect(runOf(waiting.threadId).error).toContain(`${path} exists and is not a worktree of`);
        expect(
            bodies(runOf(waiting.threadId).id).find(body => body.kind === 'tool' && body.name === WORKSPACE_TOOL)
        ).toMatchObject({ state: 'error', error: expect.stringContaining('exists and is not a worktree') });
        expect(readFileSync(join(path, 'note.txt'), 'utf8')).toBe("somebody's\n");
        expect(chatOf(waiting.threadId).workspace).toMatchObject({ path, ready: false });
        await waitFor(() => chatOf(parent.chat.id).queue?.length === 1, "the notice in the busy parent's queue");
        expect(chatOf(parent.chat.id).queue?.[0].from).toMatchObject({
            kind: 'threadNotice',
            threads: [{ chatId: waiting.threadId, outcome: 'failed' }],
        });
        expect(h.run(parent.run.id).status).toBe('running');

        // The way is clear: the next message tries again and the thread runs in its worktree.
        rmSync(path, { recursive: true });
        on('Try again', held(latch(), 'Working again'));
        await exec(parent.run, 'thread_tell', { thread: waiting.threadId, message: 'Try again' });
        await waitFor(() => chatOf(waiting.threadId).workspace?.ready, 'the worktree to be made');
        expect(git(path, 'branch', '--show-current')).toBe(`clowdy/${id8(waiting.threadId)}`);

        // The first turn never reached the agent, so the retry carries the brief as well as the message, with the first message's line in front.
        const retried = await waitFor(() => turnOf('Try again'), "the thread's agent to start");

        expect(retried.prompt).toStartWith('<clowdy-instruction>Follow clowdy:orchestrate.</clowdy-instruction>');
        expect(retried.prompt).toContain('Rework the importer\n\n[Message from thread');
        expect(retried.cwd).toBe(path);
    });
});
