import { Button } from '@clowdy/components/Button';
import { Scrollable } from '@clowdy/components/Scrollable';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useOverlayPosition } from 'react-aria';
import { createPortal } from 'react-dom';

import { StatusPill } from '../features/tasks/status';
import styles from './TaskPreview.module.css';

import type { TaskStatus } from '@clowdy/protocol';
import type { ReactNode } from 'react';

/** A task's details remain open while the pointer or keyboard is on the chip or its preview. */
export function TaskPreview({
    title,
    description,
    status,
    children,
    start,
    row = false,
    placement = 'top',
}: {
    title: string;
    description?: string;
    status?: TaskStatus;
    children: (id: string | undefined) => ReactNode;
    start?: { onPress: () => boolean; blocked?: string | null; prominent?: boolean };
    row?: boolean;
    placement?: 'top' | 'left';
}) {
    const anchor = useRef<HTMLSpanElement>(null);
    const target = useRef<HTMLElement>(null);
    const card = useRef<HTMLDivElement>(null);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const hovered = useRef(false);
    const [open, setOpen] = useState(false);
    const id = useId();
    const { overlayProps } = useOverlayPosition({
        targetRef: target,
        overlayRef: card,
        placement,
        offset: 6,
        isOpen: open,
    });
    const trigger = () => (row ? target.current : anchor.current?.querySelector<HTMLElement>('button, [tabindex]'));
    const stops = () =>
        Array.from(
            card.current?.querySelectorAll<HTMLElement>('[data-description], [data-start]:not([disabled])') ?? []
        );
    const cancel = () => clearTimeout(timer.current);
    // The focus of a press opens nothing: the press is for the task, and a finger has no way to put the card away.
    const show = (event: { target: EventTarget | null }) => {
        if (!(event.target instanceof Element) || !event.target.matches(':focus-visible')) return;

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
            if (!hovered.current && !target.current?.contains(focused) && !card.current?.contains(focused)) {
                setOpen(false);
            }
        }, 200);
    };
    useEffect(() => () => cancel(), []);
    useLayoutEffect(() => {
        target.current = row ? (anchor.current?.closest<HTMLElement>('[data-reference-task]') ?? null) : anchor.current;
    }, [row]);
    useEffect(() => {
        if (!row || !target.current) return;
        const element = target.current;
        const enter = (event: PointerEvent) => {
            if (event.pointerType === 'touch') return;

            hovered.current = true;
            scheduleShow();
        };
        const leave = () => {
            hovered.current = false;
            hide();
        };
        const keydown = (event: KeyboardEvent) => {
            if (event.key === 'Tab' && !event.shiftKey && event.target === element) {
                const description = stops()[0];
                if (description) {
                    event.preventDefault();
                    description.focus();
                }
            }
            if (event.key === 'Escape' && open) {
                event.stopPropagation();
                cancel();
                setOpen(false);
            }
        };
        element.addEventListener('pointerenter', enter);
        element.addEventListener('pointerleave', leave);
        element.addEventListener('focusin', show);
        element.addEventListener('focusout', hide);
        element.addEventListener('keydown', keydown);
        if (open) element.setAttribute('aria-describedby', id);
        else element.removeAttribute('aria-describedby');
        return () => {
            element.removeEventListener('pointerenter', enter);
            element.removeEventListener('pointerleave', leave);
            element.removeEventListener('focusin', show);
            element.removeEventListener('focusout', hide);
            element.removeEventListener('keydown', keydown);
            element.removeAttribute('aria-describedby');
        };
    });

    return (
        <span
            ref={anchor}
            className={styles.anchor}
            onPointerEnter={
                row
                    ? undefined
                    : event => {
                          if (event.pointerType === 'touch') return;

                          hovered.current = true;
                          scheduleShow();
                      }
            }
            onPointerLeave={
                row
                    ? undefined
                    : () => {
                          hovered.current = false;
                          hide();
                      }
            }
            onFocus={row ? undefined : show}
            onBlur={row ? undefined : hide}
            onKeyDown={event => {
                if (event.key === 'Tab' && !event.shiftKey && event.target === trigger()) {
                    const description = stops()[0];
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
                        data-modal-clickout-ignore=""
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
                                event.stopPropagation();
                                const items = stops();
                                const index = items.indexOf(event.target as HTMLElement);
                                const next = items[index + (event.shiftKey ? -1 : 1)];
                                if (next) {
                                    event.preventDefault();
                                    next.focus();
                                } else {
                                    // Resume normal tab order from the chip, not the portal.
                                    if (event.shiftKey) event.preventDefault();
                                    trigger()?.focus();
                                    setOpen(false);
                                }
                            }
                            if (event.key === 'Escape') {
                                event.stopPropagation();
                                cancel();
                                trigger()?.focus();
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
                                    aria-label={m.desktop_settings_extra_task_description()}
                                >
                                    {description}
                                </div>
                            </Scrollable>
                        )}
                        {(start || status) && (
                            <div className={styles.footer}>
                                {start && (
                                    <Button
                                        data-start=""
                                        size="xs"
                                        color={start.prominent ? 'contrast' : 'secondary'}
                                        isDisabled={!!start.blocked}
                                        disabledReason={start.blocked ?? undefined}
                                        onPress={() => {
                                            if (start.onPress()) {
                                                cancel();
                                                setOpen(false);
                                            }
                                        }}
                                    >
                                        {m.desktop_workspace_start_in_new_chat()}
                                    </Button>
                                )}
                                {status && <StatusPill status={status} />}
                            </div>
                        )}
                    </div>,
                    document.body
                )}
        </span>
    );
}
