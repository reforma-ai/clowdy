import { useSyncExternalStore } from 'react';

import { notifyComposerDraftChanged, registerComposerDraftBridge } from './draftSync';
import { existingChatKey, existingState, updateExisting } from './existingChatJournal';

import type { ReplyMessage } from '../../stream/MessageActions';

/**
 * The message each message box replies to: one per key (a chat's id, as the words and files of `composerDrafts` and `composerFiles`), shown as a card above
 * the field and sent as a quote in front of the words. Kept apart from the component, as they are, so going to another chat and back leaves each box's card
 * where it was. The box of an edit frame has none.
 */
const quotes = new Map<string, ReplyMessage>();
const listeners = new Set<() => void>();
let revision = 0;

const changed = () => {
    revision++;
    listeners.forEach(listener => listener());
};
export const syncReplyQuote = changed;
registerComposerDraftBridge({ syncReply: syncReplyQuote });

/** Updates the in-memory reply quote for a non-existing key (such as a new-chat draft) without triggering a local sync push. */
export function syncReplyQuoteFor(key: string, message: ReplyMessage | undefined): void {
    if (existingChatKey(key)) return;
    if (message) quotes.set(key, message);
    else quotes.delete(key);
    changed();
}

export function subscribeReplyQuotes(listener: () => void): () => void {
    listeners.add(listener);

    return () => void listeners.delete(listener);
}

export function useReplyQuotesRevision(): number {
    return useSyncExternalStore(subscribeReplyQuotes, () => revision);
}

export function replyQuoteOf(key: string): ReplyMessage | undefined {
    return existingChatKey(key) ? existingState(key).reply : quotes.get(key);
}

/** Replies to `message`: it takes the place of the one the box had, since the box quotes one message at a time. */
export function setReplyQuote(key: string, message: ReplyMessage): void {
    if (existingChatKey(key)) {
        updateExisting(key, { reply: message });
        notifyComposerDraftChanged(key, { immediate: true });
    } else quotes.set(key, message);
    changed();
}

/** Takes the quote away without sending it. */
export function dropReplyQuote(key: string): void {
    if (!replyQuoteOf(key)) return;
    if (existingChatKey(key)) {
        updateExisting(key, { reply: undefined });
        notifyComposerDraftChanged(key, { immediate: true });
    } else quotes.delete(key);
    changed();
}

/** Hands the quote over for sending, and leaves the box without it. */
export function takeReplyQuote(key: string): ReplyMessage | undefined {
    const message = replyQuoteOf(key);

    dropReplyQuote(key);

    return message;
}

/** Puts the quote back when its message did not go, unless the person has picked another message to reply to meanwhile. */
export function restoreReplyQuote(key: string, message: ReplyMessage): void {
    if (!replyQuoteOf(key)) setReplyQuote(key, message);
}

export function useReplyQuote(key: string): ReplyMessage | undefined {
    return useSyncExternalStore(subscribeReplyQuotes, () => replyQuoteOf(key));
}
