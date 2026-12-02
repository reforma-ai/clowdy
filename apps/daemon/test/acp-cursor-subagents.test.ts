import { afterEach, expect, test } from 'bun:test';

import { cursorSubagents } from '../src/providers/cursor/subagents';
import { collect, rig } from './acp-helpers';

const peer = new URL('./fake-cursor-subagents.ts', import.meta.url).pathname;
let runtime: ReturnType<typeof rig> | undefined;
afterEach(() => runtime?.stop());

function start(prompt: string, resumeSessionId?: string) {
    runtime = rig({ args: [peer], v1Subagents: cursorSubagents, clientMeta: { subagents: {} } });
    return runtime.start(prompt, { resumeSessionId }).session;
}

test('routes concurrent child sessions and their terminal states to the right calls', async () => {
    const session = start('review');
    const events = await collect(session);
    await session.close();
    expect(
        events
            .filter(event => event.type === 'subagent')
            .map(event => ({
                id: event.agentId,
                call: event.parentToolCallId,
                state: event.state,
                summary: event.summary,
            }))
    ).toEqual([
        { id: 'a', call: 'one', state: 'running', summary: undefined },
        { id: 'b', call: 'two', state: 'running', summary: undefined },
        { id: 'b', call: 'two', state: 'error', summary: undefined },
        { id: 'a', call: 'one', state: 'done', summary: 'answer a' },
    ]);
    expect(
        events.flatMap(event => (event.type === 'text' && event.agentId ? [[event.agentId, event.delta]] : []))
    ).toEqual([
        ['a', 'answer a'],
        ['b', 'answer b'],
        ['b', ''],
        ['a', ''],
    ]);
});

test('records cancellation and discards replayed children', async () => {
    const session = start('cancel', 'root');
    const events = await collect(session);
    await session.close();
    expect(events.filter(event => event.type === 'subagent').map(event => [event.agentId, event.state])).toEqual([
        ['a', 'running'],
        ['b', 'running'],
        ['b', 'error'],
        ['a', 'cancelled'],
    ]);
});

test('delivers a burst before its immediately following parent response', async () => {
    const session = start('burst');
    const events = await collect(session);
    await session.close();
    expect(
        events.filter(event => event.type === 'subagent').map(event => [event.agentId, event.state, event.summary])
    ).toEqual([
        ['a', 'running', undefined],
        ['a', 'done', 'x'.repeat(250)],
    ]);
    expect(events.at(-1)?.type).toBe('done');
});

test('fails closed when a malformed recognized update precedes the response', async () => {
    const session = start('malformed');
    const events = await collect(session);
    await session.close();
    expect(events.filter(event => event.type === 'subagent').map(event => [event.agentId, event.state])).toEqual([
        ['a', 'running'],
        ['a', 'cancelled'],
    ]);
    expect(events.at(-1)?.type).toBe('error');
});

test('aborting while an update cannot be acknowledged releases the session', async () => {
    runtime = rig({ args: [peer], v1Subagents: cursorSubagents, clientMeta: { subagents: {} } });
    const { session, abort } = runtime.start('abort');
    const events = [];
    for await (const event of session) {
        events.push(event);
        if (event.type === 'subagent' && event.state === 'running') abort.abort();
    }
    await session.close();
    expect(events.some(event => event.type === 'subagent' && event.agentId === 'a')).toBe(true);
    expect(events.some(event => event.type === 'done')).toBe(false);
});
