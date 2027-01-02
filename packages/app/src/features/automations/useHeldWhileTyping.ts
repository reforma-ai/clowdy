import { useEffect, useRef, useState } from 'react';

/** A text field of the document, not the search of a list that is open over it. */
const isTyping = (): boolean =>
    document.activeElement?.matches('[id^="automation-field:"] :is(input, textarea)') ?? false;

/**
 * The value as it was when the person went into a text field, until they leave it, so nothing moves under their hands.
 * A press that leaves the field ends first, or what it was aimed at would move away from under it.
 */
export function useHeldWhileTyping<T>(value: T): T {
    const [held, setHeld] = useState<{ value: T }>();
    const latest = useRef(value);
    useEffect(() => {
        latest.current = value;
    });
    useEffect(() => {
        let isPressed = false;
        const update = () => {
            if (!isPressed) setHeld(isTyping() ? { value: latest.current } : undefined);
        };
        const press = () => {
            isPressed = true;
        };
        const release = () => {
            isPressed = false;
            // The click comes after the pointer is up.
            setTimeout(update);
        };
        const controller = new AbortController();
        const options = { capture: true, signal: controller.signal };
        document.addEventListener('focusin', update, options);
        // While the focus is on its way nothing has it.
        document.addEventListener('focusout', () => setTimeout(update), options);
        document.addEventListener('pointerdown', press, options);
        document.addEventListener('pointerup', release, options);
        document.addEventListener('pointercancel', release, options);
        return () => controller.abort();
    }, []);
    return held ? held.value : value;
}
