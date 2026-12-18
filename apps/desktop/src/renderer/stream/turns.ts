import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';

import { browserNavigationUrl, isVisualAction } from './browserTool';
import { COMPACT_TOOL } from './compaction';
import { isImageView } from './imageViews';
import { isSubagentTool } from './subagents';
import { isBrowserCall, isImageGenerationTool, WORKSPACE_TOOL } from './toolView';

import type { StreamItem } from '@clowdy/protocol';

/** An item as it is. */
export type ItemBlock = Extract<StreamBlock, { kind: 'item' }>;

/** Tool calls that follow one another, and the thoughts before, between and after them, drawn under one line that tells what the calls did (`ToolGroup`). */
export interface ToolRun {
    kind: 'tools';
    key: string;
    items: StreamItem[];
}

/**
 * What a stream draws, in order: an item as it is, the work of a finished turn folded under one line, or a run of tool calls under one line. `answer` marks
 * the final answer of a finished turn (a turn still running has none yet). `foldFinishedWork` makes the first two; `groupToolRuns` adds the third.
 */
export type StreamBlock =
    | { kind: 'item'; item: StreamItem; answer?: true; actions?: true }
    | { kind: 'worked'; key: string; label: string; items: StreamItem[] }
    | ToolRun
    | { kind: 'imageViews'; key: string; items: StreamItem[] };

/** "Worked for 25s", "Worked for 2m 5s", "Worked for 1h 10m". */
export function workedForLabel(startedAt: number, endedAt: number): string {
    if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt < startedAt)
        return m.desktop_conversation_worked();

    const seconds = Math.max(1, Math.round((endedAt - startedAt) / 1000));

    if (seconds < 60) return m.desktop_conversation_worked_for_value0_s({ value0: seconds });

    const minutes = Math.floor(seconds / 60);

    if (minutes < 60)
        return seconds % 60 === 0
            ? m.desktop_conversation_worked_for_value0_m({ value0: minutes })
            : m.desktop_conversation_worked_for_value0_m_value1_s({ value0: minutes, value1: seconds % 60 });

    const hours = Math.floor(minutes / 60);

    return minutes % 60 === 0
        ? m.desktop_conversation_worked_for_value0_h({ value0: hours })
        : m.desktop_conversation_worked_for_value0_h_value1_m({ value0: hours, value1: minutes % 60 });
}

/** The answer of a turn: its last message with text in it, written out. */
const isAnswer = (item: StreamItem) => item.body.kind === 'assistant' && item.body.done && item.body.text.trim() !== '';

const isThought = (item: StreamItem) => item.body.kind === 'reasoning';

/** What the person must see even in a turn that is over: a failure, a question put to them, and a request for permission that still waits (a refused one is work like any call, an allowed one is not drawn). */
const needsAttention = (item: StreamItem) =>
    item.body.kind === 'error' ||
    item.body.kind === 'question' ||
    (item.body.kind === 'tool' &&
        !isImageView(item.body) &&
        !isBrowserCall(item.body.name) &&
        (Boolean(browserNavigationUrl(item.body)) ||
            isVisualAction(item.body) ||
            isImageGenerationTool(item.body.name) ||
            item.body.images !== undefined ||
            Boolean(item.body.imageError))) ||
    (item.body.kind === 'approval' && item.body.state === 'open');

function plain(turn: readonly StreamItem[], answer?: StreamItem): StreamBlock[] {
    return turn.map(item => (item === answer ? { kind: 'item', item, answer: true } : { kind: 'item', item }));
}

/** Length from which a single-line intermediate assistant message counts as a real answer rather than pre-tool narration. */
const SUBSTANTIVE_ANSWER_CHARS = 180;

const isToolWork = (item: StreamItem) => item.body.kind === 'tool' || item.body.kind === 'approval';

/** Multi-line messages or longer prose are real answers rather than short single-line narration ("Looking.") before a tool call. */
const isSubstantiveText = (text: string) => {
    const trimmed = text.trim();

    return trimmed.length >= SUBSTANTIVE_ANSWER_CHARS || trimmed.includes('\n');
};

