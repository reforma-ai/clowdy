import { SHARE_IMAGE_TOOL } from '@clowdy/protocol';
import { describe, expect, it } from 'vitest';

import {
    foldFinishedWork,
    forkPointId,
    groupToolRuns,
    hasMessageActions,
    type ItemBlock,
    type StreamBlock,
    streamBlocks,
    workedForLabel,
} from './turns';

import type { StreamItem, StreamItemBody } from '@clowdy/protocol';

let seq = 0;
const item = (body: StreamItemBody, at: number): StreamItem => ({ id: `i-${++seq}`, runId: 'r', seq, at, body });
const user = (at: number, text = 'Do it') => item({ kind: 'user', text }, at);
const said = (at: number, text = 'Done.') => item({ kind: 'assistant', text, done: true }, at);
const tool = (at: number) => item({ kind: 'tool', toolCallId: `t-${at}`, name: 'Read', input: {}, state: 'done' }, at);
const thought = (at: number, done = true) =>
    item({ kind: 'reasoning', text: 'Hm.', done, ...(done && { durationMs: 2000 }) }, at);
const note = (at: number) => item({ kind: 'note', text: 'started' }, at);
const failure = (at: number) => item({ kind: 'error', text: 'It failed' }, at);
const asking = (at: number) => item({ kind: 'question', questionId: `q-${at}`, title: 'Which one?', options: [] }, at);
const permission = (at: number, state: 'open' | 'decided' | 'cancelled' | 'expired' = 'open') =>
    item(
        {
            kind: 'approval',
            approvalId: `a-${at}`,
            title: 'ls',
            subject: { kind: 'command', command: 'ls' },
            decisions: ['allow_once', 'reject'],
            state,
            ...(state === 'decided' && { decision: 'allow_once' as const }),
        },
        at
    );

const shape = (blocks: StreamBlock[]) =>
    blocks.map(block => {
        if (block.kind === 'worked') return `worked(${block.items.length}): ${block.label}`;

        if (block.kind === 'automation') return `automation(${block.name})`;

        return block.kind === 'tools' || block.kind === 'imageViews' || block.kind === 'sharedImages'
            ? `${block.kind}(${block.items.length})`
            : block.item.body.kind;
    });

