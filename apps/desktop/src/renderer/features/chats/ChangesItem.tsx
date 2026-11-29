import { GridListItem } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import { ChevronRight } from '@clowdy/icons/14';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

import styles from './ChangesItem.module.css';
import { useCloseSummary } from './summaryContext';

import type { ReactNode, RefObject } from 'react';
import type { SummaryRowMenu } from './SummaryRow';

/** Workspace rows share one action target and an anchored menu. */
export function ChangesItem({
    children,
    icon,
    detail,
    pressLabel,
    menu,
    pressRef,
    after,
}: {
    children: ReactNode;
    icon?: ReactNode;
    detail?: ReactNode;
    pressLabel?: string;
    menu?: SummaryRowMenu;
    pressRef?: RefObject<HTMLDivElement | null>;
    after?: ReactNode;
}) {
    const id = useId();
    const ownRef = useRef<HTMLDivElement>(null);
    const rowRef = pressRef ?? ownRef;
    const menuRef = useRef<HTMLDivElement>(null);
    const keyboardOpen = useRef(false);
    const [open, setOpen] = useState(false);
    const pinned = useRef(false);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const closeSummary = useCloseSummary();
    const cancelClose = () => clearTimeout(timer.current);
    const close = () => {
        cancelClose();
        pinned.current = false;
        setOpen(false);
    };
    const scheduleClose = () => {
        cancelClose();
        timer.current = setTimeout(() => {
            if (!pinned.current && !menuRef.current?.contains(document.activeElement)) setOpen(false);
        }, 250);
    };
    useEffect(() => () => clearTimeout(timer.current), []);
    useLayoutEffect(() => {
        const row = rowRef.current;
        if (!row || !menu) return;
        row.setAttribute('aria-haspopup', 'menu');
        row.setAttribute('aria-expanded', String(open));
        return () => {
            row.removeAttribute('aria-haspopup');
            row.removeAttribute('aria-expanded');
        };
    }, [rowRef, menu, open]);
    useEffect(() => {
        const row = rowRef.current;
        if (!row || !menu) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (
                event.key === 'Enter' ||
                event.key === ' ' ||
                event.key === 'ContextMenu' ||
                (event.shiftKey && event.key === 'F10')
            )
                keyboardOpen.current = true;
            if (event.key === 'Escape' && open) {
                event.stopPropagation();
                close();
            }
        };
        row.addEventListener('keydown', onKeyDown);
        return () => row.removeEventListener('keydown', onKeyDown);
    }, [rowRef, menu, open]);
    useEffect(() => {
        if (!open) return;
        const dismiss = (event: PointerEvent) => {
            const target = event.target as Element;
            const overlay = target.closest('[data-modal-clickout-layer]');
            if (rowRef.current?.contains(target) || (overlay && !overlay.contains(rowRef.current))) return;
            close();
        };
        document.addEventListener('pointerdown', dismiss, true);
        return () => document.removeEventListener('pointerdown', dismiss, true);
    }, [open, rowRef]);
    const controls = {
        close,
        done: () => {
            close();
            closeSummary();
        },
    };
    return (
        <GridListItem
            id={id}
            ref={rowRef}
            textValue={pressLabel ?? (typeof children === 'string' ? children : 'Information')}
            aria-label={pressLabel}
            aria-haspopup={menu ? 'menu' : undefined}
            aria-expanded={menu ? open : undefined}
            icon={icon}
            onAction={
                menu
                    ? () => {
                          pinned.current = true;
                          setOpen(true);
                          if (keyboardOpen.current) {
                              keyboardOpen.current = false;
                              requestAnimationFrame(() =>
                                  menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
                              );
                          }
                      }
                    : undefined
            }
            plateless={!menu}
            onPointerEnter={
                menu
                    ? event => {
                          if (event.pointerType === 'touch') return;
                          cancelClose();
                          setOpen(true);
                      }
                    : undefined
            }
            onPointerLeave={
                menu
                    ? event => {
                          if (event.pointerType !== 'touch') scheduleClose();
                      }
                    : undefined
            }
            onContextMenu={
                menu
                    ? event => {
                          if (!event.currentTarget.contains(event.target as Node)) return;
                          event.preventDefault();
                          pinned.current = true;
                          setOpen(true);
                          if (keyboardOpen.current) {
                              keyboardOpen.current = false;
                              requestAnimationFrame(() =>
                                  menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
                              );
                          }
                      }
                    : undefined
            }
            endAffix={
                <>
                    {detail && (
                        <Text variant="xs" color="secondary" className={styles.detail}>
                            {detail}
                        </Text>
                    )}
                    {menu && <ChevronRight className={styles.chevron} aria-hidden="true" />}
                    {menu && open && (
                        <Popover
                            triggerRef={rowRef}
                            isOpen={open}
                            isNonModal
                            onOpenChange={value => {
                                if (!value) close();
                            }}
                            placement="right top"
                            offset={2}
                            spacing="xs"
                            width={280}
                        >
                            <div
                                ref={menuRef}
                                onPointerEnter={cancelClose}
                                onPointerLeave={scheduleClose}
                                onKeyDown={event => {
                                    if (event.key === 'Escape') {
                                        close();
                                        requestAnimationFrame(() => rowRef.current?.focus());
                                    }
                                }}
                            >
                                {menu.render(controls)}
                            </div>
                        </Popover>
                    )}
                    {after}
                </>
            }
        >
            <Text slot="label" variant="xs" className={styles.label}>
                {children}
            </Text>
        </GridListItem>
    );
}

export function ChangesNote({ children, icon, title }: { children: ReactNode; icon?: ReactNode; title?: string }) {
    return (
        <ChangesItem icon={icon}>
            <span className={styles.note} title={title}>
                {children}
            </span>
        </ChangesItem>
    );
}
