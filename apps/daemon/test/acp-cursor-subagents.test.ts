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
