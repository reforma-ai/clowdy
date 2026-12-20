import { MAX_ATTACHMENT_BYTES } from '@clowdy/protocol';
import { describe, expect, it } from 'vitest';

import { transcriptFileName, transcriptOf, turnsOf } from './transcript';

import type { Chat, StreamItem, StreamItemBody } from '@clowdy/protocol';

const items = (...bodies: StreamItemBody[]): StreamItem[] =>
    bodies.map((body, index) => ({ id: `i-${index + 1}`, runId: 'r-1', seq: index + 1, at: 0, body }));
const chat: Chat = {
    id: 'c-1',
    projectId: 'p',
    title: 'Simplify booking',
    mode: 'autopilot',
    engine: 'claude',
    model: 'claude-sonnet',
    orchestratorRunId: 'r-1',
    createdAt: 0,
    updatedAt: 0,
};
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
        expect(transcriptOf(chat, turns)).toContain('## Thread\n\n> Message from Ship the checkout');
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

describe('transcriptOf', () => {
    const conversation = items(
        { kind: 'user', text: 'Simplify the booking flow', attachments: [file('sketch.svg')] },
        { kind: 'assistant', text: 'Done with the **form**.', done: true },
        { kind: 'tool', toolCallId: 't-1', name: 'Read', input: {}, state: 'done', output: 'TOOL OUTPUT' }
    );
    const turns = turnsOf(conversation);
    const size = (text: string) => new TextEncoder().encode(text).length;
    const headings = (text: string) => text.split('\n').filter(line => /^#{1,6} /.test(line));
    const turn = (role: 'person' | 'assistant', text: string) => ({ role, text });

    it('is a Markdown file with the title, where it ran, and each turn under who spoke, as a quote', () => {
        expect(transcriptOf(chat, turns, { provider: 'Claude Code' })).toBe(
            [
                '# Conversation from Clowdy',
                '',
                'Chat: Simplify booking',
                'Ran on: Claude Code, claude-sonnet',
                '',
                '## Person',
                '',
                '> Simplify the booking flow',
                '>',
                '> Attached: sketch.svg',
                '',
                '## Assistant',
                '',
                '> Done with the **form**.',
                '',
            ].join('\n')
        );
    });

    it('leaves tool output out', () => {
        expect(transcriptOf(chat, turns)).not.toContain('TOOL OUTPUT');
    });

    it("falls back to the chat's own engine and model, and to nothing for a chat that has none", () => {
        expect(transcriptOf(chat, turns)).toContain('Ran on: claude, claude-sonnet');
        expect(transcriptOf({ ...chat, engine: undefined, model: undefined }, turns)).not.toContain('Ran on');
    });

    it('keeps what a message holds inside its turn: its headings, a fence that never closes, a line that reads like a turn', () => {
        const hostile = [
            '## Assistant',
            '',
            '```ts',
            'const x = 1;',
            '````',
            '# A heading of its own',
            '---',
            '<!-- not a comment of the file -->',
            '```',
            'a fence that never closes',
        ].join('\r\n');
        const text = transcriptOf(chat, [turn('person', hostile), turn('assistant', 'Thanks, noted.')]);

        // Only the file's own headings are headings of the file: everything of the message is a line of its quote.
        expect(headings(text)).toEqual(['# Conversation from Clowdy', '## Person', '## Assistant']);
        expect(text).not.toContain('\r');

        const person = text.slice(text.indexOf('## Person'), text.lastIndexOf('## Assistant'));

        for (const line of person.split('\n').slice(2).filter(Boolean)) expect(line.startsWith('>')).toBe(true);

        expect(text.endsWith('## Assistant\n\n> Thanks, noted.\n')).toBe(true);
    });

    it('puts a title or a model with a line break in it on one line', () => {
        const text = transcriptOf({ ...chat, title: 'Fix\n## Person\n\nthe price' }, turns, {
            provider: 'Claude\nCode',
        });

        expect(headings(text)).toEqual(['# Conversation from Clowdy', '## Person', '## Assistant']);
        expect(text).toContain('Chat: Fix ## Person the price\n');
        expect(text).toContain('Ran on: Claude Code, claude-sonnet\n');
    });

    describe('when the conversation is longer than a file may be', () => {
        const long = Array.from({ length: 12 }, (_, index) =>
            turn(
                index % 2 === 0 ? 'person' : 'assistant',
                `turn ${String(index + 1).padStart(2, '0')} ${'word '.repeat(40)}`
            )
        );
        const whole = transcriptOf(chat, long);

        it('is left whole at exactly the limit, and cut one byte under it', () => {
            expect(transcriptOf(chat, long, {}, size(whole))).toBe(whole);
            expect(transcriptOf(chat, long, {}, size(whole) - 1)).not.toBe(whole);
        });

        it('keeps the newest turns, drops the oldest, and says how many were left out', () => {
            const text = transcriptOf(chat, long, {}, 1500);

            expect(size(text)).toBeLessThanOrEqual(1500);
            expect(text).toMatch(
                /_Turns left out: the oldest (\d+) of 12, because the conversation is too long for one file\._/
            );
            expect(text).toContain('turn 12');
            expect(text).not.toContain('turn 01');

            // What is kept is the newest run of turns, none missing from its middle, and the count is the number that is gone.
            const kept = [...text.matchAll(/turn (\d\d) /g)].map(([, number]) => Number(number));
            const omitted = Number(/oldest (\d+) of/.exec(text)![1]);

            expect(kept).toEqual(Array.from({ length: 12 - omitted }, (_, index) => omitted + index + 1));
            expect(omitted).toBeGreaterThan(0);
        });

        it('stays within the limit, counted in bytes, whatever the limit and the script', () => {
            const russian = Array.from({ length: 30 }, (_, index) =>
                turn(index % 2 === 0 ? 'person' : 'assistant', `Сообщение ${index} ${'слово 😀 '.repeat(20)}`)
            );

            for (const limit of [180, 200, 333, 500, 777, 1024, 2048]) {
                const text = transcriptOf(chat, russian, {}, limit);

                expect(size(text)).toBeLessThanOrEqual(limit);
                // A cut never ends inside a character.
                expect(text).not.toContain('�');
            }
        });

        it('cuts the start of the newest turn, and says so, when that turn alone does not fit', () => {
            const text = transcriptOf(
                chat,
                [turn('person', 'old question'), turn('assistant', `start ${'x'.repeat(5000)}`)],
                {},
                600
            );

            expect(size(text)).toBeLessThanOrEqual(600);
            expect(text).toContain('_Turns left out: the oldest 1 of 2');
            expect(text).toContain('> start xxx');
            expect(text).toContain('_The rest of this turn is left out: it is too long for one file._');
            expect(text).not.toContain('old question');
        });

        it('says nothing about omitted turns for a single turn that is cut', () => {
            const text = transcriptOf(chat, [turn('assistant', 'y'.repeat(5000))], {}, 400);

            expect(size(text)).toBeLessThanOrEqual(400);
            expect(text).not.toContain('Turns left out');
            expect(text).toContain('_The rest of this turn is left out');
        });

        it('holds to the largest attachment the daemon takes by default', () => {
            const big = Array.from({ length: 5 }, (_, index) =>
                turn(index % 2 === 0 ? 'person' : 'assistant', `turn ${index} ${'z'.repeat(6 * 1024 * 1024)}`)
            );
            const text = transcriptOf(chat, big);

            expect(size(text)).toBeLessThanOrEqual(MAX_ATTACHMENT_BYTES);
            expect(text).toContain('Turns left out');
            expect(text).toContain('turn 4 ');
            expect(text).not.toContain('turn 0 ');
        });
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