/**
 * An earlier completed assistant message in a turn stays outside "Worked for" when no tool work follows it before the
 * final answer (e.g. answer -> reasoning -> follow-up) or when its text is substantive.
 */
function isKeptIntermediateAnswer(item: StreamItem, index: number, lastToolWork: number): boolean {
    if (!isAnswer(item) || item.body.kind !== 'assistant') return false;

    return isSubstantiveText(item.body.text) || index > lastToolWork;
}

function foldSegment(
    between: readonly StreamItem[],
    trailing: readonly StreamItem[],
    startAt: number,
    endAt: number,
    kept: (item: StreamItem) => boolean,
    tail: StreamBlock[]
): StreamBlock[] {
    const work = [...between.filter(item => !kept(item)), ...trailing];

    if (work.length === 0) return [...plain(between), ...tail];

    const label = workedForLabel(startAt, endAt);

    return [
        { kind: 'worked', key: `worked-${work[0].id}`, label, items: work },
        ...plain(between.filter(kept)),
        ...tail,
    ];
}

/**
 * A turn that is over keeps what the person said, the answer (plus any substantive or post-tool-less earlier answers),
 * and folds the work around them (tool calls, notes and brief pre-tool narration) under "Worked for" lines in chronological
 * segments. Errors, questions and open requests for permission stay out of the fold. A thought that comes after the answer was
 * thought before it, as far as the person can tell, so it joins the work in the fold and is no loose line under the answer.
 */
function foldTurn(turn: StreamItem[], answered: boolean): StreamBlock[] {
    const head = turn[0].body.kind === 'user' ? 1 : 0;
    const answerAt = turn.findLastIndex(isAnswer);
    const answer = turn[answerAt];

    // The latest turn without an answer (stopped, failed) stays open; a turn the person has since written past folds all.
    if (answerAt < 0 && !answered) return plain(turn);

    const end = answerAt < 0 ? turn.length : answerAt;
    const between = turn.slice(head, end);
    const after = turn.slice(end);
    // The last site the agent opened stays out of the fold with its card: it is the page the person may want to open.
    const lastSite = between.findLast(
        item => item.body.kind === 'tool' && isBrowserCall(item.body.name) && Boolean(browserNavigationUrl(item.body))
    );
    const kept = (item: StreamItem) => needsAttention(item) || item === lastSite;
    const blocks: StreamBlock[] = [...plain(turn.slice(0, head))];
    let lastToolWork = -1;

    if (answerAt >= 0) {
        for (let index = end - 1; index >= head; index--) {
            if (isToolWork(turn[index])) {
                lastToolWork = index;
                break;
            }
        }
    }

    let segStart = head;
    let segStartAt = turn[0].at;

    for (let index = head; index < end; index++) {
        if (!isKeptIntermediateAnswer(turn[index], index, lastToolWork)) continue;

        const item = turn[index];

        blocks.push(
            ...foldSegment(turn.slice(segStart, index), [], segStartAt, item.at, kept, [
                { kind: 'item', item, actions: true },
            ])
        );
        segStart = index + 1;
        segStartAt = item.at;
    }

    blocks.push(
        ...foldSegment(
            turn.slice(segStart, end),
            after.filter(isThought),
            segStartAt,
            (answer ?? turn.at(-1)!).at,
            kept,
            plain(
                after.filter(item => !isThought(item)),
                answer
            )
        )
    );

    return blocks;
}

/** The blocks that carry a row of message actions: what the person wrote (not an agent's or a thread's words), the final answer of a finished turn, and kept intermediate answers. */
export function hasMessageActions(block: StreamBlock): block is Extract<StreamBlock, { kind: 'item' }> {
    if (block.kind !== 'item') return false;

    const { body } = block.item;

    return block.answer === true || block.actions === true || (body.kind === 'user' && !body.from);
}

/**
 * The item a fork's divider follows: the one whose `seq` is `atSeq` (the answer the fork was made at), else, when that number is missing from the stream,
 * the last item before it. Nothing when the stream does not reach `atSeq` yet, or has nothing before it.
 */
export function forkPointId(items: readonly StreamItem[], atSeq: number): string | undefined {
    const exact = items.find(item => item.seq === atSeq);

    if (exact) return exact.id;

    return items.some(item => item.seq > atSeq) ? items.findLast(item => item.seq < atSeq)?.id : undefined;
}

