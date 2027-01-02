import { automationLine, ciLine, eventLine, mcpAuthLine, noticeLine, workflowLine } from '../../stream/threadMessages';

import type { MessageSource, StreamItem } from '@clowdy/protocol';

/** What the conversation is made of: who said it (the person, the chat's agent, or another thread of its tree), and the words. */
export interface Turn {
    role: 'person' | 'assistant' | 'thread';
    text: string;
}

/** What another thread told the chat, in words: who wrote and the message, or each thread that stopped with its last words and what it still runs. */
function threadWords(from: MessageSource, text: string): string {
    if (from.kind === 'thread' || from.kind === 'chat')
        return [`Message from ${oneLine(from.title)}`, text.trim()].filter(Boolean).join('\n\n');

    if (from.kind === 'autopilot') return text.trim();

    if (from.kind === 'workflow') return [workflowLine(from), text.trim()].filter(Boolean).join('\n\n');

    if (from.kind === 'automation') return [automationLine(from), text.trim()].filter(Boolean).join('\n\n');

    if (from.kind === 'event') return [eventLine(from), text.trim()].filter(Boolean).join('\n\n');
    if (from.kind === 'ci') return [ciLine(from), text.trim()].filter(Boolean).join('\n\n');

    if (from.kind === 'mcpAuth') return [mcpAuthLine(from), text.trim()].filter(Boolean).join('\n\n');

    return from.threads
        .map(notice =>
            [
                noticeLine(notice),
                notice.text?.trim(),
                notice.background?.length ? `Still running: ${notice.background.join(', ')}` : '',
            ]
                .filter(Boolean)
                .join('\n\n')
        )
        .join('\n\n');
}

/**
 * The words of a conversation in order: the person's messages (the names of their files after them), what other threads of the chat's tree told it
 * (a thread's message, threads that stopped: never the person's words) and the assistant's text, with a question the assistant asked and the person
 * answered. Tool calls, notes and errors are left out, and so is a question nobody answered. Text that follows from the same side is one turn.
 */
export function turnsOf(items: readonly StreamItem[]): Turn[] {
    const turns: Turn[] = [];
    const add = (role: Turn['role'], text: string) => {
        const words = text.trim();

        if (!words) return;

        const last = turns.at(-1);

        if (last?.role === role) last.text += `\n\n${words}`;
        else turns.push({ role, text: words });
    };

    for (const { body } of [...items].sort((a, b) => a.seq - b.seq)) {
        switch (body.kind) {
            case 'user': {
                if (body.from) {
                    add('thread', threadWords(body.from, body.text));
                    break;
                }

                const files = (body.attachments ?? []).map(file => file.name);

                add(
                    'person',
                    [body.text.trim(), files.length > 0 ? `Attached: ${files.join(', ')}` : '']
                        .filter(Boolean)
                        .join('\n\n')
                );
                break;
            }
            case 'assistant':
                add('assistant', body.text);
                break;
            case 'question':
                if (body.answer !== undefined) {
                    if (body.questions?.length && body.answers) {
                        for (const q of body.questions) {
                            const entry = body.answers[q.id];
                            add('assistant', `Asked: ${[q.prompt, q.description].filter(Boolean).join('\n\n')}`);
                            if (entry) {
                                const noteFiles = entry.note?.attachments?.map(file => file.name).join(', ');
                                const notePart = entry.note
                                    ? ['Note', entry.note.text, noteFiles ? `Attached: ${noteFiles}` : '']
                                          .filter(Boolean)
                                          .join('\n\n')
                                    : '';
                                add('person', [`Answered: ${entry.answer}`, notePart].filter(Boolean).join('\n\n'));
                            }
                        }
                    } else {
                        add('assistant', `Asked: ${[body.title, body.description].filter(Boolean).join('\n\n')}`);
                        add('person', `Answered: ${body.answer}`);
                    }
                    if (body.note) {
                        const files = body.note.attachments?.map(file => file.name).join(', ');
                        add(
                            'person',
                            ['Additional note', body.note.text, files ? `Attached: ${files}` : '']
                                .filter(Boolean)
                                .join('\n\n')
                        );
                    }
                }

                break;
            default:
                break;
        }
    }

    return turns;
}

const encoder = new TextEncoder();
const bytesOf = (text: string): number => encoder.encode(text).length;

/** A value on one line: a title with a line break in it must not start a line of the file's own. */
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The most characters of a title the file's name keeps, and the most bytes: the daemon cuts a name at 240 bytes, which would leave the draft naming a file that does not exist. */
const NAME_CHARS = 60;
const NAME_BYTES = 200;

/** The file's name: the chat's title in kebab case, then `-conversation.md`. */
export function transcriptFileName(title: string): string {
    // Letters, marks (the vowel signs of Hindi or Thai are not letters) and numbers of any script stay; the rest between them is one dash.
    const kebab = title
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
        .replace(/^-+|-+$/g, '');
    let slug = '';
    let bytes = 0;
    let chars = 0;

    // By character, not by UTF-16 unit: a cut between the halves of a surrogate pair leaves a broken character in the name.
    for (const char of kebab) {
        bytes += bytesOf(char);
        chars += 1;

        if (chars > NAME_CHARS || bytes > NAME_BYTES) break;

        slug += char;
    }

    return `${slug.replace(/-+$/, '') || 'chat'}-conversation.md`;
}
