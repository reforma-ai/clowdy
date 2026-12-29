import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useOverlayPosition } from 'react-aria';
import { createPortal } from 'react-dom';

import styles from './HoverCard.module.css';

import type { ReactNode } from 'react';

/** How long the pointer rests on a row before its card opens, and how long the pointer may be off both before it closes. */
const OPEN_DELAY_MS = 500;
const CLOSE_DELAY_MS = 200;

/**
 * A card with the details of a list row, in the look of the one a task has: it opens beside the row after the pointer has rested on it (at once for the keyboard's focus), stays while the
 * pointer is on the row or on the card, and closes on Escape. It is put anywhere inside the row (it draws nothing there) and opens for the closest ancestor that `rowSelector` names,
 * so a list item, whose own element a component cannot reach, gets its card from what is inside it. The row names the card in `aria-describedby` while it is open.
 */
export function HoverCard({
    rowSelector,
    placement = 'left',
    wide = false,
    closeOnPress = false,
    children,
}: {
    /** What the row is, as a selector the row matches (`[data-server-row]`). */
    rowSelector: string;
    placement?: 'top' | 'left' | 'right';
    /** A card with a head and rows under it, as wide as the one of the work progress. */
    wide?: boolean;
    /** A press on the row leads away, so it puts the card away, or keeps it from opening. */
    closeOnPress?: boolean;
    children: ReactNode;
}) {
    const anchor = useRef<HTMLSpanElement>(null);
    const target = useRef<HTMLElement>(null);
    const card = useRef<HTMLDivElement>(null);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const hovered = useRef(false);
    const isOpen = useRef(false);
    const [open, setOpen] = useState(false);
    const id = useId();
    const { overlayProps } = useOverlayPosition({
        targetRef: target,
        overlayRef: card,
        placement,
        offset: 6,
        isOpen: open,
    });

    useLayoutEffect(() => {
        target.current = anchor.current?.closest<HTMLElement>(rowSelector) ?? null;
    }, [rowSelector]);

    useEffect(() => {
        const element = target.current;

        if (!element) return;

        const cancel = () => clearTimeout(timer.current);
        // The focus of a press opens nothing: the press is for the row, and a finger has no way to put the card away.
        const show = (event: FocusEvent) => {
            if (!(event.target as Element).matches(':focus-visible')) return;

            cancel();
            setOpen(true);
        };
        const hide = () => {
            cancel();
            timer.current = setTimeout(() => {
                const focused = document.activeElement;

                if (!hovered.current && !element.contains(focused) && !card.current?.contains(focused)) {
                    setOpen(false);
                }
            }, CLOSE_DELAY_MS);
        };
        const enter = (event: PointerEvent) => {
            if (event.pointerType === 'touch') return;

            hovered.current = true;
            cancel();
            timer.current = setTimeout(() => setOpen(true), OPEN_DELAY_MS);
        };
        const leave = () => {
            hovered.current = false;
            hide();
        };
        const keydown = (event: KeyboardEvent) => {
            // Only a card that is open takes the key: a closed one leaves it to what is under it.
            if (event.key !== 'Escape' || !isOpen.current) return;

            event.stopPropagation();
            cancel();
            setOpen(false);
        };

        const press = () => {
            cancel();
            setOpen(false);
        };

        element.addEventListener('pointerenter', enter);
        element.addEventListener('pointerleave', leave);
        element.addEventListener('focusin', show);
        element.addEventListener('focusout', hide);
        element.addEventListener('keydown', keydown);
        if (closeOnPress) element.addEventListener('click', press);

        return () => {
            cancel();
            element.removeEventListener('pointerenter', enter);
            element.removeEventListener('pointerleave', leave);
            element.removeEventListener('focusin', show);
            element.removeEventListener('focusout', hide);
            element.removeEventListener('keydown', keydown);
            element.removeEventListener('click', press);
        };
    }, [closeOnPress]);

    useEffect(() => {
        const element = target.current;

        if (!element) return;

        isOpen.current = open;

        if (open) element.setAttribute('aria-describedby', id);
        else element.removeAttribute('aria-describedby');

        return () => element.removeAttribute('aria-describedby');
    }, [open, id]);

    return (
        <span ref={anchor} hidden>
            {open &&
                createPortal(
                    <div
                        {...overlayProps}
                        ref={card}
                        id={id}
                        role="tooltip"
                        className={styles.card}
                        data-wide={wide || undefined}
                        onPointerEnter={() => {
                            hovered.current = true;
                            clearTimeout(timer.current);
                        }}
                        onPointerLeave={() => {
                            hovered.current = false;
                            timer.current = setTimeout(() => {
                                if (!hovered.current) setOpen(false);
                            }, CLOSE_DELAY_MS);
                        }}
                    >
                        {children}
                    </div>,
                    document.body
                )}
        </span>
    );
}
