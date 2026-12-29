import {
    type ComposerDoc,
    codeBlockFromText,
    docMentions,
    docToPlainText,
    emptyComposerDoc,
    plainTextToDoc,
} from '@clowdy/components/RichInput';
import { startTransition, useEffect, useState, useSyncExternalStore } from 'react';

import { filesOf, syncFiles } from './composerFiles';
import { serializeMention } from './composerMentions';
import { notifyComposerDraftChanged, registerComposerDraftBridge } from './draftSync';
import { existingState, transitionExisting, updateExisting } from './existingChatJournal';

import type { ChatId, ProjectId } from '@clowdy/protocol';

/** What the new-chat page's draft keys start with: there is no chat id to keep its words under yet. */
export const NEW_CHAT_DRAFT = '@new-chat';

/**
 * The key of the new-chat page of one project, for its words (`draftOf`) and its files (`composerFiles`) alike: a file belongs to the
 * project it was uploaded to, so the words that mention it stay with that project too. A started chat is keyed by its own id, which
 * is unique already.
 */
export function newChatDraftKey(projectId: ProjectId | undefined): string {
    return `${NEW_CHAT_DRAFT}:${projectId ?? ''}`;
}

/**
 * The key of the edit session of one message, for its words (`draftOf`) and its files (`composerFiles`) alike: the box in the edit frame is a composer of its own,
 * and under the chat's own key it would share the chat's draft and files with the box at the bottom. The session ends with its key, so it never reaches
 * the chat's draft.
 */
export function editDraftKey(chatId: ChatId, itemId: string): string {
    return `edit:${chatId}:${itemId}`;
}

/** What was typed and not sent, so that moving to another chat and back does not lose it. Keyed by a chat's id, `newChatDraftKey` or `editDraftKey`. */
const drafts = new Map<string, ComposerDoc>();
// New chats have their own persistent journal; edit sessions are temporary.
const persistent = (key: string) => key.startsWith('question:') || (!key.startsWith('@') && !key.includes(':'));

export function isDoc(value: unknown): value is ComposerDoc {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const root = value as Record<string, unknown>;
    if (root.type !== 'doc') return false;
    const nodes: unknown[] = [value];
    while (nodes.length) {
        const node = nodes.pop();
        if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
        const item = node as Record<string, unknown>;
        if (typeof item.type !== 'string' || (item.text !== undefined && typeof item.text !== 'string')) return false;
        if (item.attrs !== undefined && (!item.attrs || typeof item.attrs !== 'object' || Array.isArray(item.attrs)))
            return false;
        if (
            item.marks !== undefined &&
            (!Array.isArray(item.marks) ||
                !item.marks.every(
                    mark =>
                        mark &&
                        typeof mark === 'object' &&
                        typeof mark.type === 'string' &&
                        (mark.attrs === undefined ||
                            (mark.attrs && typeof mark.attrs === 'object' && !Array.isArray(mark.attrs)))
                ))
        )
            return false;
        if (item.content !== undefined) {
            if (!Array.isArray(item.content)) return false;
            nodes.push(...item.content);
        }
    }
    return true;
}
const listeners = new Set<() => void>();
const docListeners = new Map<string, Set<() => void>>();
const externalDocListeners = new Map<string, Set<(doc: ComposerDoc) => void>>();
const emptyDraft = emptyComposerDoc();
let revision = 0;

function changed() {
    revision++;
    listeners.forEach(listener => listener());
}

export function subscribeDrafts(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
}

/** Notifies mounted composers when an external/remote update replaces the document for `key`. */
export function subscribeExternalDraft(key: string, listener: (doc: ComposerDoc) => void): () => void {
    const subscribers = externalDocListeners.get(key) ?? new Set();
    externalDocListeners.set(key, subscribers);
    subscribers.add(listener);
    return () => {
        subscribers.delete(listener);
        if (subscribers.size === 0) externalDocListeners.delete(key);
    };
}

/** Rich fields also pick up a document moved into their draft after they mounted. */
export function useDraftDoc(key: string): ComposerDoc {
    return useSyncExternalStore(
        listener => {
            const subscribers = docListeners.get(key) ?? new Set();
            docListeners.set(key, subscribers);
            subscribers.add(listener);
            return () => {
                subscribers.delete(listener);
                if (subscribers.size === 0) docListeners.delete(key);
            };
        },
        () => draftOf(key)
    );
}

/**
 * Draws the component again when any draft gains its first words or loses its last, as a transition: what lists drafts (the Agents list) is a long page,
 * and drawing it inside the key that made the first word would hold that key back by the whole list. The key is drawn first, the list follows in slices
 * that a next key interrupts.
 */
export function useDraftRevision() {
    const [seen, setSeen] = useState(revision);

    useEffect(() => {
        const update = () => startTransition(() => setSeen(revision));

        // A change between the first draw and this subscription.
        update();

        return subscribeDrafts(update);
    }, []);

    return seen;
}