describe('foldFinishedWork', () => {
    it('folds explicit progress even when the turn ends without a report', () => {
        const status = item(
            { kind: 'assistant', text: 'Tests are running.', done: true, presentation: 'progress' },
            2000
        );
        const prompt = user(0);
        const reply = item({ kind: 'assistant', text: 'Use the release PR.', done: true, presentation: 'reply' }, 1000);
        const check = tool(1500);

        expect(shape(foldFinishedWork([prompt, status], false))).toEqual(['user', 'worked(1): Worked for 2s']);
        expect(foldFinishedWork([prompt, reply, check, status], false)).toEqual([
            { kind: 'item', item: prompt },
            { kind: 'worked', key: `worked-${check.id}`, label: 'Worked for 2s', items: [check, status] },
            { kind: 'item', item: reply, answer: true },
        ]);
    });

    it('keeps mcp_auth cards visible outside the worked fold in both pending and authorized states', () => {
        const pendingCard = item(
            {
                kind: 'mcp_auth',
                authId: 'mcp_1',
                serverId: 'srv_1',
                serverName: 'reforma',
                scope: 'space',
                projectId: 'prj_1',
                state: 'pending',
            },
            1500
        );
        const authorizedCard = item(
            {
                kind: 'mcp_auth',
                authId: 'mcp_2',
                serverId: 'srv_1',
                serverName: 'reforma',
                scope: 'space',
                projectId: 'prj_1',
                state: 'authorized',
                authorizedAt: 2500,
            },
            2000
        );

        expect(shape(foldFinishedWork([user(0), tool(1000), pendingCard, said(3000)], false))).toEqual([
            'user',
            'worked(1): Worked for 3s',
            'mcp_auth',
            'assistant',
        ]);
        expect(shape(foldFinishedWork([user(0), tool(1000), authorizedCard, said(3000)], false))).toEqual([
            'user',
            'worked(1): Worked for 3s',
            'mcp_auth',
            'assistant',
        ]);
        const continued = item(
            { kind: 'user', text: 'Signed in to reforma.', from: { kind: 'mcpAuth', serverName: 'reforma' } },
            3500
        );
        expect(shape(foldFinishedWork([user(0), tool(1000), authorizedCard, said(3000), continued], false))).toEqual([
            'user',
            'worked(1): Worked for 3s',
            'assistant',
            'user',
        ]);
    });

    it("folds the work between the person's message and the answer of a finished turn", () => {
        const items = [user(0), said(1000, 'Looking.'), tool(2000), tool(3000), note(4000), said(125_000, 'All done.')];

        expect(shape(foldFinishedWork(items, false))).toEqual(['user', 'worked(4): Worked for 2m 5s', 'assistant']);
    });

    it('folds a thought as work, and a thought that trails the answer too: it was thought before it', () => {
        expect(shape(foldFinishedWork([user(0), thought(500), said(1000)], false))).toEqual([
            'user',
            'worked(1): Worked for 1s',
            'assistant',
        ]);
        expect(shape(foldFinishedWork([user(0), thought(500), said(1000), thought(1500)], false))).toEqual([
            'user',
            'worked(2): Worked for 1s',
            'assistant',
        ]);
        // Only a thought after the answer: the fold holds it, and the answer is still last.
        expect(shape(foldFinishedWork([user(0), said(1000), thought(1500)], false))).toEqual([
            'user',
            'worked(1): Worked for 1s',
            'assistant',
        ]);
        // What else follows the answer stays where it came, a note for one.
        expect(shape(foldFinishedWork([user(0), said(1000), thought(1500), note(2000)], false))).toEqual([
            'user',
            'worked(1): Worked for 1s',
            'assistant',
            'note',
        ]);
        // A turn that went on past the person's next message is folded whole, even when it is only a thought.
        expect(shape(foldFinishedWork([user(0), thought(500), user(2000), said(3000)], true))).toEqual([
            'user',
            'worked(1): Worked for 1s',
            'user',
            'assistant',
        ]);
    });

    it('keeps the card of the last site the agent opened out of the fold, and folds the earlier ones', () => {
        const site = (at: number, url: string) =>
            item(
                {
                    kind: 'tool',
                    toolCallId: `site-${at}`,
                    name: 'browser',
                    input: { title: 'Open', url },
                    state: 'done',
                },
                at
            );
        const first = site(1000, 'https://example.com/one');
        const second = site(2000, 'https://example.com/two');
        const blocks = foldFinishedWork([user(0), first, tool(1500), second, tool(2500), said(5000)], false);

        expect(shape(blocks)).toEqual(['user', 'worked(3): Worked for 5s', 'tool', 'assistant']);
        expect(blocks[2]).toEqual({ kind: 'item', item: second });
        expect(blocks[1]).toMatchObject({ kind: 'worked', items: [first, expect.anything(), expect.anything()] });
    });

    it('keeps the answer and the message out of the fold', () => {
        const items = [user(0), tool(1000), said(5000, 'All done.')];
        const blocks = foldFinishedWork(items, false);

        expect(blocks[0]).toEqual({ kind: 'item', item: items[0] });
        expect(blocks[2]).toEqual({ kind: 'item', item: items[2], answer: true });
        expect(blocks[1]).toMatchObject({ kind: 'worked', items: [items[1]] });
    });

    it('leaves the latest turn open while the run is active', () => {
        const items = [user(0), tool(1000), said(5000, 'Half way.')];

        expect(shape(foldFinishedWork(items, true))).toEqual(['user', 'tool', 'assistant']);
    });

    it('folds an earlier turn even while the run is active', () => {
        const items = [user(0), tool(1000), said(5000), user(6000), tool(7000)];

        expect(shape(foldFinishedWork(items, true))).toEqual([
            'user',
            'worked(1): Worked for 5s',
            'assistant',
            'user',
            'tool',
        ]);
    });

    it('folds nothing when there is no work between the message and the answer', () => {
        expect(shape(foldFinishedWork([user(0), said(1000)], false))).toEqual(['user', 'assistant']);
    });

    it('leaves the latest turn open when it ended without an answer, and folds all of an earlier one that has none', () => {
        const stopped = [user(0), tool(1000), tool(2000)];

        expect(shape(foldFinishedWork(stopped, false))).toEqual(['user', 'tool', 'tool']);
        expect(shape(foldFinishedWork([...stopped, user(3000), said(4000)], false))).toEqual([
            'user',
            'worked(2): Worked for 2s',
            'user',
            'assistant',
        ]);
    });

    it('does not fold an error away, and keeps what follows the answer', () => {
        const items = [user(0), tool(1000), failure(2000), tool(3000), said(4000, 'Could not.'), note(5000)];

        expect(shape(foldFinishedWork(items, false))).toEqual([
            'user',
            'worked(2): Worked for 4s',
            'error',
            'assistant',
            'note',
        ]);
    });

    it('does not fold away a request for permission that waits, and folds one that is settled with the work', () => {
        // The turn is over (the person wrote past it), and the open card must still be seen.
        expect(
            shape(foldFinishedWork([user(0), said(1000, 'Looking.'), permission(2000), tool(3000), said(4000)], false))
        ).toEqual(['user', 'worked(2): Worked for 4s', 'approval', 'assistant']);

        for (const state of ['cancelled', 'expired'] as const) {
            expect(
                shape(
                    foldFinishedWork(
                        [user(0), said(1000, 'Looking.'), permission(2000, state), tool(3000), said(4000)],
                        false
                    )
                )
            ).toEqual(['user', 'worked(3): Worked for 4s', 'assistant']);
        }
    });

    it('leaves out a request that was allowed, and keeps one that was refused', () => {
        const items = (decision: 'allow_once' | 'allow_always' | 'reject') => [
            user(0),
            tool(1000),
            { ...permission(2000, 'decided'), body: { ...permission(2000, 'decided').body, decision } } as StreamItem,
            tool(3000),
        ];

        for (const decision of ['allow_once', 'allow_always'] as const) {
            expect(shape(foldFinishedWork(items(decision), true))).toEqual(['user', 'tool', 'tool']);
            expect(shape(streamBlocks(items(decision), true))).toEqual(['user', 'tools(2)']);
        }

        expect(shape(foldFinishedWork(items('reject'), true))).toEqual(['user', 'tool', 'approval', 'tool']);
    });

    it('does not fold a question away', () => {
        const items = [user(0), tool(1000), asking(2000), tool(3000), said(4000, 'Went with the first.')];

        expect(shape(foldFinishedWork(items, false))).toEqual([
            'user',
            'worked(2): Worked for 4s',
            'question',
            'assistant',
        ]);
    });

    it("keeps an error that follows the message of the person's at once, whatever comes after", () => {
        expect(shape(foldFinishedWork([user(0), failure(1000), user(2000), tool(3000), said(4000)], false))).toEqual([
            'user',
            'error',
            'user',
            'worked(1): Worked for 2s',
            'assistant',
        ]);
        expect(shape(foldFinishedWork([user(0), failure(1000)], false))).toEqual(['user', 'error']);
    });

    it("draws nothing for an empty stream, and keeps two messages of the person's in a row apart", () => {
        expect(foldFinishedWork([], false)).toEqual([]);
        expect(shape(foldFinishedWork([user(0), user(1000), tool(2000), said(3000)], false))).toEqual([
            'user',
            'user',
            'worked(1): Worked for 2s',
            'assistant',
        ]);
    });

    it("treats a stream that starts without a message of the person's as one turn", () => {
        expect(shape(foldFinishedWork([tool(0), said(2000)], false))).toEqual([
            'worked(1): Worked for 2s',
            'assistant',
        ]);
    });

    it('does not take a message still being written for the answer', () => {
        const writing = item({ kind: 'assistant', text: 'Half', done: false }, 3000);

        expect(shape(foldFinishedWork([user(0), tool(1000), writing], false))).toEqual(['user', 'tool', 'assistant']);
    });

    it('folds long and multiline progress comments with the rest of the work', () => {
        const prompt = user(0);
        const work = [
            said(1000, 'Still checking the edge cases. '.repeat(10).trim()),
            tool(2000),
            said(3000, 'The first check passed.\nI am running the rest.'),
            tool(4000),
            said(5000, 'The checks are almost done.'),
            thought(6000),
        ];
        const answer = said(8000, 'The form works.');

        expect(foldFinishedWork([prompt, ...work, answer], false)).toEqual([
            { kind: 'item', item: prompt },
            { kind: 'worked', key: `worked-${work[0].id}`, label: 'Worked for 8s', items: work },
            { kind: 'item', item: answer, answer: true },
        ]);
    });
});

