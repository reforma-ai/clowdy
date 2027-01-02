import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';

import { saveFile } from '../../platform/saveFile';
import { transcriptFileName, turnsOf } from './transcript';

import type { Chat, StreamItem } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const line = (text: string) => escapeHtml(text.replace(/\s+/g, ' ').trim());
const block = (text: string) => {
    let length = 3;
    for (const match of text.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
    const fence = '`'.repeat(length);
    return `${fence}\n${text}\n${fence}`;
};
const value = (input: unknown): string =>
    typeof input === 'string' ? input : (JSON.stringify(input, null, 2) ?? 'undefined');

/** A snapshot of the selected chat's stored stream. Private reasoning is excluded. */
export function downloadTranscript(chat: Chat, items: readonly StreamItem[]): string {
    const sections = [
        `# Conversation from Clowdy\n\nChat: ${line(chat.title)}\n\nThis is a snapshot of the stored conversation. Attachment and tool image bytes are not included.\n`,
    ];
    for (const item of [...items].sort((a, b) => a.seq - b.seq)) {
        const body = item.body;
        if (body.kind === 'tool') {
            const fields = [
                `Tool name:\n\n${block(body.name)}`,
                `Tool call ID:\n\n${block(body.toolCallId)}`,
                `Input:\n\n${block(value(body.input))}`,
                ...(body.output !== undefined ? [`Result:\n\n${block(value(body.output))}`] : []),
                ...(body.error !== undefined ? [`Error:\n\n${block(body.error)}`] : []),
                ...(body.images?.length
                    ? [`Tool image references (bytes not included):\n\n${block(value(body.images))}`]
                    : []),
                ...(body.imageError !== undefined ? [`Image error:\n\n${block(body.imageError)}`] : []),
            ];
            sections.push(
                `<details>\n<summary>${line(body.name)} — ${line(body.state)}</summary>\n\n${fields.join('\n\n')}\n\n</details>\n`
            );
        } else if (body.kind === 'question' && body.answer !== undefined) {
            if (body.questions?.length && body.answers) {
                for (const q of body.questions) {
                    const entry = body.answers[q.id];
                    sections.push(
                        `## Question\n\n${block([q.prompt, q.description].filter(Boolean).join('\n\n'))}\n\nOptions:\n\n${block(value(q.options))}\n\n## Answer\n\n${block(entry?.answer ?? '')}\n`
                    );
                    if (entry?.attachments?.length)
                        sections.push(
                            `Answer attachments (bytes not included):\n\n${block(value(entry.attachments))}\n`
                        );
                    if (entry?.note) {
                        sections.push(`### Note\n\n${block(entry.note.text)}\n`);
                        if (entry.note.attachments?.length)
                            sections.push(
                                `Note attachments (bytes not included):\n\n${block(value(entry.note.attachments))}\n`
                            );
                    }
                }
            } else {
                sections.push(
                    `## Question\n\n${block([body.title, body.description].filter(Boolean).join('\n\n'))}\n\nOptions:\n\n${block(value(body.options))}\n\n## Answer\n\n${block(body.answer)}\n`
                );
                if (body.attachments?.length)
                    sections.push(`Answer attachments (bytes not included):\n\n${block(value(body.attachments))}\n`);
            }
            if (body.note) {
                sections.push(`## Additional note\n\n${block(body.note.text)}\n`);
                if (body.note.attachments?.length)
                    sections.push(`Note attachments (bytes not included):\n\n${block(value(body.note.attachments))}\n`);
            }
        } else if (body.kind === 'approval' && body.decision !== undefined) {
            sections.push(`## Decision\n\n${block(value(body))}\n`);
        } else if (body.kind === 'mcp_auth') {
            sections.push(
                `## MCP sign-in: ${line(body.serverName)}\n\n${block(body.state === 'authorized' ? 'Signed in' : 'Pending sign-in')}\n`
            );
        } else if (body.kind === 'user' || body.kind === 'assistant') {
            const turns =
                body.kind === 'user' && body.from
                    ? turnsOf([item])
                    : [{ role: body.kind === 'user' ? 'person' : 'assistant', text: body.text }];
            for (const turn of turns)
                sections.push(
                    `## ${turn.role === 'person' ? 'Person' : turn.role === 'thread' ? 'Thread' : 'Assistant'}${body.kind === 'assistant' && !body.done ? ' (in progress)' : ''}\n\n${block(turn.text)}\n`
                );
            if (body.kind === 'user' && body.attachments?.length)
                sections.push(`Attachment metadata (bytes not included):\n\n${block(value(body.attachments))}\n`);
        } else if (body.kind === 'session-handoff') {
            sections.push(
                body.reason === 'provider'
                    ? `## Chat handed off to ${line(body.providerName)}\n`
                    : body.reason === 'compact'
                      ? '## Context compacted into a fresh session\n'
                      : '## Context refreshed after inactivity\n'
            );
        } else if (body.kind === 'note' || body.kind === 'error') {
            sections.push(`## ${body.kind === 'note' ? 'Note' : 'Error'}\n\n${block(body.text)}\n`);
        }
    }
    return sections.join('\n');
}

export async function downloadChat(transport: Transport, chat: Chat): Promise<void> {
    try {
        const items = await transport.getItems({ chatId: chat.id });
        const content = downloadTranscript(chat, items);
        const name = transcriptFileName(chat.title);
        if (window.desktop?.saveMarkdown) await window.desktop.saveMarkdown(name, content);
        else await saveFile(name, new Blob([content], { type: 'text/markdown;charset=utf-8' }));
    } catch {
        toast.error({ message: m.desktop_couldn_t_download_chat() });
    }
}