/**
 * Splits a stream into turns, each starting at a message of the person's, and folds the work of the ones that are over.
 * `active`: the run is still going, or waiting for the person, so the latest turn stays as it is.
 */
export function foldFinishedWork(items: readonly StreamItem[], active: boolean): StreamBlock[] {
    const turns = splitTurns(items);

    return turns.flatMap((turn, index) => {
        const latest = index === turns.length - 1;

        return latest && active ? plain(turn) : foldTurn(turn, !latest);
    });
}

/** A request for permission that was answered with a yes: it is no part of the history, the call it let through says what happened. A refusal, a withdrawn or an expired request stays. */
const isAllowedApproval = (item: StreamItem) =>
    item.body.kind === 'approval' &&
    item.body.state === 'decided' &&
    (item.body.decision === 'allow_once' || item.body.decision === 'allow_always');

/** The turns of a stream, each starting at a message of the person's (the first may start earlier). A request that was allowed is left out. */
function splitTurns(items: readonly StreamItem[]): StreamItem[][] {
    const turns: StreamItem[][] = [];

    for (const item of items) {
        if (isAllowedApproval(item)) continue;

        if (item.body.kind === 'user' || turns.length === 0) turns.push([item]);
        else turns.at(-1)!.push(item);
    }

    return turns;
}

/** The blocks of each turn the person has written past, by the turn's first item, with the items they were made of. */
const finishedTurns = new WeakMap<
    StreamItem,
    { items: readonly StreamItem[]; childCalls: string[]; blocks: StreamBlock[]; locale: string }
>();

/**
 * What a stream shows: `groupToolRuns(foldFinishedWork(items, active))`, made turn by turn (a turn starts with the person's message, which neither
 * a group nor a merged thought crosses). A turn the person has written past changes only when one of its items does, so its blocks are kept and
 * the same objects come back: a streamed chunk folds the latest turn alone, and the views of the earlier turns get the props they had.
 */
export function streamBlocks(
    items: readonly StreamItem[],
    active: boolean,
    childCalls: ReadonlySet<string> = new Set()
): StreamBlock[] {
    const turns = splitTurns(items);

    return turns.flatMap((turn, index) => {
        if (index === turns.length - 1) return groupToolRuns(active ? plain(turn) : foldTurn(turn, false), childCalls);

        const kept = finishedTurns.get(turn[0]);
        const linked = turn.flatMap(item => {
            if (item.body.kind !== 'tool') return [];
            const key = `${item.runId}:${item.body.toolCallId}`;
            return childCalls.has(key) ? [key] : [];
        });

        if (
            kept?.locale === getLocale() &&
            kept.items.length === turn.length &&
            kept.items.every((item, at) => item === turn[at]) &&
            kept.childCalls.length === linked.length &&
            kept.childCalls.every((key, at) => key === linked[at])
        )
            return kept.blocks;

        const blocks = groupToolRuns(foldTurn(turn, true), childCalls);

        finishedTurns.set(turn[0], { items: turn, childCalls: linked, blocks, locale: getLocale() });

        return blocks;
    });
}

/** What a group may hold: a call that is not a sub-agent's card, a compaction or the step that makes the chat's worktree (lines of their own), and what the agent thought. */
const isRunItem = (item: StreamItem, childCalls: ReadonlySet<string>) =>
    item.body.kind === 'reasoning' ||
    (item.body.kind === 'tool' &&
        !browserNavigationUrl(item.body) &&
        !isImageGenerationTool(item.body.name) &&
        (item.body.images === undefined || isVisualAction(item.body)) &&
        (!item.body.imageError || isBrowserCall(item.body.name)) &&
        item.body.name !== COMPACT_TOOL &&
        item.body.name !== WORKSPACE_TOOL &&
        !isSubagentTool(item.body.name) &&
        !childCalls.has(`${item.runId}:${item.body.toolCallId}`));

/** A call that looks at an image: a call of the run like the others, but a run of nothing else is a phase of its own (`ViewedImages`). */
const isView = (block: StreamBlock) =>
    block.kind === 'item' && !block.answer && block.item.body.kind === 'tool' && isImageView(block.item.body);

