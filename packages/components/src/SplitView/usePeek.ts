import { type PointerEvent, useCallback, useEffect, useRef, useState } from 'react';

const OVERLAY_SELECTOR = '[data-modal-clickout-layer], [data-modal-window], [data-modal-overlay]';
/** How long the pointer may be outside before the preview goes, so it can cross from the toggle to the preview. */
const LEAVE_DELAY_MS = 180;

function hasOpenOverlay(): boolean {
    return document.querySelector(OVERLAY_SELECTOR) !== null;
}

function isEditingInside(el: HTMLElement | null): boolean {
    const active = document.activeElement;
    if (!el || !active || !el.contains(active)) return false;
    return (
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        active.hasAttribute('contenteditable')
    );
}

function containsPoint(el: HTMLElement | null, x: number, y: number): boolean {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

/**
 * The preview of a hidden sidebar: it shows while the mouse is over the toggle or the preview, and stays while a menu or a dialog opened from it is open or a field in it is
 * being typed in. `enabled` is false while the sidebar has a place of its own.
 */
export function usePeek(enabled: boolean) {
    const [wanted, setWanted] = useState(false);
    const previewRef = useRef<HTMLDivElement>(null);
    const triggerRef = useRef<HTMLDivElement>(null);
    const pointer = useRef<{ x: number; y: number } | undefined>(undefined);
    // A press that hides the sidebar leaves the mouse over the toggle, which is not a wish to see it again: the pointer has to leave first.
    const suppressed = useRef(false);
    const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const shown = enabled && wanted;

    useEffect(() => () => clearTimeout(leaveTimer.current), []);

    const scheduleLeave = useCallback(() => {
        clearTimeout(leaveTimer.current);
        leaveTimer.current = setTimeout(() => {
            if (hasOpenOverlay() || isEditingInside(previewRef.current)) return;
            setWanted(false);
        }, LEAVE_DELAY_MS);
    }, []);

    useEffect(() => {
        if (!shown) return;

        let hadOverlay = hasOpenOverlay();
        const maybeLeaveFromPoint = (x: number, y: number) => {
            if (hasOpenOverlay() || isEditingInside(previewRef.current)) return;
            const box = previewRef.current?.getBoundingClientRect();
            if (!box || (box.width === 0 && box.height === 0)) return;
            if (!containsPoint(previewRef.current, x, y) && !containsPoint(triggerRef.current, x, y)) {
                scheduleLeave();
            } else {
                clearTimeout(leaveTimer.current);
            }
        };

        const onPointer = (event: globalThis.PointerEvent) => {
            pointer.current = { x: event.clientX, y: event.clientY };
        };
        window.addEventListener('pointermove', onPointer, { passive: true, capture: true });
        window.addEventListener('pointerdown', onPointer, { passive: true, capture: true });

        const preview = previewRef.current;
        const onFocusOut = () => {
            requestAnimationFrame(() => {
                if (pointer.current) maybeLeaveFromPoint(pointer.current.x, pointer.current.y);
            });
        };
        preview?.addEventListener('focusout', onFocusOut);

        const observer = new MutationObserver(() => {
            const nowOverlay = hasOpenOverlay();
            if (nowOverlay) {
                clearTimeout(leaveTimer.current);
            } else if (hadOverlay && pointer.current) {
                maybeLeaveFromPoint(pointer.current.x, pointer.current.y);
            }
            hadOverlay = nowOverlay;
        });
        observer.observe(document.body, { childList: true });

        return () => {
            window.removeEventListener('pointermove', onPointer, true);
            window.removeEventListener('pointerdown', onPointer, true);
            preview?.removeEventListener('focusout', onFocusOut);
            observer.disconnect();
        };
    }, [shown, scheduleLeave]);

    const hoverProps = {
        onPointerEnter: (event: PointerEvent) => {
            if (event.pointerType !== 'mouse' || suppressed.current) return;
            pointer.current = { x: event.clientX, y: event.clientY };
            clearTimeout(leaveTimer.current);
            setWanted(true);
        },
        onPointerLeave: () => {
            suppressed.current = false;
            scheduleLeave();
        },
    };

    return {
        shown,
        /** For the element around the toggle. */
        triggerProps: { ref: triggerRef, ...hoverProps },
        /** For the preview itself. */
        previewProps: { ref: previewRef, ...hoverProps },
        /** The toggle was pressed: the preview goes at once, and with `suppress` hovering waits for the pointer to leave. */
        reset: (suppress: boolean) => {
            suppressed.current = suppress;
            clearTimeout(leaveTimer.current);
            setWanted(false);
        },
        /** Escape: closes the preview, unless the key belongs to an open menu or dialog. Returns whether it did. */
        dismiss: () => {
            if (!shown || hasOpenOverlay()) return false;

            setWanted(false);

            return true;
        },
    };
}
