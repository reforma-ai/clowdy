import { describe, expect, it } from 'vitest';

import { transcriptFileName, turnsOf } from './transcript';

import type { StreamItem, StreamItemBody } from '@clowdy/protocol';

const items = (...bodies: StreamItemBody[]): StreamItem[] =>
    bodies.map((body, index) => ({ id: `i-${index + 1}`, runId: 'r-1', seq: index + 1, at: 0, body }));
const file = (name: string) => ({ id: name, name, mediaType: 'text/plain', size: 1 });

describe('turnsOf', () => {
    it("keeps the person's words and the assistant's text, in order, and nothing else", () => {
        const turns = turnsOf(
            items(
                { kind: 'user', text: 'Simplify the booking flow' },
                { kind: 'assistant', text: 'I will read the form first.', done: true },
                {
                    kind: 'tool',
                    toolCallId: 't-1',
                    name: 'Read',
                    input: { file_path: 'src/form.tsx' },
                    state: 'done',
                    output: 'SECRET TOOL OUTPUT',
                },
                { kind: 'note', text: 'Background command finished: bun test' },
                { kind: 'error', text: 'The agent stopped and was started again' },
                { kind: 'user', text: 'Thanks, go on' }
            )
        );

        expect(turns).toEqual([
            { role: 'person', text: 'Simplify the booking flow' },
            { role: 'assistant', text: 'I will read the form first.' },
            { role: 'person', text: 'Thanks, go on' },
        ]);
    });

    it("joins the assistant's text that the tool calls only separated into one turn", () => {
        const turns = turnsOf(
            items(
                { kind: 'assistant', text: 'First part.', done: true },
                { kind: 'tool', toolCallId: 't-1', name: 'Read', input: {}, state: 'done' },
                { kind: 'assistant', text: 'Second part.', done: true }
            )
        );

        expect(turns).toEqual([{ role: 'assistant', text: 'First part.\n\nSecond part.' }]);
    });

    it('names the files of a message, and only names them', () => {
        const turns = turnsOf(
            items(
                { kind: 'user', text: 'See these', attachments: [file('sketch.svg'), file('error.log')] },
                { kind: 'user', text: '', attachments: [file('only-a-file.png')] }
            )
        );

        expect(turns).toEqual([
            { role: 'person', text: 'See these\n\nAttached: sketch.svg, error.log\n\nAttached: only-a-file.png' },
        ]);
    });

    it('includes a question that was answered, as the assistant asking and the person answering', () => {
        const options = [{ id: 'smtp', label: 'Plain SMTP', consequence: 'No dependency' }];
        const turns = turnsOf(
            items(
                { kind: 'question', questionId: 'q-1', title: 'Which mail provider?', options, answer: 'Plain SMTP' },
                { kind: 'question', questionId: 'q-2', title: 'Which database?', options }
            )
        );

        expect(turns).toEqual([
            { role: 'assistant', text: 'Asked: Which mail provider?' },
            { role: 'person', text: 'Answered: Plain SMTP' },
        ]);
    });

    it('keeps the end of a workflow with the threads, headed by the line that names it', () => {
        const turns = turnsOf(
            items({
                kind: 'user',
                text: 'Run wfr_1 returned 3 findings',
                from: { kind: 'workflow', runId: 'wfr_1', name: 'review-change', state: 'succeeded' },
            })
        );

        expect(turns).toEqual([
            { role: 'thread', text: 'Workflow review-change succeeded\n\nRun wfr_1 returned 3 findings' },
        ]);
    });

    it("keeps what other threads told the chat apart from the person's words: who wrote, and each thread that stopped with its words", () => {
        const turns = turnsOf(
            items(
                {
                    kind: 'user',
                    text: 'Fix the rounding',
                    from: { kind: 'thread', chatId: 'c-p', title: 'Ship the checkout' },
                },
                { kind: 'assistant', text: 'On it.', done: true },
                {
                    kind: 'user',
                    text: '',
                    from: {
                        kind: 'threadNotice',
                        threads: [
                            { chatId: 'c-a', title: 'Refund tests', outcome: 'finished', text: '14 cases pass' },
                            { chatId: 'c-b', title: 'Migration', outcome: 'failed' },
                            {
                                chatId: 'c-c',
                                title: 'Load test',
                                outcome: 'finished',
                                text: 'Short run held',
                                background: ['k6 run long.js'],
                            },
                        ],
                    },
                },
                { kind: 'user', text: 'Thanks' }
            )
        );

        expect(turns).toEqual([
            { role: 'thread', text: 'Message from Ship the checkout\n\nFix the rounding' },
            { role: 'assistant', text: 'On it.' },
            {
                role: 'thread',
                text: 'Refund tests finished\n\n14 cases pass\n\nMigration failed\n\nLoad test finished\n\nShort run held\n\nStill running: k6 run long.js',
            },
            { role: 'person', text: 'Thanks' },
        ]);
    });

    it('puts items in the order of their sequence and drops empty text', () => {
        const [first, second, third] = items(
            { kind: 'user', text: 'one' },
            { kind: 'assistant', text: 'two', done: true },
            { kind: 'assistant', text: '  \n ', done: true }
        );

        expect(turnsOf([third!, second!, first!]).map(turn => turn.text)).toEqual(['one', 'two']);
        expect(turnsOf([])).toEqual([]);
    });
});

describe('transcriptFileName', () => {
    it('is the title in kebab case, then -conversation.md', () => {
        expect(transcriptFileName('Simplify booking')).toBe('simplify-booking-conversation.md');
        expect(transcriptFileName('  Fix: the "price" bug (v2)!  ')).toBe('fix-the-price-bug-v2-conversation.md');
    });

    it('keeps the letters of other scripts, and has a name for a title with none', () => {
        expect(transcriptFileName('Упростить бронирование')).toBe('упростить-бронирование-conversation.md');
        expect(transcriptFileName('???')).toBe('chat-conversation.md');
    });

    it('keeps the vowel signs and other marks of scripts that write them apart from the letter', () => {
        expect(transcriptFileName('हिन्दी में बुकिंग')).toBe('हिन्दी-में-बुकिंग-conversation.md');
        expect(transcriptFileName('จองห้องพัก')).toBe('จองห้องพัก-conversation.md');
    });

    it('keeps a long title short, without a dash left at the cut', () => {
        const name = transcriptFileName(`${'word '.repeat(30)}end`);

        expect(name.endsWith('-conversation.md')).toBe(true);
        expect(name.length).toBeLessThanOrEqual(60 + '-conversation.md'.length);
        expect(name).not.toContain('--');
    });

    it('never cuts a character in two, and stays a name the daemon keeps whole', () => {
        // Letters outside the basic plane take two UTF-16 units and four bytes each; a letter in front moves where a cut by unit would fall.
        for (const title of ['𝐇'.repeat(80), `a${'𝐇'.repeat(80)}`, `ab${'𝐇'.repeat(80)}`]) {
            const name = transcriptFileName(title);

            expect(name).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
            expect(() => encodeURIComponent(name)).not.toThrow();
            // The daemon cuts a name over 240 bytes or 120 characters, and then the draft would name a file that is not there.
            expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(240);
            expect([...name].length).toBeLessThanOrEqual(120);
            expect(name.endsWith('-conversation.md')).toBe(true);
        }

        expect(transcriptFileName('日本語のタイトル'.repeat(20))).toMatch(/^日本語のタイトル/);
    });
});
