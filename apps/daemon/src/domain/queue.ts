import type { Chat, QueuedMessage, QueuePause, StreamItemBody } from '@clowdy/protocol';

/** The messages waiting for the chat's orchestrator; none when the chat has no queue. */
export const queueOf = (chat: Chat): QueuedMessage[] => chat.queue ?? [];

/** The chat with this queue and pause (`undefined` lets the queue flow). An empty queue is no queue, and has nothing to hold: its pause goes with it. */
export function withQueue(chat: Chat, queue: QueuedMessage[], paused: QueuePause | undefined): Chat {
    const { queue: _queue, queuePaused: _paused, ...rest } = chat;

    return queue.length === 0 ? rest : { ...rest, queue, ...(paused && { queuePaused: paused }) };
}

/**
 * Puts `item` among the messages of its own kind: the steers come before the next turns. `index` is its place in that part, the end when it is left out
 * or beyond it. An item that is in the queue already moves.
 */
export function placeQueued(queue: readonly QueuedMessage[], item: QueuedMessage, index?: number): QueuedMessage[] {
    const others = queue.filter(entry => entry.id !== item.id);
    const steers = others.filter(entry => entry.mode === 'steer');
    const turns = others.filter(entry => entry.mode !== 'steer');
    const part = item.mode === 'steer' ? steers : turns;

    part.splice(Math.min(index ?? part.length, part.length), 0, item);

    return [...steers, ...turns];
}

/**
 * The place, among the messages of its own kind, of a message that stood after the messages `after` until the person took it out to edit it: right after
 * the last of them that waits there, or first when none does, since what is left came later.
 */
export function indexAfter(
    queue: readonly QueuedMessage[],
    mode: QueuedMessage['mode'],
    after: readonly string[]
): number {
    return queue.filter(entry => entry.mode === mode).findLastIndex(entry => after.includes(entry.id)) + 1;
}

/**
 * The queue of an orchestrator that came to rest: the steers its turn did not take become the next turns, ahead of the others and in their own order,
 * so the next turn starts with them and the row offers Send now again.
 */
export function settleSteers(queue: readonly QueuedMessage[]): QueuedMessage[] {
    return queue.map(item => (item.mode === 'steer' ? { ...item, mode: 'queue' } : item));
}

/**
 * The stream's `user` item of a queued message, written when the agent gets it; it says who wrote the message when the person did not. A notice of
 * threads that stopped has no words of its own (its `text` is the queue's one line): the stream draws it from `from`, as when it went out at once.
 */
export function userItemOf(item: QueuedMessage): StreamItemBody {
    const text = item.from?.kind === 'threadNotice' ? '' : item.text;

    return {
        kind: 'user',
        text,
        ...(item.reply && { reply: item.reply }),
        ...(item.attachments?.length && { attachments: item.attachments }),
        ...(item.annotations?.length && { annotations: item.annotations }),
        ...(item.quotes?.length && { quotes: item.quotes }),
        ...(item.from && { from: item.from }),
        ...(item.author && { author: item.author }),
        ...(item.handoffs?.length && { handoffs: item.handoffs }),
        ...(item.handoffs?.length && item.handoffDoc ? { handoffDoc: item.handoffDoc } : {}),
    };
}