/** The ids of the blocks marked as an answer. */
const answers = (blocks: StreamBlock[]) =>
    blocks.flatMap(block => (block.kind === 'item' && block.answer ? [block.item.id] : []));

describe('foldFinishedWork answers', () => {
    it('marks the last written message of a finished turn, whether or not its work folds', () => {
        const folded = [user(0), tool(1000), said(2000, 'Looking.'), tool(3000), said(4000, 'All done.')];
        const bare = [user(5000), said(6000, 'Hello.')];

        expect(answers(foldFinishedWork([...folded, ...bare], false))).toEqual([folded[4].id, bare[1].id]);
    });

    it('marks the answer of every turn that is over, and none of the live one', () => {
        const items = [user(0), tool(1000), said(2000, 'First.'), user(3000), tool(4000), said(5000, 'Half way.')];

        expect(answers(foldFinishedWork(items, true))).toEqual([items[2].id]);
        expect(answers(foldFinishedWork(items, false))).toEqual([items[2].id, items[5].id]);
    });

    it('marks no answer for a turn that stopped without one, or while its message is still arriving', () => {
        const writing = item({ kind: 'assistant', text: 'Half', done: false }, 3000);

        expect(answers(foldFinishedWork([user(0), tool(1000), tool(2000)], false))).toEqual([]);
        expect(answers(foldFinishedWork([user(0), tool(1000), writing], false))).toEqual([]);
        expect(answers(foldFinishedWork([user(0), said(1000, '  ')], false))).toEqual([]);
    });

    it('marks the answer that precedes a trailing note, and never an item inside the fold', () => {
        const items = [user(0), said(1000, 'Looking.'), tool(2000), said(3000, 'Done.'), note(4000)];
        const blocks = foldFinishedWork(items, false);

        expect(answers(blocks)).toEqual([items[3].id]);
        expect(blocks.find(block => block.kind === 'worked')).toMatchObject({ items: [items[1], items[2]] });
    });
});

