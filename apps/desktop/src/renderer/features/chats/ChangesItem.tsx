import { Button } from '@clowdy/components/Button';
import { GridListItem, listBoxItemDataShow, RowControls } from '@clowdy/components/List';
import { Popover, useContextMenu } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import { More } from '@clowdy/icons/14';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

import styles from './ChangesItem.module.css';
import { useCloseSummary } from './summaryContext';

import type { ReactNode, RefObject } from 'react';
import type { SummaryRowMenu } from './SummaryRow';

/** A Changes row uses the shared grid's action and keyboard navigation. Menus are anchored to that row. */
export function ChangesItem({
    children,
    icon,
    detail,
    pressLabel,
    onPress,
    menu,
    pressRef,
    after,
}: {
    children: ReactNode;
    icon?: ReactNode;
    detail?: ReactNode;
    pressLabel?: string;
    onPress?: () => void;
    menu?: SummaryRowMenu;
    pressRef?: RefObject<HTMLDivElement | null>;
    after?: ReactNode;
}) {
    const id = useId();
    const ownRef = useRef<HTMLDivElement>(null);
    const moreRef = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
    const rowRef = pressRef ?? ownRef;
    const [open, setOpen] = useState(false);
    const pointerDismissal = useRef(false);
    const context = useContextMenu();
    const closeSummary = useCloseSummary();
    const close = () => {
        setOpen(false);
        context.close();
    };
    const controls = {
        close,
        done: () => {
            close();
            closeSummary();
        },
    };
    useEffect(() => {
        if (!open && !context.isOpen) return;
        pointerDismissal.current = false;
        const pointer = () => {
            pointerDismissal.current = true;
        };
        const keyboard = (event: KeyboardEvent) => {
            if (event.key === 'Escape') pointerDismissal.current = false;
        };
        window.addEventListener('pointerdown', pointer, true);
        window.addEventListener('keydown', keyboard, true);
        return () => {
            window.removeEventListener('pointerdown', pointer, true);
            window.removeEventListener('keydown', keyboard, true);
        };
    }, [open, context.isOpen]);
    const restoreFocus = () =>
        requestAnimationFrame(() => (menu?.opensOnPress ? rowRef.current : moreRef.current)?.focus());
    useLayoutEffect(() => {
        const row = rowRef.current;
        if (!row || !menu?.opensOnPress) return;
        row.setAttribute('aria-haspopup', 'menu');
        row.setAttribute('aria-expanded', String(open || context.isOpen));
        return () => {
            row.removeAttribute('aria-haspopup');
            row.removeAttribute('aria-expanded');
        };
    }, [rowRef, menu?.opensOnPress, open, context.isOpen]);
    const action = menu?.opensOnPress ? () => setOpen(true) : onPress;
    return (
        <GridListItem
            id={id}
            ref={node => {
                rowRef.current = node;
                if (node && menu?.opensOnPress) {
                    node.setAttribute('aria-haspopup', 'menu');
                    node.setAttribute('aria-expanded', String(open || context.isOpen));
                }
            }}
            textValue={pressLabel ?? (typeof children === 'string' ? children : 'Information')}
            aria-label={pressLabel}
            aria-haspopup={menu?.opensOnPress ? 'menu' : undefined}
            aria-expanded={menu?.opensOnPress ? open || context.isOpen : undefined}
            icon={icon}
            onAction={action}
            plateless={!action}
            onContextMenu={
                menu
                    ? event => {
                          if (event.currentTarget.contains(event.target as Node))
                              context.areaProps.onContextMenu(event);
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
                    {menu && !menu.opensOnPress && (
                        <RowControls className={styles.controls} data-show={listBoxItemDataShow.itemBoth}>
                            <Button
                                ref={moreRef}
                                size="xs"
                                variant="filling"
                                color="secondary"
                                iconOnly
                                aria-label={menu.label}
                                aria-haspopup="menu"
                                aria-expanded={open || context.isOpen}
                                onPress={() => setOpen(true)}
                            >
                                <More />
                            </Button>
                        </RowControls>
                    )}
                    {menu && open && (
                        <Popover
                            triggerRef={rowRef}
                            isOpen={open}
                            onOpenChange={value => {
                                setOpen(value);
                                if (!value && !pointerDismissal.current) restoreFocus();
                            }}
                            placement="bottom start"
                            spacing="xs"
                            width={280}
                        >
                            {menu.render(controls)}
                        </Popover>
                    )}
                    {menu && context.isOpen && (
                        <Popover
                            {...context.popoverProps}
                            onOpenChange={value => {
                                context.popoverProps.onOpenChange?.(value);
                                if (!value && !pointerDismissal.current)
                                    requestAnimationFrame(() => rowRef.current?.focus());
                            }}
                            placement="bottom start"
                            spacing="xs"
                            width={280}
                        >
                            {menu.render(controls)}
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
