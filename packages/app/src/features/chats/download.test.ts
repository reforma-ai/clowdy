import { marked } from 'marked';
import { describe, expect, it, vi } from 'vitest';

import { downloadChat, downloadTranscript } from './download';

import type { Chat, StreamItem, StreamItemBody } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

const chat: Chat = { id: 'c', projectId: 'p', title: 'Привет / chat', mode: 'autopilot', createdAt: 0, updatedAt: 0 };
const items = (...bodies: StreamItemBody[]): StreamItem[] =>
    bodies.map((body, i) => ({ id: `${i}`, runId: 'r', seq: i + 1, at: 0, body }));

describe('chat download', () => {
    it('preserves the full ordered snapshot, decisions and stored tool data safely', () => {
        const long = '🙂'.repeat(300000);
        const source = items(
            {
                kind: 'user',
                text: 'Start',
                attachments: [{ id: 'a', name: 'file.txt', size: 1, mediaType: 'text/plain' }],
            },
            {
                kind: 'tool',
                toolCallId: 't',
                name: '</summary><script>',
                input: '```\n</details>\n~~~~',
                state: 'error',
                output: `${long}\n[truncated]`,
                error: 'failed',
                images: [{ id: 'img', mimeType: 'image/png' }],
            },
            { kind: 'tool', toolCallId: 'u', name: 'Pending', input: {}, state: 'running' },
            { kind: 'question', questionId: 'q', title: 'Choose', options: [], answer: 'Yes' },
            { kind: 'reasoning', text: 'private', done: true },
            { kind: 'assistant', text: 'Finish', done: false },
            { kind: 'session-handoff', reason: 'compact', engine: 'cursor', providerName: 'Cursor' }
        );
        const before = JSON.stringify(source);
        const output = downloadTranscript(chat, source);
        expect(output).toContain('## Context compacted into a fresh session');
        expect(output.indexOf('Start')).toBeLessThan(output.indexOf('&lt;/summary&gt;'));
        expect(output.indexOf('Pending')).toBeLessThan(output.indexOf('Choose'));
        expect(output).toContain(long + '\n[truncated]');
        expect(output).toContain('</details>\n~~~~');
        const rendered = marked.parse(output, { async: false });
        expect(rendered).toContain('&lt;/details&gt;');
        expect(rendered).not.toContain('<script>');
        expect(output).toContain('````\n```');
        expect(output).toContain('error');
        expect(output).toContain('running');
        expect(output).toContain('bytes not included');
        expect(output).toContain('Yes');
        expect(output).toContain('Assistant (in progress)');
        expect(output).not.toContain('private');
        expect(
            downloadTranscript(
                chat,
                items({ kind: 'tool', toolCallId: 'many', name: 'Many', input: '`x'.repeat(150000), state: 'running' })
            )
        ).toContain('`x'.repeat(150000));
        expect(JSON.stringify(source)).toBe(before);
    });

    it('keeps conversations larger than the attachment limit', () => {
        const text = 'a'.repeat(26 * 1024 * 1024);
        const result = downloadTranscript(chat, items({ kind: 'assistant', text, done: true }));
        expect(result).toContain(text);
        expect(result).not.toContain('Turns left out');
    });

    it('reads the selected chat and passes the exact snapshot and filename to save, including cancellation', async () => {
        const source = items({ kind: 'assistant', text: 'Saved', done: true });
        const getItems = vi.fn().mockResolvedValue(source);
        const saveMarkdown = vi.fn().mockResolvedValue(false);
        vi.stubGlobal('window', { desktop: { saveMarkdown } });
        await downloadChat({ getItems } as unknown as Transport, { ...chat, archivedAt: 1 });
        expect(getItems).toHaveBeenCalledWith({ chatId: 'c' });
        expect(saveMarkdown).toHaveBeenCalledWith('привет-chat-conversation.md', downloadTranscript(chat, source));
        vi.unstubAllGlobals();
    });
});