describe('hasMessageActions', () => {
    const block = (entry: StreamItem, answer?: true): StreamBlock => ({
        kind: 'item',
        item: entry,
        ...(answer && { answer }),
    });

    it('is true for what the person wrote and for an answer', () => {
        expect(hasMessageActions(block(user(0)))).toBe(true);
        expect(hasMessageActions(block(said(1000), true))).toBe(true);
    });

    it('is false for what an agent or a thread wrote, and for the rest of a stream', () => {
        const fromThread = item(
            { kind: 'user', text: 'Done', from: { kind: 'thread', chatId: 'c-2', title: 'Fix login' } },
            0
        );
        const notice = item({ kind: 'user', text: 'Stopped', from: { kind: 'threadNotice', threads: [] } }, 0);

        expect(hasMessageActions(block(fromThread))).toBe(false);
        expect(hasMessageActions(block(notice))).toBe(false);
        expect(hasMessageActions(block(said(1000)))).toBe(false);
        expect(hasMessageActions(block(tool(1000)))).toBe(false);
        expect(hasMessageActions(block(note(1000)))).toBe(false);
        expect(hasMessageActions(block(failure(1000)))).toBe(false);
        expect(hasMessageActions({ kind: 'worked', key: 'w', label: 'Worked', items: [user(0)] })).toBe(false);
    });
});

describe('forkPointId', () => {
    /** Items with the numbers a fork keeps from its source: not one after the other. */
    const numbered = (...seqs: number[]): StreamItem[] =>
        seqs.map(n => ({ id: `n-${n}`, runId: 'r', seq: n, at: n, body: { kind: 'note', text: 'x' } }));

    it('is the item whose number is the fork point', () => {
        expect(forkPointId(numbered(1, 2, 3, 6, 7, 8), 6)).toBe('n-6');
        expect(forkPointId(numbered(1, 2, 3), 3)).toBe('n-3');
    });

    it('is the last item before the number when the stream skips it', () => {
        expect(forkPointId(numbered(1, 2, 3, 7, 8), 6)).toBe('n-3');
    });

    it('is nothing when the stream stops short of the number, or has nothing before it', () => {
        expect(forkPointId(numbered(1, 2, 3), 6)).toBeUndefined();
        expect(forkPointId(numbered(7, 8), 6)).toBeUndefined();
        expect(forkPointId([], 6)).toBeUndefined();
    });
});

describe('workedForLabel', () => {
    it('writes seconds, minutes and hours', () => {
        expect(workedForLabel(0, 400)).toBe('Worked for 1s');
        expect(workedForLabel(5, 5)).toBe('Worked for 1s');
        expect(workedForLabel(0, 59_000)).toBe('Worked for 59s');
        expect(workedForLabel(0, 120_000)).toBe('Worked for 2m');
        expect(workedForLabel(0, 3_725_000)).toBe('Worked for 1h 2m');
    });

    it('says only "Worked" when the times do not make a duration', () => {
        expect(workedForLabel(5, 1)).toBe('Worked');
        expect(workedForLabel(Number.NaN, 1)).toBe('Worked');
    });
});

