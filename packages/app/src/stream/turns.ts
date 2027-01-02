import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { SHARE_IMAGE_TOOL } from '@clowdy/protocol';

import { lastAutomationSaves } from './automationSaves';
import { browserNavigationUrl, isVisualAction } from './browserTool';
import { isImageGenerateCommand, isShareImageCommand } from './clowdyActivity';
import { COMPACT_TOOL } from './compaction';
import { isImageView } from './imageViews';
import { isBrowserCall, isImageGenerationTool, WORKSPACE_TOOL } from './toolView';
import { dropSetupErrors, isFailedSetup } from './workspaceSetup';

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
    | { kind: 'item'; item: StreamItem; answer?: true }
    | { kind: 'worked'; key: string; label: string; items: StreamItem[] }
    | ToolRun
    | { kind: 'imageViews'; key: string; items: StreamItem[] }
    | { kind: 'sharedImages'; key: string; items: StreamItem[] }
    /** The card of an automation the turn saved, under everything else of the turn. */
    | { kind: 'automation'; key: string; id: string; name: string; items: StreamItem[] };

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

const isCompletedMessage = ({ body }: StreamItem) => body.kind === 'assistant' && body.done && body.text.trim() !== '';
const isProgress = ({ body }: StreamItem) => body.kind === 'assistant' && body.presentation === 'progress';
const isReply = ({ body }: StreamItem) => body.kind === 'assistant' && body.presentation === 'reply';

// Use the same cutoff on every screen so a reply stays visible when reopening the chat on another device.
const MIN_SUBSTANTIAL_REPLY_LENGTH = 320;
const isSubstantialReply = ({ body }: StreamItem) =>
    body.kind === 'assistant' &&
    body.done &&
    body.presentation !== 'progress' &&
    body.text.trim().length >= MIN_SUBSTANTIAL_REPLY_LENGTH;

/** The answer of a turn: its last completed message that can be an answer. */
const isAnswer = (item: StreamItem) => isCompletedMessage(item) && !isProgress(item);

const isThought = (item: StreamItem) => item.body.kind === 'reasoning';

/** A notice the daemon wrote when threads below this chat stopped. */
export const isThreadNotice = (item: StreamItem): boolean =>
    item.body.kind === 'user' && item.body.from?.kind === 'threadNotice';

/** What the person must see even in a turn that is over: a failure, a question put to them, and a request for permission that still waits (a refused one is work like any call, an allowed one is not drawn). */
const needsAttention = (item: StreamItem) =>
    item.body.kind === 'error' ||
    item.body.kind === 'session-handoff' ||
    item.body.kind === 'question' ||
    item.body.kind === 'mcp_auth' ||
    isFailedSetup(item) ||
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

/** Fold one stretch of work between visible replies, keeping its cards available in the transcript. */
function foldWork(
    items: StreamItem[],
    startedAt: number,
    finishedAt: number,
    kept: (item: StreamItem) => boolean
): StreamBlock[] {
    const work = items.filter(item => !kept(item));
    if (work.length === 0) return plain(items);

    return [
        { kind: 'worked', key: `worked-${work[0].id}`, label: workedForLabel(startedAt, finishedAt), items: work },
        ...plain(items.filter(kept)),
    ];
}

/**
 * Once a turn is over, short updates, tool calls and thoughts fold between visible replies.
 * The person's message, substantial replies, the final answer and items that need attention stay visible.
 * Trailing thoughts and explicitly marked progress join the fold.
 */
function foldTurn(turn: StreamItem[], answered: boolean): StreamBlock[] {
    const head = turn[0].body.kind === 'user' && !isThreadNotice(turn[0]) ? 1 : 0;
    const answerAt = turn.findLastIndex(isAnswer);
    const answer = turn[answerAt];

    // The latest turn without an answer (stopped, failed) stays open; a turn the person has since written past folds all.
    if (answerAt < 0 && !answered && !turn.some(isProgress)) return plain(turn);

    const end = answerAt < 0 ? turn.length : answerAt;
    const between = turn.slice(head, end);
    const after = turn.slice(end);
    const explicitAnswer = answer !== undefined && isReply(answer);
    // The last site the agent opened stays out of the fold with its card: it is the page the person may want to open.
    const lastSite = (explicitAnswer ? turn : between).findLast(
        item => item.body.kind === 'tool' && isBrowserCall(item.body.name) && Boolean(browserNavigationUrl(item.body))
    );
    const kept = (item: StreamItem) => needsAttention(item) || item === lastSite;
    const trailingWork = (item: StreamItem) =>
        isThought(item) || isProgress(item) || (explicitAnswer && item.body.kind === 'tool' && !kept(item));
    const trailing = after.filter(trailingWork);
    const blocks = plain(turn.slice(0, head));
    let start = 0;
    let startedAt = turn[0].at;

    for (const [index, item] of between.entries()) {
        if (!isSubstantialReply(item)) continue;
        blocks.push(...foldWork(between.slice(start, index), startedAt, item.at, kept), { kind: 'item', item });
        start = index + 1;
        startedAt = item.at;
    }

    const finishedAt = (answer ?? turn.at(-1)!).at;
    const workEndedAt = explicitAnswer ? Math.max(finishedAt, trailing.at(-1)?.at ?? finishedAt) : finishedAt;

    return [
        ...blocks,
        ...foldWork([...between.slice(start), ...trailing], startedAt, workEndedAt, kept),
        ...plain(
            after.filter(item => !trailingWork(item)),
            answer
        ),
    ];
}

