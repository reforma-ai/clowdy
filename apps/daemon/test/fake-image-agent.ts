import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

/**
 * An ACP v1 peer that makes an image the way Cursor or Antigravity does, with the messages their programs sent (Cursor 2026.12.23, Antigravity 1.6.4). `FAKE_FOLDER` is where the image goes,
 * `FAKE_IMAGE` the image; without `FAKE_IMAGE` none comes.
 */
const emit = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
const update = (value: unknown) =>
    emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: session, update: value } });
const {
    FAKE_FOLDER: folder = '',
    FAKE_IMAGE: image,
    FAKE_REPORT: reported,
    FAKE_SESSION: session = 'root',
} = process.env;
const put = () => {
    if (!image) return;
    mkdirSync(folder, { recursive: true });
    copyFileSync(image, join(folder, 'leaf.png'));
};
let finish = () => {};

for await (const line of createInterface({ input: process.stdin })) {
    const message = JSON.parse(line);
    const answer = (result: unknown) => emit({ jsonrpc: '2.0', id: message.id, result });

    if (message.method === 'initialize') answer({ protocolVersion: 1, agentCapabilities: {} });
    if (message.method === 'session/new') answer({ sessionId: session });
    // Cursor goes on once its request is answered.
    if (message.method === undefined && message.id === 'image') {
        update({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: JSON.stringify(message.result) },
        });
        finish();
    }
    if (message.method !== 'session/prompt') continue;

    finish = () => answer({ stopReason: 'end_turn' });

    if (process.argv[2] === 'cursor') {
        const call = { sessionUpdate: 'tool_call_update', toolCallId: 'call' };
        update({
            ...call,
            sessionUpdate: 'tool_call',
            title: 'Generate Image',
            kind: 'other',
            status: 'pending',
            rawInput: { _toolName: 'generateImage' },
        });
        update({
            ...call,
            title: 'Generate Image: A leaf',
            rawInput: { _toolName: 'generateImage', description: 'A leaf' },
        });
        update({ ...call, status: 'in_progress' });
        put();
        update({ ...call, status: 'completed' });
        emit({
            jsonrpc: '2.0',
            id: 'image',
            method: 'cursor/generate_image',
            params: {
                toolCallId: 'call',
                description: 'A leaf',
                filePath: reported ?? join(folder, 'leaf.png'),
                referenceImagePaths: [],
            },
        });
    } else {
        const rawInput = { Prompt: 'A leaf', Role: 'Image Generator', TypeName: 'image-generator' };
        const call = {
            toolCallId: 'call',
            name: 'invoke_subagent',
            kind: 'other',
            title: 'Run invoke_subagent',
            rawInput,
        };
        update({ ...call, sessionUpdate: 'tool_call', status: 'in_progress' });
        update({ ...call, sessionUpdate: 'tool_call_update', status: 'completed' });
        update({
            ...call,
            toolCallId: 'other',
            rawInput: { ...rawInput, TypeName: 'research' },
            sessionUpdate: 'tool_call',
            status: 'completed',
        });
        put();
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } });
        finish();
    }
}