describe('groupToolRuns', () => {
    const named = (name: string, at: number) =>
        item({ kind: 'tool', toolCallId: `t-${at}`, name, input: {}, state: 'done' }, at);

    it('puts two or more calls in a row under one block, in order, and leaves a call alone as it is', () => {
        const items = [
            user(0),
            tool(1000),
            tool(2000),
            tool(3000),
            said(4000, 'Half way.'),
            tool(5000),
            said(6000, 'More.'),
        ];
        const blocks = groupToolRuns(foldFinishedWork(items, true));

        expect(shape(blocks)).toEqual(['user', 'tools(3)', 'assistant', 'tool', 'assistant']);
        expect(blocks[1]).toEqual({
            kind: 'tools',
            key: `tools-${items[1].id}`,
            items: [items[1], items[2], items[3]],
        });
    });

    it('makes a phase of each run of calls, with the commentary of the agent between them', () => {
        const items = [
            user(0),
            tool(1000),
            tool(2000),
            said(3000, 'Now the build.'),
            tool(4000),
            tool(5000),
            said(6000, 'Green.'),
            tool(7000),
            tool(8000),
        ];

        expect(shape(groupToolRuns(foldFinishedWork(items, true)))).toEqual([
            'user',
            'tools(2)',
            'assistant',
            'tools(2)',
            'assistant',
            'tools(2)',
        ]);
    });

    it('keeps the thoughts of a run in it: the one that starts it, those between the calls and the one that ends it', () => {
        const items = [user(0), thought(500), tool(1000), thought(1500), tool(2000), thought(2500, false)];
        const blocks = groupToolRuns(foldFinishedWork(items, true));

        expect(shape(blocks)).toEqual(['user', 'tools(5)']);
        expect(blocks[1]).toMatchObject({ kind: 'tools', items: items.slice(1) });
    });

    it('leaves a thought alone as it is, and with a single call: a group is for two calls or more', () => {
        expect(
            shape(
                groupToolRuns(
                    foldFinishedWork(
                        [user(0), thought(500), said(1000, 'Looking.'), thought(1500), tool(2000), tool(3000)],
                        true
                    )
                )
            )
        ).toEqual(['user', 'reasoning', 'assistant', 'tools(3)']);
        expect(
            shape(
                groupToolRuns(
                    foldFinishedWork(
                        [user(0), thought(500), tool(1000), said(2000, 'Looked.'), tool(3000), thought(3500)],
                        true
                    )
                )
            )
        ).toEqual(['user', 'reasoning', 'tool', 'assistant', 'tool', 'reasoning']);
    });

    it('reads thoughts that follow one another as one thought, with the words joined and the times added, going on while its last piece is', () => {
        const pieces = [
            item({ kind: 'reasoning', text: '**Reading the form**', done: true, durationMs: 2000 }, 500),
            item({ kind: 'reasoning', text: '\nThe price is set late.\n', done: true, durationMs: 1500 }, 1000),
        ];
        const [, merged] = groupToolRuns(foldFinishedWork([user(0), ...pieces], true));

        expect(merged).toEqual({
            kind: 'item',
            item: {
                ...pieces[0],
                body: {
                    kind: 'reasoning',
                    text: '**Reading the form**\n\nThe price is set late.',
                    done: true,
                    durationMs: 3500,
                },
            },
        });

        const [, going] = groupToolRuns(
            foldFinishedWork(
                [user(0), pieces[0], item({ kind: 'reasoning', text: 'And then', done: false }, 1000)],
                true
            )
        );

        expect(going).toMatchObject({
            item: { body: { kind: 'reasoning', text: '**Reading the form**\n\nAnd then', done: false } },
        });
        expect(going).not.toMatchObject({ item: { body: { durationMs: expect.anything() } } });
    });

    it('does not join thoughts that something stands between, and a run takes the merged thought as one row', () => {
        expect(
            shape(
                groupToolRuns(
                    foldFinishedWork(
                        [
                            user(0),
                            thought(500),
                            thought(600),
                            said(1000, 'Looking.'),
                            thought(1500),
                            thought(1600),
                            tool(2000),
                            thought(2500),
                            thought(2600),
                            tool(3000),
                        ],
                        true
                    )
                )
            )
        ).toEqual(['user', 'reasoning', 'assistant', 'tools(4)']);
        expect(
            groupToolRuns(foldFinishedWork([user(0), thought(500), thought(600), tool(1000), tool(2000)], true)).map(
                block => (block.kind === 'tools' ? block.items.length : 0)
            )
        ).toEqual([0, 3]);
    });

    it('keeps sub-agents inside a run and ends the run at a compaction, with thoughts staying in the run', () => {
        const items = [
            user(0),
            tool(1000),
            tool(2000),
            thought(2500),
            named('Agent', 3000),
            thought(3500),
            tool(4000),
            tool(5000),
            thought(5500),
            named('compact', 6000),
        ];

        expect(shape(groupToolRuns(foldFinishedWork(items, true)))).toEqual(['user', 'tools(8)', 'tool']);
    });

    it('ends a run at anything that is not a call: a note, an error, a question', () => {
        const items = [
            user(0),
            tool(1000),
            tool(2000),
            note(3000),
            tool(4000),
            tool(5000),
            failure(6000),
            tool(7000),
            tool(8000),
            asking(9000),
        ];

        expect(shape(groupToolRuns(foldFinishedWork(items, true)))).toEqual([
            'user',
            'tools(2)',
            'note',
            'tools(2)',
            'error',
            'tools(2)',
            'question',
        ]);
    });

    it('folds sub-agents into a tool run while keeping compaction out as a line of its own', () => {
        const items = [
            user(0),
            tool(1000),
            named('Agent', 2000),
            tool(3000),
            tool(4000),
            named('compact', 5000),
            tool(6000),
        ];

        expect(shape(groupToolRuns(foldFinishedWork(items, true)))).toEqual(['user', 'tools(4)', 'tool', 'tool']);
    });

    it('folds thread notices into tool runs and into Worked once the turn finishes, while keeping an earlier answer visible', () => {
        const singleNotice = (at: number, id = 'c-1') =>
            item(
                {
                    kind: 'user',
                    text: '',
                    from: {
                        kind: 'threadNotice',
                        threads: [{ chatId: id, title: 'Worker', outcome: 'finished', text: 'Done' }],
                    },
                },
                at
            );
        const batchNotice = (at: number) =>
            item(
                {
                    kind: 'user',
                    text: '',
                    from: {
                        kind: 'threadNotice',
                        threads: [
                            { chatId: 'c-1', title: 'One', outcome: 'finished' },
                            { chatId: 'c-2', title: 'Two', outcome: 'finished' },
                        ],
                    },
                },
                at
            );

        // Multiple threads in one notice collapse into a single phase even with no other tools.
        expect(shape(groupToolRuns(foldFinishedWork([batchNotice(1000)], true)))).toEqual(['tools(1)']);
        // A single-thread notice stays one compact row alone, or joins adjacent tools into one phase.
        expect(shape(groupToolRuns(foldFinishedWork([singleNotice(1000)], true)))).toEqual(['user']);
        expect(shape(groupToolRuns(foldFinishedWork([singleNotice(1000), tool(2000)], true)))).toEqual(['tools(2)']);
        // Back-to-back notices after a turn without an answer stay in the same phase.
        expect(
            shape(groupToolRuns(foldFinishedWork([user(0), tool(1000), singleNotice(2000), tool(3000)], true)))
        ).toEqual(['user', 'tools(3)']);
        // A tool call after a short update shows work continued before the thread notice arrived.
        expect(
            shape(
                foldFinishedWork(
                    [user(0), said(1000, 'Checking.'), tool(2000), singleNotice(3000), said(4000, 'All done.')],
                    false
                )
            )
        ).toEqual(['user', 'worked(3): Worked for 4s', 'assistant']);
        // After an assistant answer, a notice opens a new turn and folds into Worked when that turn finishes.
        expect(
            shape(
                groupToolRuns(
                    foldFinishedWork(
                        [
                            user(0),
                            tool(1000),
                            said(2000, 'Started.'),
                            singleNotice(3000),
                            tool(4000),
                            said(5000, 'All done.'),
                        ],
                        false
                    )
                )
            )
        ).toEqual(['user', 'worked(1): Worked for 2s', 'assistant', 'worked(2): Worked for 2s', 'assistant']);
    });

    it("keeps the step that makes the chat's worktree out of a run: a line of its own, with its log, before the agent's calls", () => {
        const items = [user(0), named('workspace', 500), tool(1000), tool(2000)];

        expect(shape(groupToolRuns(foldFinishedWork(items, true)))).toEqual(['user', 'tool', 'tools(2)']);
    });

    it('leaves the calls of a fold in it, for the view to group when the fold opens, and groups the same calls outside one', () => {
        const items = [user(0), tool(1000), tool(2000), said(3000, 'Done.')];
        const [, worked] = groupToolRuns(foldFinishedWork(items, false));

        expect(worked).toMatchObject({ kind: 'worked', items: [items[1], items[2]] });
        expect(shape(groupToolRuns(foldFinishedWork(items.slice(0, 3), true)))).toEqual(['user', 'tools(2)']);
    });

    it('groups the items of a fold when it is given them as blocks, as the view does', () => {
        const items = [tool(1000), tool(2000), said(3000, 'Half way.'), tool(4000)];
        const blocks = groupToolRuns(items.map((entry): ItemBlock => ({ kind: 'item', item: entry })));

        expect(shape(blocks)).toEqual(['tools(2)', 'assistant', 'tool']);
    });

    it('does not take the final answer of a turn, which is an item with no tool in it', () => {
        const items = [user(0), tool(1000), tool(2000), said(3000, 'Done.')];

        expect(shape(groupToolRuns(foldFinishedWork(items, false)))).toEqual([
            'user',
            'worked(2): Worked for 3s',
            'assistant',
        ]);
    });
});

