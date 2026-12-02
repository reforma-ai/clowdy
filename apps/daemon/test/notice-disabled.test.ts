import { afterAll, afterEach, expect, test } from 'bun:test';

import { getChat } from '../src/db/chats';
import { toolsFor } from '../src/runs/tools';
import {
    cleanTempDirs,
    latch,
    messageOf,
    restartHarness,
    ScriptEngine,
    scriptEngines,
    startHarness,
    toolDeps,
    waitFor,
} from './helpers';

import type { Chat } from '@clowdy/protocol';
import type { Harness, Script } from './helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});
afterAll(cleanTempDirs);

test('holds a thread report for a disabled provider until the user sends it', async () => {
    const parentGate = latch();
    const childGate = latch();
    const hold = (gate: ReturnType<typeof latch>, text: string): Script =>
        async function* ({ number, signal }) {
            yield { type: 'session', sessionId: `s-${number}` };
            await gate.wait(signal);
            yield { type: 'text', delta: text, done: true };
            yield { type: 'done', result: text };
        };
    const parentScript = hold(parentGate, 'Parent done');
    const childScript = hold(childGate, 'Report ready');
    const engine = new ScriptEngine(async function* (turn) {
        if (messageOf(turn.options.prompt).endsWith('Plan')) yield* parentScript(turn);
        else if (messageOf(turn.options.prompt).endsWith('Report')) yield* childScript(turn);
        else yield { type: 'done', result: 'Reviewed' };
    });
    const h = await startHarness({}, { engines: scriptEngines(engine) });
    harnesses.push(h);
    const project = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId: project.id }) as { chat: Chat };
    const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Plan' }) as { runId: string };
    await waitFor(() => h.run(runId).status === 'running', 'parent to run');
    const run = h.run(runId);
    const spawn = toolsFor(toolDeps(h.daemon.services), run, h.daemon.services.runs.modeOf(run)).find(
        tool => tool.name === 'thread_spawn'
    );
    if (!spawn) throw new Error('thread_spawn is missing');
    const child = (await spawn.execute({ prompt: 'Report' }, new AbortController().signal)) as { threadId: string };
    await waitFor(() => {
        const id = getChat(h.store.db, child.threadId)?.orchestratorRunId;
        return id && h.run(id).status === 'running';
    }, 'thread to run');
    parentGate.release();
    await waitFor(() => h.run(runId).status === 'succeeded', 'parent to rest');
    h.daemon.services.agents.isEnabled = () => false;
    childGate.release();
    const held = await waitFor(() => {
        const current = getChat(h.store.db, chat.id);
        return current?.queuePaused === 'failed' && current.queue?.[0] ? current.queue[0] : undefined;
    }, 'report to be held');
    expect(held.from).toMatchObject({
        kind: 'threadNotice',
        threads: [{ chatId: child.threadId, text: 'Report ready' }],
    });
    expect(getChat(h.store.db, chat.id)?.completion).toBeUndefined();
    await h.stop();
    const restarted = await restartHarness(h, { engines: scriptEngines(engine) });
    harnesses.push(restarted);
    expect(getChat(restarted.store.db, chat.id)?.queuePaused).toBe('failed');
    restarted.ok('chat.sendQueued', { chatId: chat.id, itemId: held.id });
    await waitFor(() => getChat(restarted.store.db, chat.id)?.completion, 'completion after the report is processed');
    expect(getChat(restarted.store.db, chat.id)?.queue).toBeUndefined();
});