/**
 * Puts tool calls that follow one another under one block, with the thoughts of the agent before, between and after them (thoughts that follow one another
 * are one thought first: `mergeThoughts`): a run of two or more calls, of any kind, becomes one `tools` block; a call alone stays as it is, since a line with
 * nothing more to say than the call is no gain, and so do thoughts that have fewer than two calls in their run. A look at an image is a call of the run, too;
 * looks at images and nothing else are the phase `ViewedImages` draws (one line for the looks that follow one another), in a run too short for a block or not.
 * Anything else (a message, a note, a card of a sub-agent) ends the run.
 */
export function groupToolRuns(
    blocks: readonly ItemBlock[],
    childCalls?: ReadonlySet<string>
): (ItemBlock | ToolRun | Extract<StreamBlock, { kind: 'imageViews' }>)[];
export function groupToolRuns(blocks: readonly StreamBlock[], childCalls?: ReadonlySet<string>): StreamBlock[];
export function groupToolRuns(
    blocks: readonly StreamBlock[],
    childCalls: ReadonlySet<string> = new Set()
): StreamBlock[] {
    const grouped: StreamBlock[] = [];
    let run: ItemBlock[] = [];

    const flush = () => {
        const calls = run.filter(block => block.item.body.kind === 'tool');

        if (calls.length >= 2 && calls.some(block => !isView(block)))
            grouped.push({ kind: 'tools', key: `tools-${run[0].item.id}`, items: run.map(block => block.item) });
        else {
            let views: ItemBlock[] = [];
            const flushViews = () => {
                if (views.length)
                    grouped.push({
                        kind: 'imageViews',
                        key: `images-${views[0].item.id}`,
                        items: views.map(view => view.item),
                    });
                views = [];
            };

            for (const block of run) {
                if (isView(block)) {
                    if (views.length && block.item.seq !== views[views.length - 1].item.seq + 1) flushViews();
                    views.push(block);
                    continue;
                }

                flushViews();
                grouped.push(block);
            }

            flushViews();
        }

        run = [];
    };

    for (const block of mergeThoughts(blocks)) {
        if (block.kind === 'item' && (isView(block) || (!block.answer && isRunItem(block.item, childCalls)))) {
            run.push(block);

            continue;
        }

        flush();
        grouped.push(block);
    }

    flush();

    return grouped;
}

/**
 * Thoughts that follow one another read as one thought, as Reforma's reasoning part does: the agent thinks in several short pieces (one a step, a heading
 * a piece), and a row for each would be a list of lines with a word or two in them. The words join with a blank line between, the time is the sum, and the
 * thought is still going while its last piece is. The merged item has the first one's id, which keeps its place and its state as pieces come.
 */
export function mergeThoughts(blocks: readonly StreamBlock[]): StreamBlock[] {
    const merged: StreamBlock[] = [];
    let pieces: ItemBlock[] = [];

    const flush = () => {
        if (pieces.length > 0)
            merged.push(
                pieces.length === 1
                    ? pieces[0]
                    : { kind: 'item', item: { ...pieces[0].item, body: joined(pieces.map(piece => piece.item.body)) } }
            );

        pieces = [];
    };

    for (const block of blocks) {
        if (block.kind === 'item' && !block.answer && block.item.body.kind === 'reasoning') {
            pieces.push(block);

            continue;
        }

        flush();
        merged.push(block);
    }

    flush();

    return merged;
}

type ReasoningBody = Extract<StreamItem['body'], { kind: 'reasoning' }>;

function joined(bodies: readonly StreamItem['body'][]): ReasoningBody {
    const thoughts = bodies.filter((body): body is ReasoningBody => body.kind === 'reasoning');
    const done = thoughts.every(thought => thought.done);
    const timed = thoughts.filter(thought => thought.durationMs !== undefined);

    return {
        kind: 'reasoning',
        text: thoughts
            .map(thought => thought.text.trim())
            .filter(Boolean)
            .join('\n\n'),
        done,
        ...(done &&
            timed.length > 0 && { durationMs: timed.reduce((total, thought) => total + (thought.durationMs ?? 0), 0) }),
    };
}
