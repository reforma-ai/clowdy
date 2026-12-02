import { createInterface } from 'node:readline';

/** Minimal ACP v1 peer: emits Cursor's undocumented notifications as raw JSON. */
const emit = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
const update = (sessionId: string, value: unknown) =>
    emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: value } });
const spawn = (id: string, call: string) =>
    update('root', {
        sessionUpdate: 'subagent_spawned',
        subagentSessionId: id,
        name: 'reviewer',
        task: `prompt ${id}`,
        _meta: { cursor: { toolCallId: call } },
    });
const state = (id: string, call: string, status: string) =>
    update('root', {
        sessionUpdate: 'subagent_state_update',
        subagentSessionId: id,
        state: status,
        _meta: { cursor: { toolCallId: call } },
    });
const tool = (id: string) =>
    update('root', {
        sessionUpdate: 'tool_call',
        toolCallId: id,
        title: 'Task',
        kind: 'other',
        status: 'in_progress',
        rawInput: { description: `brief ${id}`, prompt: `prompt ${id}` },
    });
for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    const answer = (result: unknown) => emit({ jsonrpc: '2.0', id: request.id, result });
    switch (request.method) {
        case 'initialize':
            answer({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
            break;
        case 'session/new':
            answer({ sessionId: 'root' });
            break;
        case 'session/load':
            tool('replay');
            spawn('old', 'replay');
            state('old', 'replay', 'completed');
            answer({});
            break;
        case 'session/prompt': {
            const text = request.params.prompt.map((block: { text?: string }) => block.text ?? '').join(' ');
            if (text.includes('malformed') || text.includes('abort')) {
                tool('one');
                spawn('a', 'one');
                update('a', { sessionUpdate: 'agent_message_chunk' });
                answer({ stopReason: 'end_turn' });
                break;
            }
            update('root', { sessionUpdate: 'not_an_acp_update' });
            if (text.includes('burst')) {
                tool('one');
                spawn('a', 'one');
                for (let i = 0; i < 250; i++)
                    update('a', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } });
                state('a', 'one', 'completed');
                answer({ stopReason: 'end_turn' });
                break;
            }
            tool('one');
            tool('two');
            spawn('a', 'one');
            spawn('b', 'two');
            update('a', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer a' } });
            update('b', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer b' } });
            state('b', 'two', 'failed');
            state('a', 'one', text.includes('cancel') ? 'cancelled' : 'completed');
            update('a', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late' } });
            answer({ stopReason: text.includes('cancel') ? 'cancelled' : 'end_turn' });
            break;
        }
    }
}
