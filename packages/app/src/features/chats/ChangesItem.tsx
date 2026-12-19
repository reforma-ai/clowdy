import { GridListItem } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import { TooltipContent, useTooltipTriggerState } from '@clowdy/components/Tooltip';
import { ChevronRight } from '@clowdy/icons/14';
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useTooltipTrigger } from 'react-aria';
import { Provider, TooltipContext, TooltipTriggerStateContext } from 'react-aria-components';

import styles from './ChangesItem.module.css';
import { useCloseSummary } from './summaryContext';

import type { Dispatch, ReactNode, RefObject, SetStateAction } from 'react';
import type { SummaryRowMenu } from './SummaryRow';

const MenuOwner = createContext<{ active: string | null; setActive: Dispatch<SetStateAction<string | null>> }>({
    active: null,
    setActive: () => {},
});

export function WorkspaceMenuOwner({ children }: { children: ReactNode }) {
    const [active, setActive] = useState<string | null>(null);
    return <MenuOwner.Provider value={{ active, setActive }}>{children}</MenuOwner.Provider>;
}

/** Workspace rows share one action target and an anchored menu. */
export function ChangesItem({
    children,
    icon,
    detail,
    pressLabel,
    menu,
    onPress,
    pressRef,
    after,
    tooltip,
    tooltipDisabled,
}: {
    children: ReactNode;
    icon?: ReactNode;
    detail?: ReactNode;
    pressLabel?: string;
    menu?: SummaryRowMenu;
    onPress?: () => void;
    pressRef?: RefObject<HTMLDivElement | null>;
    after?: ReactNode;
    tooltip?: ReactNode;
    tooltipDisabled?: boolean;
}) {
    const id = useId();
    const ownRef = useRef<HTMLDivElement>(null);
    const rowRef = pressRef ?? ownRef;
    const menuRef = useRef<HTMLDivElement>(null);
    const keyboardOpen = useRef(false);
    const { active, setActive } = useContext(MenuOwner);
    const open = active === id;
    const pinned = useRef(false);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const closeSummary = useCloseSummary();
    const cancelClose = () => clearTimeout(timer.current);
    const close = () => {
        cancelClose();
        pinned.current = false;
        setActive(current => (current === id ? null : current));
    };
    const scheduleClose = () => {
        cancelClose();
        timer.current = setTimeout(() => {
            if (!pinned.current && !menuRef.current?.contains(document.activeElement)) close();
        }, 250);
    };
    useEffect(() => () => clearTimeout(timer.current), []);
    useLayoutEffect(() => {
        if (!open) {
            cancelClose();
            pinned.current = false;
        }
    }, [open]);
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
            if (rowRef.current?.contains(target)) return;
            const menuOverlay = menuRef.current?.closest('[data-modal-clickout-layer]');
            if (menuOverlay && !menuOverlay.contains(rowRef.current) && menuOverlay.contains(target)) return;
            const menus: Element[] = menuRef.current ? [menuRef.current] : [];
            for (const current of menus) {
                if (current.contains(target)) return;
                for (const trigger of current.querySelectorAll('[aria-controls]')) {
                    const controlled = document.getElementById(trigger.getAttribute('aria-controls')!);
                    if (controlled?.closest('[data-modal-clickout-layer]')?.contains(target)) return;
                    if (controlled && !menus.includes(controlled)) menus.push(controlled);
                }
            }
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
                          if (!open || keyboardOpen.current) pinned.current = true;
                          setActive(id);
                          if (keyboardOpen.current) {
                              keyboardOpen.current = false;
                              requestAnimationFrame(() =>
                                  menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
                              );
                          }
                      }
                    : onPress
            }
            className={!menu && !onPress ? styles.readOnly : undefined}
            onPointerEnter={event => {
                if (event.pointerType === 'touch') return;
                cancelClose();
                setActive(menu ? id : null);
            }}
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
                          setActive(id);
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
                            width={menu.fitContent ? undefined : 280}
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
                    {tooltip && (
                        <RowTooltip rowRef={rowRef} disabled={tooltipDisabled}>
                            {tooltip}
                        </RowTooltip>
                    )}
                </>
            }
        >
            <Text slot="label" variant="xs" className={styles.label}>
                {children}
            </Text>
        </GridListItem>
    );
}

function RowTooltip({
    rowRef,
    disabled,
    children,
}: {
    rowRef: RefObject<HTMLDivElement | null>;
    disabled?: boolean;
    children: ReactNode;
}) {
    const markerRef = useRef<HTMLSpanElement>(null);
    const tooltipState = useTooltipTriggerState({ isDisabled: disabled, shouldCloseOnPress: true });
    const { triggerProps, tooltipProps } = useTooltipTrigger(
        { isDisabled: disabled, shouldCloseOnPress: true },
        tooltipState,
        rowRef
    );
    // GridListItem filters focus and description props. Attach the tooltip to its
    // rendered row, after the collection has mounted it.
    useLayoutEffect(() => {
        const row = markerRef.current?.closest<HTMLElement>('[role="row"]');
        if (!row) return;
        const handlers = [
            ['focusin', triggerProps.onFocus],
            ['focusout', triggerProps.onBlur],
            ['pointerenter', triggerProps.onPointerEnter],
            ['pointerleave', triggerProps.onPointerLeave],
            ['pointerdown', triggerProps.onPointerDown],
            ['keydown', triggerProps.onKeyDown],
        ] as const;
        for (const [event, handler] of handlers) {
            if (handler) row.addEventListener(event, handler as unknown as EventListener);
        }
        const describedBy = triggerProps['aria-describedby'];
        const existingDescription = row.getAttribute('aria-describedby');
        if (describedBy)
            row.setAttribute('aria-describedby', [existingDescription, describedBy].filter(Boolean).join(' '));
        return () => {
            for (const [event, handler] of handlers) {
                if (handler) row.removeEventListener(event, handler as unknown as EventListener);
            }
            if (describedBy) {
                const remaining = row
                    .getAttribute('aria-describedby')
                    ?.split(/\s+/)
                    .filter(id => id !== describedBy);
                if (remaining?.length) row.setAttribute('aria-describedby', remaining.join(' '));
                else row.removeAttribute('aria-describedby');
            }
        };
    });
    return (
        <Provider
            values={[
                [TooltipTriggerStateContext, tooltipState],
                [TooltipContext, { ...tooltipProps, triggerRef: rowRef }],
            ]}
        >
            <span ref={markerRef} hidden />
            <TooltipContent placement="top">{children}</TooltipContent>
        </Provider>
    );
}

export function ChangesNote({
    children,
    icon,
    title,
    onPress,
}: {
    children: ReactNode;
    icon?: ReactNode;
    title?: string;
    /** The note is a way to somewhere (a hint that opens the page where it is fixed): the row is pressable and `title` names what the press does. */
    onPress?: () => void;
}) {
    return (
        <ChangesItem icon={icon} onPress={onPress} pressLabel={onPress ? title : undefined}>
            <span className={styles.note} title={title}>
                {children}
            </span>
        </ChangesItem>
    );
}
