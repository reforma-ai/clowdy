import { useEffect, useId } from 'react';

import type { ComposerMentionAttrs } from '@clowdy/components/RichInput';
import type { ReactNode, RefObject } from 'react';

/** Retain a reference alongside its visible label for a copy from the conversation. */
export function ClipboardChip({
    mention,
    suffix,
    children,
}: {
    mention: ComposerMentionAttrs;
    suffix?: string;
    children: ReactNode;
}) {
    const id = useId();
    return (
        <span
            data-streamdown="inline-code-chip"
            data-copy-chip-id={id}
            data-copy-mention={JSON.stringify(mention)}
            data-copy-suffix={suffix}
        >
            {children}
        </span>
    );
}

/** Copy rich text with fully selected chips represented as composer mentions. */
function copyMessageSelection(event: ClipboardEvent) {
    const document = event.currentTarget as Document;
    const selection = document.getSelection();
    if (!event.clipboardData || !selection || selection.isCollapsed || selection.rangeCount !== 1) return;
    const range = selection.getRangeAt(0);
    const chips = [...document.querySelectorAll<HTMLElement>('[data-copy-chip-id]')].filter(chip =>
        range.intersectsNode(chip)
    );
    if (!chips.length) return;

    const whole = new Set<HTMLElement>();
    for (const chip of chips) {
        const walker = document.createTreeWalker(chip, NodeFilter.SHOW_TEXT, {
            acceptNode: node =>
                node.parentElement?.closest('[aria-hidden="true"]')
                    ? NodeFilter.FILTER_REJECT
                    : NodeFilter.FILTER_ACCEPT,
        });
        const texts: Text[] = [];
        while (walker.nextNode()) texts.push(walker.currentNode as Text);
        const first = texts[0];
        const last = texts.at(-1);
        if (first && last && range.comparePoint(first, 0) === 0 && range.comparePoint(last, last.length) === 0)
            whole.add(chip);
    }

    // A selection of the label alone clones only its text. Extend just those boundaries
    // to include the chip element while keeping the original text selection for plain text.
    const richRange = range.cloneRange();
    for (const chip of whole) {
        if (chip.contains(range.startContainer)) richRange.setStartBefore(chip);
        if (chip.contains(range.endContainer)) richRange.setEndAfter(chip);
    }
    const fragment = richRange.cloneContents();
    for (const copy of fragment.querySelectorAll<HTMLElement>('[data-copy-chip-id]')) {
        const original = chips.find(chip => chip.dataset.copyChipId === copy.dataset.copyChipId);
        if (original && whole.has(original)) {
            const mention = JSON.parse(original.dataset.copyMention!) as ComposerMentionAttrs;
            if (mention.kind === 'file') mention.label = original.textContent ?? mention.label;
            const span = document.createElement('span');
            span.dataset.type = 'composerMention';
            span.dataset.id = mention.id;
            span.dataset.label = mention.label;
            span.dataset.kind = mention.kind;
            span.dataset.payload = JSON.stringify(mention.data ?? null);
            span.dataset.mentionSuggestionChar = mention.trigger;
            span.textContent = mention.label;
            const suffix = original.dataset.copySuffix;
            if (suffix) copy.replaceWith(span, document.createTextNode(suffix));
            else copy.replaceWith(span);
        } else {
            copy.removeAttribute('data-copy-chip-id');
            copy.removeAttribute('data-copy-mention');
            copy.removeAttribute('data-copy-suffix');
        }
    }
    const container = document.createElement('div');
    container.append(fragment);
    event.clipboardData.setData('text/plain', selection.toString());
    event.clipboardData.setData('text/html', container.innerHTML);
    event.preventDefault();
}

const subscribers = new Map<Document, number>();

/** Copy events target the focused element, which need not be inside the selection. */
export function useCopyMessageSelection(content: RefObject<Element | null>) {
    useEffect(() => {
        const document = content.current?.ownerDocument;
        if (!document) return;
        const count = subscribers.get(document) ?? 0;
        if (count === 0) document.addEventListener('copy', copyMessageSelection);
        subscribers.set(document, count + 1);
        return () => {
            const left = (subscribers.get(document) ?? 1) - 1;
            if (left === 0) {
                subscribers.delete(document);
                document.removeEventListener('copy', copyMessageSelection);
            } else subscribers.set(document, left);
        };
    }, [content]);
}