describe('streamBlocks', () => {
    const conversation = () => [
        user(0),
        thought(500),
        tool(1000),
        thought(1500),
        tool(2000),
        said(3000),
        user(4000),
        tool(5000),
        tool(6000),
        item({ kind: 'assistant', text: 'Half an ans', done: false }, 7000),
    ];

    it.each([true, false])('shows what the fold and the grouping show, turn by turn (active: %s)', active => {
        const items = conversation();

        expect(streamBlocks(items, active)).toEqual(groupToolRuns(foldFinishedWork(items, active)));
    });

    it('reuses earlier turns until a child link in that turn changes', () => {
        const items = conversation();
        const first = streamBlocks(items, true, new Set(['another-run:call']));
        const unrelated = streamBlocks(items, true, new Set(['another-run:call', 'another-run:second']));
        const linked = streamBlocks(items, true, new Set(['r:t-1000']));
        const removed = streamBlocks(items, true, new Set());

        expect(unrelated[0]).toBe(first[0]);
        expect(linked[0]).not.toBe(unrelated[0]);
        expect(removed[0]).not.toBe(linked[0]);
    });

    it("keeps the blocks of a turn the person wrote past while the latest one streams, and makes them again when one of the turn's items changes", () => {
        const items = conversation();
        const first = streamBlocks(items, true);
        const streamed = items.map((entry, at) =>
            at === items.length - 1
                ? { ...entry, body: { kind: 'assistant' as const, text: 'Half an answer', done: false } }
                : entry
        );
        const second = streamBlocks(streamed, true);
        const edited = streamed.map((entry, at) =>
            at === 5 ? { ...entry, body: { kind: 'assistant' as const, text: 'Redone.', done: true } } : entry
        );
        const third = streamBlocks(edited, true);

        expect({
            keptWhileStreaming: second.slice(0, 3).every((block, at) => block === first[at]),
            remadeOnEdit: third[0] === second[0],
        }).toEqual({ keptWhileStreaming: true, remadeOnEdit: false });
    });
});