/** A row of message actions belongs to the person's own message or the final answer of a finished turn. */
export function hasMessageActions(block: StreamBlock): block is Extract<StreamBlock, { kind: 'item' }> {
    if (block.kind !== 'item') return false;

    const { body } = block.item;

    return block.answer === true || (body.kind === 'user' && !body.from);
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

/**
 * Drops `clowdy image generate` and `clowdy chat share-image` shell rows that are already represented by a card or shared preview in the same turn.
 * The daemon writes the card while the command runs, so a command's card comes after it, and the later commands are matched first. A card of an agent's own image tool (no `count`) is no
 * command's. A failed shell command stays visible when no failed card shows the failure.
 */
function dropPairedImageCommands(turn: StreamItem[]): StreamItem[] {
    const cards = turn.flatMap(({ body }, index) =>
        body.kind === 'tool' &&
        isImageGenerationTool(body.name) &&
        typeof (body.input as { count?: unknown } | null)?.count === 'number'
            ? [{ index, failed: body.state === 'error' || Boolean(body.imageError) }]
            : []
    );
    const shared = turn.flatMap(({ body }, index) =>
        body.kind === 'tool' && body.name === SHARE_IMAGE_TOOL && Boolean(body.images?.[0]) ? [index] : []
    );
    if (cards.length === 0 && shared.length === 0) return turn;

    const paired = new Set<StreamItem>();

    for (const [index, item] of [...turn.entries()].reverse()) {
        if (item.body.kind !== 'tool') continue;

        if (cards.length > 0 && isImageGenerateCommand(item.body.name, item.body.input)) {
            const failed = item.body.state === 'error';
            const after = cards.filter(card => card.index > index);
            const card = after.find(each => each.failed === failed) ?? (failed ? undefined : after[0]);

            if (card) {
                cards.splice(cards.indexOf(card), 1);
                paired.add(item);
            }
            continue;
        }

        if (shared.length > 0 && item.body.state !== 'error' && isShareImageCommand(item.body.name, item.body.input)) {
            const match = shared.find(cardIndex => cardIndex > index);
            if (match !== undefined) {
                shared.splice(shared.indexOf(match), 1);
                paired.add(item);
            }
        }
    }

    return paired.size === 0 ? turn : turn.filter(item => !paired.has(item));
}

/** The turns of a stream, each starting at a message of the person's (the first may start earlier). Allowed approvals and authorized MCP auth cards superseded by a continuation line are left out. */
function splitTurns(items: readonly StreamItem[]): StreamItem[][] {
    const turns: StreamItem[][] = [];

    for (let index = 0; index < items.length; index++) {
        const item = items[index]!;
        if (isAllowedApproval(item)) continue;
        if (item.body.kind === 'mcp_auth' && item.body.state === 'authorized') {
            const { serverName } = item.body;
            if (
                items.some(
                    (later, laterIndex) =>
                        laterIndex > index &&
                        later.body.kind === 'user' &&
                        later.body.from?.kind === 'mcpAuth' &&
                        later.body.from.serverName === serverName
                )
            ) {
                continue;
            }
        }

        if (turns.length === 0 || item.body.kind === 'session-handoff') turns.push([item]);
        else if (isThreadNotice(item)) {
            const current = turns.at(-1)!;
            const last = current.findLast(entry => entry.body.kind === 'tool' || isAnswer(entry));
            // A tool after a message can mean the agent was still working when the notice arrived.
            if ((last && isAnswer(last)) || current.some(entry => entry.canFork && isAnswer(entry))) turns.push([item]);
            else current.push(item);
        } else if (item.body.kind === 'user') turns.push([item]);
        else turns.at(-1)!.push(item);
    }

    return turns.map(turn => dropSetupErrors(dropPairedImageCommands(turn)));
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
    const saves = lastAutomationSaves(items);
    const withCards = (turn: StreamItem[], blocks: StreamBlock[]): StreamBlock[] => {
        const cards = turn.flatMap((item): StreamBlock[] => {
            const saved = saves.get(item);
            return saved ? [{ kind: 'automation', key: `automation-${saved.id}`, ...saved, items: [item] }] : [];
        });
        return cards.length > 0 ? [...blocks, ...cards] : blocks;
    };

    return turns.flatMap((turn, index) => {
        if (index === turns.length - 1)
            return withCards(turn, groupToolRuns(active ? plain(turn) : foldTurn(turn, false), childCalls));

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
            return withCards(turn, kept.blocks);

        const blocks = groupToolRuns(foldTurn(turn, true), childCalls);

        finishedTurns.set(turn[0], { items: turn, childCalls: linked, blocks, locale: getLocale() });

        return withCards(turn, blocks);
    });
}

/** What a group may hold: tool calls (including native sub-agents), stopped thread notices, and what the agent thought; compactions, workspace setup, browser sites and image cards stay lines of their own. */
const isRunItem = (item: StreamItem) =>
    item.body.kind === 'reasoning' ||
    isThreadNotice(item) ||
    (item.body.kind === 'tool' &&
        !browserNavigationUrl(item.body) &&
        !isImageGenerationTool(item.body.name) &&
        (item.body.images === undefined || isVisualAction(item.body)) &&
        (!item.body.imageError || isBrowserCall(item.body.name)) &&
        item.body.name !== COMPACT_TOOL &&
        item.body.name !== WORKSPACE_TOOL);

/** How many discrete actions a run item represents: one per tool call, and one per thread in a stopped-thread notice. */
const runActionCount = (item: StreamItem): number => {
    if (item.body.kind === 'tool') return 1;
    if (item.body.kind === 'user' && item.body.from?.kind === 'threadNotice')
        return Math.max(1, item.body.from.threads.length);
    return 0;
};

/** A call that looks at an image: a call of the run like the others, but a run of nothing else is a phase of its own (`ViewedImages`). */
const isView = (block: StreamBlock) =>
    block.kind === 'item' && !block.answer && block.item.body.kind === 'tool' && isImageView(block.item.body);

/** An image explicitly shared in the chat: consecutive ones sit side by side in one gallery (`SharedImages`). */
const isSharedImage = (block: StreamBlock) =>
    block.kind === 'item' &&
    !block.answer &&
    block.item.body.kind === 'tool' &&
    block.item.body.name === SHARE_IMAGE_TOOL &&
    Boolean(block.item.body.images?.[0]);

/**
 * Puts tool calls that follow one another under one block, with the thoughts of the agent before, between and after them (thoughts that follow one another
 * are one thought first: `mergeThoughts`): a run of two or more calls, of any kind, becomes one `tools` block; a call alone stays as it is, since a line with
 * nothing more to say than the call is no gain, and so do thoughts that have fewer than two calls in their run. A look at an image is a call of the run, too;
 * looks at images and nothing else are the phase `ViewedImages` draws (one line for the looks that follow one another), in a run too short for a block or not.
 * Consecutive shared images join one `sharedImages` gallery block.
 * Anything else (a message, a note, a card of a sub-agent) ends the run.
 */
export function groupToolRuns(
    blocks: readonly ItemBlock[],
    childCalls?: ReadonlySet<string>
): (ItemBlock | ToolRun | Extract<StreamBlock, { kind: 'imageViews' | 'sharedImages' }>)[];
export function groupToolRuns(blocks: readonly StreamBlock[], childCalls?: ReadonlySet<string>): StreamBlock[];
export function groupToolRuns(
    blocks: readonly StreamBlock[],
    _childCalls: ReadonlySet<string> = new Set()
): StreamBlock[] {
    const grouped: StreamBlock[] = [];
    let run: ItemBlock[] = [];
    let shared: ItemBlock[] = [];

    const flushShared = () => {
        if (shared.length > 0)
            grouped.push({
                kind: 'sharedImages',
                key: `shared-${shared[0].item.id}`,
                items: shared.map(block => block.item),
            });
        shared = [];
    };

    const flush = () => {
        const calls = run.filter(block => block.item.body.kind === 'tool');
        const actions = run.reduce((total, block) => total + runActionCount(block.item), 0);

        if (actions >= 2 && (actions > calls.length || calls.some(block => !isView(block))))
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
        if (block.kind === 'item' && isSharedImage(block)) {
            flush();
            shared.push(block);
            continue;
        }

        flushShared();

        if (block.kind === 'item' && (isView(block) || (!block.answer && isRunItem(block.item)))) {
            run.push(block);

            continue;
        }

        flush();
        grouped.push(block);
    }

    flushShared();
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
