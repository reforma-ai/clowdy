import { Scrollable } from '@clowdy/components/Scrollable';
import { useEffect, useId, useRef, useState } from 'react';
import { useOverlayPosition } from 'react-aria';
import { createPortal } from 'react-dom';

import styles from './TaskPreview.module.css';

import type { ReactNode } from 'react';

/** A task's details remain open while the pointer or keyboard is on the chip or its preview. */
export function TaskPreview({
    title,
    description,
    children,
}: {
    title: string;
    description?: string;
    children: (id: string | undefined) => ReactNode;
}) {
    const anchor = useRef<HTMLSpanElement>(null);
    const card = useRef<HTMLDivElement>(null);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const hovered = useRef(false);
    const [open, setOpen] = useState(false);
    const id = useId();
    const { overlayProps } = useOverlayPosition({
        targetRef: anchor,
        overlayRef: card,
        placement: 'top',
        offset: 6,
        isOpen: open,
    });
    const cancel = () => clearTimeout(timer.current);
    const show = () => {
        cancel();
        setOpen(true);
    };
    const scheduleShow = () => {
        cancel();
        if (!open) timer.current = setTimeout(() => setOpen(true), 500);
    };
    const hide = () => {
        cancel();
        timer.current = setTimeout(() => {
            const focused = document.activeElement;
            if (!hovered.current && !anchor.current?.contains(focused) && !card.current?.contains(focused)) {
                setOpen(false);
            }
        }, 200);
    };
    useEffect(() => () => cancel(), []);

    return (
        <span
            ref={anchor}
            className={styles.anchor}
            onPointerEnter={() => {
                hovered.current = true;
                scheduleShow();
            }}
            onPointerLeave={() => {
                hovered.current = false;
                hide();
            }}
            onFocus={show}
            onBlur={hide}
            onKeyDown={event => {
                if (
                    event.key === 'Tab' &&
                    !event.shiftKey &&
                    event.target === anchor.current?.querySelector('button')
                ) {
                    const description = card.current?.querySelector<HTMLElement>('[data-description]');
                    if (description) {
                        event.preventDefault();
                        description.focus();
                    }
                }
                if (event.key === 'Escape') {
                    cancel();
                    setOpen(false);
                }
            }}
        >
            {children(open ? id : undefined)}
            {open &&
                createPortal(
                    <div
                        {...overlayProps}
                        ref={card}
                        id={id}
                        className={styles.card}
                        onPointerEnter={() => {
                            hovered.current = true;
                            cancel();
                        }}
                        onPointerLeave={() => {
                            hovered.current = false;
                            hide();
                        }}
                        onFocus={cancel}
                        onBlur={hide}
                        onKeyDown={event => {
                            if (event.key === 'Tab') {
                                // Resume normal tab order from the chip, not from the portal at the end of the document.
                                if (event.shiftKey) event.preventDefault();
                                anchor.current?.querySelector<HTMLElement>('button')?.focus();
                                setOpen(false);
                            }
                            if (event.key === 'Escape') {
                                event.stopPropagation();
                                cancel();
                                anchor.current?.querySelector<HTMLElement>('button')?.focus();
                                setOpen(false);
                            }
                        }}
                    >
                        <p className={styles.title}>{title}</p>
                        {description?.trim() && (
                            <Scrollable className={styles.description} edgeFade>
                                <div
                                    role="region"
                                    data-description=""
                                    // biome-ignore lint/a11y/noNoninteractiveTabindex: The scrollable description needs keyboard scrolling.
                                    tabIndex={0}
                                    aria-label="Task description"
                                >
                                    {description}
                                </div>
                            </Scrollable>
                        )}
                    </div>,
                    document.body
                )}
        </span>
    );
}