/**
 * Whether the draft under `key` has words, for what shows only that: it draws itself again when this draft gains its first words or loses its last, and not
 * for the transitions of other drafts (`useDraftRevision` is every draft's), which a page of chat messages has no use for.
 */
export function useDraftHasWords(key: string): boolean {
    return useSyncExternalStore(subscribeDrafts, () => hasDraftWords(draftOf(key)));
}

export function draftOf(key: string): ComposerDoc {
    const cached = drafts.get(key);
    if (cached) return cached;
    const stored = persistent(key) ? existingState(key).doc : undefined;
    if (isDoc(stored)) {
        drafts.set(key, stored);
        return stored;
    }
    return emptyDraft;
}

export function saveDraft(key: string, doc: ComposerDoc): void {
    const wasDirty = hasDraftWords(draftOf(key));
    drafts.set(key, doc);
    if (persistent(key)) {
        updateExisting(key, { doc });
        notifyComposerDraftChanged(key, { immediate: false });
    }
    docListeners.get(key)?.forEach(listener => listener());
    // The rest of the window draws only when a draft gains its first words or loses its last.
    if (wasDirty !== hasDraftWords(doc)) changed();
}

export function syncDraft(key: string, doc: ComposerDoc): void {
    drafts.set(key, doc);
    docListeners.get(key)?.forEach(listener => listener());
    externalDocListeners.get(key)?.forEach(listener => listener(doc));
    changed();
}

registerComposerDraftBridge({ syncDoc: syncDraft });

/** Moves the typed document into a question note, preserving any text already in the note. */
export function moveDraftToNote(from: string, to: string): boolean {
    const source = draftOf(from);
    if (!hasDraftWords(source) || docMentions(source).some(mention => mention.kind === 'attachment')) return false;

    const destination = draftOf(to);
    const note = hasDraftWords(destination)
        ? { ...source, content: [...(source.content ?? []), ...(destination.content ?? [])] }
        : source;
    return transferDraft(from, to, note, false);
}

/** Returns unsent question content to an available message box. A text-only note can rejoin files kept there. */
export function restoreQuestionDraft(from: string, to: string): boolean {
    const doc = draftOf(from);
    const files = filesOf(from);
    if (hasDraftWords(draftOf(to)) || (files.length && filesOf(to).length)) return false;
    if (files.some(file => file.status === 'uploading')) return false;
    if (!hasDraftWords(doc) && files.length === 0) return false;
    return transferDraft(from, to, doc, files.length > 0);
}

function transferDraft(from: string, to: string, doc: ComposerDoc, withFiles: boolean): boolean {
    const destination = existingState(to);
    const source = existingState(from);
    const files = withFiles ? filesOf(from) : destination.files;
    // The place in the queue belongs to the words, so it goes where they go.
    const queuePlace = source.queuePlace ?? destination.queuePlace;
    if (!transitionExisting(to, { ...destination, doc, files, queuePlace })) return false;
    if (
        !transitionExisting(from, {
            ...source,
            doc: emptyDraft,
            files: withFiles ? [] : source.files,
            queuePlace: undefined,
        })
    ) {
        updateExisting(to, destination);
        return false;
    }

    drafts.set(from, emptyDraft);
    drafts.set(to, doc);
    if (withFiles) {
        syncFiles(to, files);
        syncFiles(from, []);
    }
    docListeners.get(from)?.forEach(listener => listener());
    docListeners.get(to)?.forEach(listener => listener());
    changed();
    if (persistent(from)) notifyComposerDraftChanged(from, { immediate: true });
    if (persistent(to)) notifyComposerDraftChanged(to, { immediate: true });
    return true;
}

/** Forgets a draft: an edit session that has ended leaves nothing behind. */
export function dropDraft(key: string): void {
    const wasDirty = hasDraftWords(draftOf(key));
    drafts.set(key, emptyDraft);
    if (persistent(key)) {
        updateExisting(key, { doc: emptyDraft, queuePlace: undefined });
        notifyComposerDraftChanged(key, { immediate: true });
    }
    docListeners.get(key)?.forEach(listener => listener());
    if (wasDirty) changed();
}

/** The words a draft sends: the document as markdown with its mentions written out, as the `engine` that will read them takes them, trimmed. Empty when there is nothing to send. */
export function messageOf(doc: ComposerDoc, engine?: string): string {
    return docToPlainText(doc, mention => serializeMention(mention, engine)).trim();
}

const withWords = new WeakMap<ComposerDoc, boolean>();

/**
 * Whether a draft has words to send (`messageOf(doc) !== ''`). A document is never changed once it is made (an edit makes another), so the answer is
 * kept with it: the send button, the draft's own save and the chat list each ask it for every letter, and it is worked out once.
 */
