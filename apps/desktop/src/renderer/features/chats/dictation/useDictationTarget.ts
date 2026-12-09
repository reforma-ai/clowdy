import { useCallback, useLayoutEffect, useRef, useState } from 'react';

import { type DictationOwner, dictation } from './dictationStore';

export interface DictationTargetOptions {
    /** The draft the box shows now. */
    key: string;
    /** Whether the box takes text now: it is on show, is not sending and is not locked. Read when the text arrives. */
    canInsert: () => boolean;
    /** Adds the text to the box's latest draft through its own save path. */
    insert: (text: string) => void;
    /** Puts the caret back in the field. */
    focus: () => void;
}

/** What the microphone and the strip of one box need: who the box is, the draft it shows, and a way to start a dictation for that draft. */
export interface DictationTarget {
    /** The box, the same object for as long as it is on the page. */
    instance: object;
    key: string;
    begin: () => void;
}

/**
 * Ties a message box to the window's dictation. A dictation belongs to the box and the draft it started in: the text lands only if, when it arrives,
 * the box is still on the page, shows that same draft and can be edited. Leaving the page ends the dictation; showing another draft stops a
 * recording (a clip already being transcribed goes on).
 */
export function useDictationTarget(options: DictationTargetOptions): DictationTarget {
    const [instance] = useState(() => ({}));
    const latest = useRef(options);
    const mounted = useRef(false);

    useLayoutEffect(() => {
        latest.current = options;
    });

    useLayoutEffect(() => {
        mounted.current = true;

        return () => {
            mounted.current = false;
            dictation.release(instance);
        };
    }, [instance]);

    useLayoutEffect(() => {
        dictation.keyChanged(instance, options.key);
    }, [instance, options.key]);

    const begin = useCallback(() => {
        const { key } = latest.current;
        const current = () => mounted.current && latest.current.key === key;
        const owner: DictationOwner = {
            instance,
            key,
            append: text => {
                if (!current() || !latest.current.canInsert()) return 'discarded';

                latest.current.insert(text);

                return 'inserted';
            },
            finished: () => {
                if (current()) latest.current.focus();
            },
        };

        void dictation.begin(owner);
    }, [instance]);

    return { instance, key: options.key, begin };
}
