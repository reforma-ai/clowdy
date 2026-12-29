import { afterAll, afterEach, describe, expect, test } from 'bun:test';

import { getChat } from '../src/db/chats';
import { cleanTempDirs, latch, ScriptEngine, startHarness, waitFor } from './helpers';

import type { QuoteReference, StreamItemBody } from '@clowdy/protocol';
import type { Harness, Script } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

const terminalQuote: QuoteReference = {
    id: 'qt_term1',
    kind: 'terminal',
    label: 'zsh',
    terminalId: 'trm_1',
    path: '/Users/dev/Library/Application Support/Clowdy Dev/daemon/terminals/prj_1/trm_1.log',
    from: 548,
    to: 552,
    text: 'error: Module not found',
};

const fileQuote: QuoteReference = {
    id: 'qt_file1',
    kind: 'file',
    path: 'src/app.ts',
    from: 10,
    to: 12,
    text: 'const a = 1;\nconst b = 2;',
};

async function setup(script: Script) {
    const claude = new ScriptEngine(script);
    const h = await startHarness(
        {},
        {
            engines: new Map([
                ['fake', new ScriptEngine(script)],
                ['claude', claude],
            ]),
        }
    );
    harnesses.push(h);
    return { h, claude, project: h.openRepo() };
}

const storedStream = (h: Harness, runId: string) =>
    h.store.db
        .query('SELECT body FROM stream_items WHERE run_id = ? ORDER BY seq')
        .all(runId)
        .map(row => JSON.parse((row as { body: string }).body) as StreamItemBody);

describe('message quotes in daemon', () => {
    test('stores quotes on user stream items, titles the chat cleanly, and passes snippets to the agent', async () => {
        const { h, claude, project } = await setup(async function* (turn) {
            yield { type: 'session', sessionId: turn.options.resumeSessionId ?? 's1' };
            yield { type: 'done', result: 'ok' };
        });

        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'claude' });
        const { runId } = h.ok('chat.send', {
            chatId: chat.id,
            text: '`quote:qt_term1` why did this fail?',
            quotes: [terminalQuote],
        });

        await waitFor(() => claude.turns.length === 1 && h.run(runId).status === 'succeeded', 'first turn');

        const updatedChat = getChat(h.store.db, chat.id);
        expect(updatedChat?.title).toBe('zsh (548-552) why did this fail?');

        const userItems = storedStream(h, runId).filter(item => item.kind === 'user');
        expect(userItems).toHaveLength(1);
        expect(userItems[0]).toMatchObject({
            kind: 'user',
            text: '`quote:qt_term1` why did this fail?',
            quotes: [terminalQuote],
        });

        const prompt = claude.turns[0]!.prompt;
        expect(prompt).toContain('`quote:qt_term1` why did this fail?');
        expect(prompt).toContain('Quoted snippets:');
        expect(prompt).toContain(
            '[quote:qt_term1] Terminal `zsh` (`/Users/dev/Library/Application Support/Clowdy Dev/daemon/terminals/prj_1/trm_1.log:548-552`):'
        );
        expect(prompt).toContain('```log\nerror: Module not found\n```');
    });

    test('preserves quotes through queueing and delivery', async () => {
        const gate = latch();
        const { h, claude, project } = await setup(async function* (turn) {
            yield { type: 'session', sessionId: turn.options.resumeSessionId ?? 's1' };
            if (turn.number === 1) await gate.wait();
            yield { type: 'done', result: 'ok' };
        });

        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'claude' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'first' });

        await waitFor(() => claude.turns.length === 1, 'turn 1 started');

        h.ok('chat.send', {
            chatId: chat.id,
            text: 'Also check `quote:qt_file1`',
            quotes: [fileQuote],
        });

        expect(getChat(h.store.db, chat.id)?.queue?.[0]?.quotes).toEqual([fileQuote]);

        gate.release();
        await waitFor(() => claude.turns.length === 2 && h.run(runId).status === 'succeeded', 'turn 2 finished');

        const userItems = storedStream(h, runId).filter(item => item.kind === 'user');
        expect(userItems[1]).toMatchObject({
            kind: 'user',
            text: 'Also check `quote:qt_file1`',
            quotes: [fileQuote],
        });
        expect(claude.turns[1]!.prompt).toContain('[quote:qt_file1] File `src/app.ts:10-12`:');
        expect(claude.turns[1]!.prompt).toContain('```ts\nconst a = 1;\nconst b = 2;\n```');
    });

    test('rejects duplicate quote ids on chat.send', async () => {
        const { h, project } = await setup(async function* (turn) {
            yield { type: 'session', sessionId: turn.options.resumeSessionId ?? 's1' };
            yield { type: 'done', result: 'ok' };
        });

        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'claude' });
        const result = h.send('chat.send', {
            chatId: chat.id,
            text: '`quote:qt_term1`',
            quotes: [terminalQuote, { ...fileQuote, id: terminalQuote.id }],
        });
        expect(result.ok).toBe(false);
    });
});