it('puts browser calls and other consecutive tools in one group', () => {
    const browser = (at: number) =>
        item(
            {
                kind: 'tool',
                name: 'browser',
                toolCallId: `b-${at}`,
                state: 'done',
                input: { title: 'Use site' },
                images: [{ id: `image-${at}`, mimeType: 'image/jpeg' }],
            },
            at
        );
    const blocks = groupToolRuns(
        foldFinishedWork([user(0), browser(1), browser(2), tool(3), tool(4), browser(5), browser(6)], true)
    );
    expect(shape(blocks)).toEqual(['user', 'tools(6)']);
});

describe('clowdy image generate shell row suppression', () => {
    const shell = (at: number, command: string, state: 'running' | 'done' | 'error' = 'done', error?: string) =>
        item(
            {
                kind: 'tool',
                name: 'Bash',
                toolCallId: `sh-${at}`,
                state,
                input: { command },
                ...(error && { error }),
            },
            at
        );
    const card = (at: number, state: 'running' | 'done' | 'error' = 'done', error?: string) =>
        item(
            {
                kind: 'tool',
                name: 'image_generation',
                toolCallId: `img-${at}`,
                state,
                input: { prompt: 'A cat', count: 1 },
                ...(error && { error }),
            },
            at
        );

    it('hides the shell row beside an image_generation card while running, done, or failed with a card', () => {
        const running = streamBlocks(
            [user(0), shell(1, 'clowdy image generate "A cat"', 'running'), card(2, 'running')],
            true
        );
        expect(shape(running)).toEqual(['user', 'tool']);
        expect((running[1] as Extract<(typeof running)[number], { kind: 'item' }>).item.body).toMatchObject({
            name: 'image_generation',
        });

        const done = streamBlocks([user(0), shell(1, 'clowdy image generate "A cat"', 'done'), card(2, 'done')], false);
        expect(shape(done)).toEqual(['user', 'tool']);

        const failedWithCard = streamBlocks(
            [
                user(0),
                shell(1, 'clowdy image generate "A cat"', 'error', 'Limit reached'),
                card(2, 'error', 'Limit reached'),
            ],
            true
        );
        expect(shape(failedWithCard)).toEqual(['user', 'tool']);
        expect(
            (failedWithCard[1] as Extract<(typeof failedWithCard)[number], { kind: 'item' }>).item.body
        ).toMatchObject({
            name: 'image_generation',
        });
    });

    it('keeps a failed clowdy image generate command visible when no image card shows the failure', () => {
        const noCard = streamBlocks([user(0), shell(1, 'clowdy image generate "A cat"', 'error', 'Off')], true);
        expect(shape(noCard)).toEqual(['user', 'tool']);
        expect((noCard[1] as Extract<(typeof noCard)[number], { kind: 'item' }>).item.body).toMatchObject({
            name: 'Bash',
        });

        // A succeeded card from an earlier call in the same turn must not hide a later unpaired failure.
        const mixed = streamBlocks(
            [
                user(0),
                shell(1, 'clowdy image generate "A cat"', 'done'),
                card(2, 'done'),
                shell(3, 'clowdy image generate --bad', 'error', 'Unknown option'),
            ],
            true
        );
        expect(shape(mixed)).toEqual(['user', 'tool', 'tool']);
        expect((mixed[2] as Extract<(typeof mixed)[number], { kind: 'item' }>).item.body).toMatchObject({
            name: 'Bash',
        });
    });

    it('pairs a command with the card that came after it, and never with the image of an agent’s own tool', () => {
        const names = (blocks: ReturnType<typeof streamBlocks>) =>
            blocks.flatMap(block => (block.kind === 'item' && block.item.body.kind === 'tool' ? [block.item.id] : []));
        const retried = [
            user(0),
            shell(1, 'clowdy image generate --bad', 'error', 'Unknown option'),
            shell(2, 'clowdy image generate "A cat"', 'error', 'Limit reached'),
            card(3, 'error', 'Limit reached'),
        ];
        expect(names(streamBlocks(retried, true))).toEqual([retried[1]!.id, retried[3]!.id]);

        const own = item(
            {
                kind: 'tool',
                name: 'image_generation',
                toolCallId: 'own',
                state: 'error',
                input: { prompt: 'A cat' },
                error: 'No image came back',
            },
            2
        );
        const failed = shell(1, 'clowdy image generate "A cat"', 'error', 'Unknown command');
        expect(names(streamBlocks([user(0), failed, own], true))).toEqual([failed.id, own.id]);
    });

    it('keeps clowdy image generate --help visible', () => {
        const help = streamBlocks([user(0), shell(1, 'clowdy image generate --help', 'done'), card(2, 'done')], true);
        expect(shape(help)).toEqual(['user', 'tool', 'tool']);
    });
});

