import { useCallback, useLayoutEffect, useRef, useState } from 'react';

import { type DictationDelivery, type DictationOwner, type DictationResult, dictation } from './dictationStore';

/** A chat's draft, which a dictation can go on filling while the chat is not open (`DictationOwner.survives`). */
export interface DictationChatDraft {
    /** Whether the chat is still there. */
    alive: () => boolean;
    /** Whether its draft can take words now that no box shows it (it is not being sent). */
    canKeep: () => boolean;
    /** Adds the text to the end of the stored draft. */
    keep: (text: string) => void;
}

export interface DictationTargetOptions {
    /** The draft the box shows now. */
    key: string;
    /** Whether the box takes text now: it is on show, is not sending and is not locked. Read when the text arrives. */
    canInsert: () => boolean;
    /** Adds the text to the box's latest draft through its own save path, then, for `send`, sends the message as the box's Send does. */
    insert: (text: string, delivery: DictationDelivery) => void;
    /** Puts the caret back in the field. */
    focus: () => void;
    /** Set when the draft is a chat's own: a dictation started here goes on when the chat is left. Unset for a draft that lives only in this box. */
    chatDraft?: DictationChatDraft;
}

/** What the microphone and the bar of one box need: who the box is, the draft it shows, and a way to start a dictation for that draft. */
export interface DictationTarget {
    /** The box, the same object for as long as it is on the page. */
    instance: object;
    key: string;
    begin: () => void;
}

/** The boxes on the page, with what each shows now: the text of a chat's dictation goes to the one that shows its chat when it arrives. */
const boxes = new Map<object, { current: DictationTargetOptions }>();

/** The box that shows `key` now: the one that started the dictation first, any other only for a chat's draft (`anyBox`). */
function boxShowing(key: string, starter: object, anyBox: boolean): DictationTargetOptions | undefined {
    const own = boxes.get(starter)?.current;

    if (own?.key === key) return own;
    if (!anyBox) return undefined;

    for (const box of boxes.values()) if (box.current.key === key) return box.current;

    return undefined;
}

/**
 * Ties a message box to the window's dictation. A dictation belongs to the draft it started in and its text lands nowhere else. A chat's draft keeps
 * its dictation when the person opens another chat: when the text comes, it goes to the box that shows the chat if one does (and is dropped when that
 * box cannot be edited), else to the chat's stored draft. A draft that lives only in its box (a new chat, an edit) ends its dictation with the box,
 * and showing another draft in the box stops a recording (a clip already being transcribed goes on).
 */
export function useDictationTarget(options: DictationTargetOptions): DictationTarget {
    const [instance] = useState(() => ({}));
    const latest = useRef(options);

    useLayoutEffect(() => {
        latest.current = options;
    });

    useLayoutEffect(() => {
        boxes.set(instance, latest);

        return () => {
            boxes.delete(instance);
            dictation.release(instance);
        };
    }, [instance]);

    useLayoutEffect(() => {
        dictation.keyChanged(instance, options.key);
    }, [instance, options.key]);

    const begin = useCallback(() => {
        const { key, chatDraft } = latest.current;
        const owner: DictationOwner = {
            instance,
            key,
            survives: chatDraft !== undefined,
            alive: chatDraft?.alive,
            append: (text, delivery): DictationResult => {
                const box = boxShowing(key, instance, chatDraft !== undefined);

                if (box) {
                    if (!box.canInsert()) return 'discarded';

                    box.insert(text, delivery);

                    return delivery === 'send' ? 'sent' : 'inserted';
                }

                if (!chatDraft?.canKeep()) return 'discarded';

                chatDraft.keep(text);

                return 'kept';
            },
            finished: () => boxShowing(key, instance, chatDraft !== undefined)?.focus(),
        };

        void dictation.begin(owner);
    }, [instance]);

    return { instance, key: options.key, begin };
}
