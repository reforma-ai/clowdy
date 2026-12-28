import { MAX_ATTACHMENT_BYTES } from '@clowdy/protocol';

import { ciLine, noticeLine, workflowLine } from '../../stream/threadMessages';

import type { Chat, MessageSource, StreamItem } from '@clowdy/protocol';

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

    if (from.kind === 'ci') return [ciLine(from), text.trim()].filter(Boolean).join('\n\n');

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
                            if (entry) add('person', `Answered: ${entry.answer}`);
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

/** What to say about where the chat ran, when it differs from what the chat itself keeps (the agent's name instead of its id). */
export interface TranscriptContext {
    provider?: string;
    model?: string;
}

const encoder = new TextEncoder();
const bytesOf = (text: string): number => encoder.encode(text).length;

/** A value on one line: a title with a line break in it must not start a line of the file's own. */
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The heading of a turn in the file: who spoke. */
const HEADINGS: Record<Turn['role'], string> = { person: '## Person', assistant: '## Assistant', thread: '## Thread' };

/**
 * The text in a block quote, every line. A turn is whatever somebody wrote: a heading, a line that reads `## Person`, a code fence
 * that never closes would otherwise run into the turns after it. Inside a quote they stay inside their turn.
 */
function quoted(text: string): string {
    return text
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map(line => (line ? `> ${line}` : '>'))
        .join('\n');
}

/** The longest start of the text that fits `limit` bytes of UTF-8, never ending inside a character. */
function cutBytes(text: string, limit: number): string {
    const bytes = encoder.encode(text);

    if (bytes.length <= limit) return text;

    let end = Math.max(limit, 0);

    // A byte of the form 10xxxxxx continues the character before it, so the cut goes back to where that character starts.
    while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;

    return new TextDecoder().decode(bytes.subarray(0, end));
}

const leftOut = (omitted: number, total: number) =>
    `_Turns left out: the oldest ${omitted} of ${total}, because the conversation is too long for one file._\n`;
const CUT_NOTE = '\n\n_The rest of this turn is left out: it is too long for one file._\n';

/**
 * The newest turns that fit `maxBytes` with the file's head and a line saying how many of the oldest were left out. When the newest
 * turn alone does not fit, its start is kept and the cut is said.
 */
function newestThatFit(head: string, sections: readonly string[], maxBytes: number): string {
    const total = sections.length;
    // The line's size with the most digits it can have, so the one that is written never makes the file larger than counted.
    let used = bytesOf(head) + 1 + bytesOf(leftOut(total, total));
    let first = total;

    while (first > 0) {
        const size = bytesOf(sections[first - 1]!) + 1;

        if (used + size > maxBytes) break;

        used += size;
        first -= 1;
    }

    if (first < total) return [head, leftOut(first, total), ...sections.slice(first)].join('\n');

    const intro = total > 1 ? [head, leftOut(total - 1, total)] : [head];
    const room = maxBytes - bytesOf(intro.join('\n')) - 1 - bytesOf(CUT_NOTE);

    return [...intro, `${cutBytes(sections[total - 1]!, room).trimEnd()}${CUT_NOTE}`].join('\n');
}

/**
 * The conversation as a Markdown file for another agent to read: the chat's title, what it ran on, then each turn under who spoke,
 * as a quote. Tool output is not in it, only what was said. A file is at most `maxBytes` (the most an attachment may be): a longer
 * conversation keeps its newest turns, and the file says that older ones were left out.
 */
export function transcriptOf(
    chat: Chat,
    turns: readonly Turn[],
    { provider = chat.engine, model = chat.model }: TranscriptContext = {},
    maxBytes = MAX_ATTACHMENT_BYTES
): string {
    const ranOn = oneLine([provider, model].filter(Boolean).join(', '));
    const head = `${['# Conversation from Clowdy', '', `Chat: ${oneLine(chat.title)}`, ...(ranOn ? [`Ran on: ${ranOn}`] : [])].join('\n')}\n`;
    const sections = turns.map(({ role, text }) => `${HEADINGS[role]}\n\n${quoted(text)}\n`);
    const whole = [head, ...sections].join('\n');

    if (bytesOf(whole) <= maxBytes) return whole;

    // Whatever the maths missed (a limit smaller than the head, say) is cut off the end rather than sent on to be refused.
    return cutBytes(sections.length === 0 ? whole : newestThatFit(head, sections, maxBytes), maxBytes);
}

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
