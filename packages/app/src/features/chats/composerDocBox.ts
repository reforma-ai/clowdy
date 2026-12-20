import { useSyncExternalStore } from 'react';

import { draftOf, hasDraftWords } from './composerDrafts';

import type { ComposerDoc } from '@clowdy/components/RichInput';

/** The draft last edited in a message box, with the key it belongs to. */
export interface Shown {
    key: string;
    doc: ComposerDoc;
}

/**
 * Where the words of one message box are held while it is on the page. They are not component state: a key changes them, and a box whose state
 * they were drew itself again, with everything in it (the model, the line under the box, the queue), for each letter. The field reads them
 * (`useShownDoc`), the send button reads whether there are any (`useHasWords`), and the rest of the box reads them only when it acts (`get`).
 */
export interface DocBox {
    get: () => Shown;
    set: (next: Shown | ((previous: Shown) => Shown)) => void;
    subscribe: (listener: () => void) => () => void;
}

export function createDocBox(initial: Shown): DocBox {
    let shown = initial;
    const listeners = new Set<() => void>();

    return {
        get: () => shown,
        set: next => {
            const value = typeof next === 'function' ? next(shown) : next;

            if (value === shown) return;

            shown = value;
            listeners.forEach(listener => listener());
        },
        subscribe: listener => {
            listeners.add(listener);

            return () => void listeners.delete(listener);
        },
    };
}

/**
 * The words the box shows under `key`: the ones last edited when they are of that key, else the page's own (`pageDoc`, the new-chat page's saved draft) or the
 * stored draft, which every edit writes first. The new-chat page of another project is this same box drawn again, with words of its own.
 */
export function shownDoc(shown: Shown, key: string, pageDoc: ComposerDoc | undefined): ComposerDoc {
    return shown.key === key ? shown.doc : (pageDoc ?? draftOf(key));
}

/** The words of the field: it draws itself again for each change, and only it. */
export function useShownDoc(box: DocBox, key: string, pageDoc: ComposerDoc | undefined): ComposerDoc {
    return shownDoc(useSyncExternalStore(box.subscribe, box.get), key, pageDoc);
}

/** Whether the box holds any words to send: a boolean, so what reads it draws itself again when words appear or go, not for each letter. */
export function useHasWords(box: DocBox, key: string, pageDoc: ComposerDoc | undefined): boolean {
    return useSyncExternalStore(box.subscribe, () => hasDraftWords(shownDoc(box.get(), key, pageDoc)));
}