export function hasDraftWords(doc: ComposerDoc): boolean {
    let known = withWords.get(doc);

    if (known === undefined) {
        known = messageOf(doc) !== '';
        withWords.set(doc, known);
    }

    return known;
}

/**
 * Recover editable code blocks and split prose into paragraphs at blank lines. The serializer restores
 * the Markdown line break for each single newline in prose.
 */
export function docOfMessage(text: string): ComposerDoc {
    const lines = text.replaceAll(/\r\n?/g, '\n').trim().split('\n');
    const content: ComposerDoc[] = [];
    const appendProse = (start: number, end: number) => {
        const prose = lines
            .slice(start, end)
            .join('\n')
            .replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, '');
        for (const paragraph of prose.split(/\n(?:[ \t]*\n)+/)) {
            if (paragraph) content.push(...(plainTextToDoc(paragraph.replaceAll(/[ \t]+\n/g, '\n')).content ?? []));
        }
    };

    let proseStart = 0;
    for (const { start, end } of codeFenceRanges(lines)) {
        const block = codeBlockFromText(lines.slice(start, end).join('\n'));
        if (!block) continue;
        appendProse(proseStart, start);
        content.push(block);
        proseStart = end;
    }
    appendProse(proseStart, lines.length);

    return content.length ? { type: 'doc', content } : emptyComposerDoc();
}

/**
 * The draft with `text` in front: alone in an empty draft, and as a paragraph of its own before the words of one that has them, since it was written
 * first (a queued message the person takes back to edit).
 */
export function withTextFirst(draft: ComposerDoc, text: string): ComposerDoc {
    if (!text) return draft;

    if (messageOf(draft) === '') return plainTextToDoc(text);

    return { ...draft, content: [...(plainTextToDoc(text).content ?? []), ...(draft.content ?? [])] };
}

/** Line ranges of Markdown code fences, including their delimiters. */
function* codeFenceRanges(lines: readonly string[]): Generator<{ start: number; end: number }> {
    let open = '';
    let start = 0;

    for (const [index, line] of lines.entries()) {
        const [, fence = '', rest = ''] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) ?? [];

        if (!open) {
            if (!fence) continue;
            if (fence.startsWith('`') && rest.includes('`')) {
                if (fence === '```' && rest.endsWith('```')) yield { start: index, end: index + 1 };
                continue;
            }

            open = fence;
            start = index;
        } else if (fence.startsWith(open[0]!) && fence.length >= open.length && rest.trim() === '') {
            yield { start, end: index + 1 };
            open = '';
        }
    }

    if (open) yield { start, end: lines.length };
}

/**
 * The text inside an editable quote. Keep blank lines inside fenced code, and omit the empty lines separating consecutive Markdown quotes.
 */
function quoteOf(text: string): string {
    const lines = text.replaceAll(/\r\n?/g, '\n').split('\n');
    const fenced = lines.map(() => false);
    for (const { start, end } of codeFenceRanges(lines)) fenced.fill(true, start, end);
    const kept = lines.filter(
        (line, index) =>
            fenced[index] ||
            !(line.trim() === '' && lines[index - 1]?.startsWith('>') && lines[index + 1]?.startsWith('>'))
    );
    return kept.join('\n').trim();
}

/**
 * Append a quote block and a separate paragraph for the reply. Hard breaks keep the quoted lines together when serialized to Markdown.
 */
export function withQuoteLast(draft: ComposerDoc, text: string): ComposerDoc {
    const quote = quoteOf(text);

    if (!quote) return draft;

    const blocks = messageOf(draft) === '' ? [] : (draft.content ?? []);
    const kept = blocks.slice(
        0,
        blocks.findLastIndex(block => block.type !== 'paragraph' || block.content?.length) + 1
    );

    return {
        ...draft,
        content: [...kept, { ...plainTextToDoc(quote).content?.[0], type: 'composerQuote' }, { type: 'paragraph' }],
    };
}

/**
 * The message a box sends when it replies to another: the quote of `quoted`, written as `withQuoteLast` writes it in a draft (so a quote that was added with a
 * selection and one that is a card read alike), a blank line, then `message`, which is what is typed. The blank line keeps the words out of the quote (text
 * right under it would be a lazy continuation, one blockquote). Without words it is the quote alone; a quote of nothing leaves the words as they are.
 */
export function quotedMessage(quoted: string, message: string): string {
    const quote = messageOf(withQuoteLast(emptyComposerDoc(), quoted));

    if (!quote) return message;

    return message ? `${quote}\n\n${message}` : quote;
}

/** The serialized card prefix, if this message still begins with that card's quote. */
export function replyPrefix(message: string, quoted: string): string | undefined {
    const prefix = quotedMessage(quoted, '');
    return prefix && (message === prefix || message.startsWith(`${prefix}\n\n`)) ? prefix : undefined;
}