describe('shared image gallery grouping', () => {
    const shell = (at: number, command: string, state: 'running' | 'done' | 'error' = 'done', error?: string) =>
        item(
            {
                kind: 'tool',
                name: 'Bash',
                toolCallId: `sh-${at}`,
                state,
                input: { command },
                ...(error && { error }),
            },
            at
        );
    const shared = (at: number, title: string) =>
        item(
            {
                kind: 'tool',
                name: SHARE_IMAGE_TOOL,
                toolCallId: `share-${at}`,
                state: 'done',
                input: { title },
                images: [{ id: `img-${at}`, mimeType: 'image/png', original: true }],
            },
            at
        );

    it('groups consecutive shared images into one gallery in both finished and live turns and drops paired share-image commands', () => {
        const items = [
            user(0),
            tool(500),
            shell(1000, 'clowdy chat share-image /tmp/a.png --title "Light"'),
            shared(1100, 'Light'),
            shell(1200, 'clowdy chat share-image /tmp/b.png --title "Dark"'),
            shared(1300, 'Dark'),
            said(2000, 'Done.'),
        ];

        expect(shape(streamBlocks(items, false))).toEqual([
            'user',
            'worked(1): Worked for 2s',
            'sharedImages(2)',
            'assistant',
        ]);
        expect(shape(streamBlocks(items.slice(0, -1), true))).toEqual(['user', 'tool', 'sharedImages(2)']);
    });

    it('keeps failed share-image commands and --help visible and splits galleries separated by text', () => {
        const failed = streamBlocks(
            [
                user(0),
                shell(1000, 'clowdy chat share-image /tmp/missing.png', 'error', 'Not found'),
                shell(1100, 'clowdy chat share-image --help', 'done'),
                shared(1200, 'First'),
                said(1300, 'And after:'),
                shared(1400, 'Second'),
            ],
            true
        );

        expect(shape(failed)).toEqual(['user', 'tools(2)', 'sharedImages(1)', 'assistant', 'sharedImages(1)']);
    });
});

describe('the card of an automation an agent saved', () => {
    const answer = (id: string, name: string) => JSON.stringify({ id, name, enabled: false, version: 2 }, null, 2);
    const shell = (at: number, command: string, output: string, state: 'done' | 'error' = 'done') =>
        item({ kind: 'tool', toolCallId: `s-${at}`, name: 'Bash', input: { command }, output, state }, at);
    const save = (at: number, name: string) =>
        shell(at, `clowdy automation save "${name}" --base 1 --file a.yaml`, answer(`auto_${name}`, name));

    it('should show one card for an automation, under the answer of the turn that saved it last', () => {
        const items = [user(0), save(1000, 'Notes'), said(2000), user(3000), save(4000, 'Notes'), said(5000)];

        expect(shape(streamBlocks(items, false))).toEqual([
            'user',
            'worked(1): Worked for 2s',
            'assistant',
            'user',
            'worked(1): Worked for 2s',
            'assistant',
            'automation(Notes)',
        ]);
    });

    it('should show a card for each automation, also of a new one written in the same command', () => {
        const command = "cat > a.yaml <<'EOF'\nname: Triage\nEOF\nclowdy automation new --file a.yaml";
        const items = [user(0), save(1000, 'Notes'), shell(2000, command, answer('auto_t', 'Triage')), said(3000)];

        expect(shape(streamBlocks(items, false)).slice(-2)).toEqual(['automation(Notes)', 'automation(Triage)']);
    });

    it.each([
        ['a refused save', shell(1000, 'clowdy automation save Notes --base 1', 'conflict: newer version', 'error')],
        ['a read', shell(1000, 'clowdy automation get Notes', answer('auto_n', 'Notes'))],
        ['a switch', shell(1000, 'clowdy automation on Notes', answer('auto_n', 'Notes'))],
        [
            'another command with the same words in its output',
            shell(1000, 'cat answer.json', answer('auto_n', 'Notes')),
        ],
    ])('should show none after %s', (_what, call) => {
        expect(streamBlocks([user(0), call, said(2000)], false).map(({ kind }) => kind)).not.toContain('automation');
    });
});
