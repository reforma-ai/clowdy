import * as m from '@clowdy/i18n/messages';
import { Close, Plus } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef } from 'react';

import { Button } from '../Button';
import { Scrollable } from '../Scrollable';
import { Text } from '../Text';
import { Tooltip } from '../Tooltip';
import styles from './TabStrip.module.css';

import type { MouseEvent, ReactNode } from 'react';

export interface TabStripProps {
    /** Names the tab list for assistive technology. */
    'aria-label'?: string;
    className?: string;
    /** The `Tab`s. */
    children: ReactNode;
    /** What sits after the tabs and stays in view while they scroll: a view switch, a button that adds a tab. */
    end?: ReactNode;
    /** Action following the tabs inside the scrolling area. */
    afterTabs?: ReactNode;
}

/**
 * A row of tabs over a body, as the file manager's editor has it and the side panel's terminals do: 40px tall with the panel header beside it, a rule under it,
 * the tabs scrolling sideways with faded edges, and `end` kept at the right.
 */
export function TabStrip({ children, end, afterTabs, className, 'aria-label': label }: TabStripProps) {
    return (
        <div className={cn(styles.bar, className)}>
            <Scrollable vertical={false} horizontal edgeFade className={styles.strip} contentClass={styles.list}>
                <div className={styles.tabs} role="tablist" aria-label={label}>
                    {children}
                </div>
                {afterTabs}
            </Scrollable>
            {end}
        </div>
    );
}

export interface TabProps {
    label: string;
    'aria-description'?: string;
    /** Optional description shown when hovering over the tab name. */
    tooltip?: string;
    /** Before the label, 14px. */
    icon?: ReactNode;
    active?: boolean;
    /** Unsaved changes: a dot appears after the label. */
    dirty?: boolean;
    /** What the tab shows is gone: the label is struck through. */
    deleted?: boolean;
    /** Names the close button, as `Close name.txt`. */
    closeLabel: string;
    className?: string;
    onSelect: () => void;
    /** Enables the close button and middle-click to close. */
    onClose?: () => void;
    /** Opens the tab's right-click menu. */
    onContextMenu?: (event: MouseEvent) => void;
    /** The tab's menu is open: the tab stays highlighted while the pointer is in the menu. */
    menuOpen?: boolean;
}

/** One tab of a `TabStrip`: its label selects it, and an opened or chosen one scrolls into view. */
export const Tab = observer(function Tab({
    label,
    'aria-description': description,
    tooltip,
    icon,
    active,
    dirty,
    deleted,
    closeLabel,
    className,
    onSelect,
    onClose,
    onContextMenu,
    menuOpen,
}: TabProps) {
    const tab = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (active) {
            tab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
    }, [active]);

    return (
        <div
            ref={tab}
            className={cn(styles.tab, className)}
            data-active={active || undefined}
            data-closable={!!onClose || undefined}
            data-dirty={dirty || undefined}
            data-deleted={deleted || undefined}
            data-menu-open={menuOpen || undefined}
            onContextMenu={onContextMenu}
            onMouseDown={event => {
                // Middle click closes instead of starting autoscroll.
                if (event.button === 1) {
                    event.preventDefault();
                }
            }}
            onAuxClick={event => {
                if (event.button === 1) {
                    onClose?.();
                }
            }}
        >
            <Tooltip content={tooltip} isDisabled={!tooltip} delay={2000} placement="bottom">
                <button
                    type="button"
                    role="tab"
                    aria-selected={Boolean(active)}
                    aria-description={description}
                    className={styles.name}
                    onClick={onSelect}
                >
                    <span className={styles.icon} aria-hidden="true">
                        {icon}
                    </span>
                    <Text truncate>{label}</Text>
                </button>
            </Tooltip>
            {onClose && (
                <Button
                    variant="filling"
                    color="secondary"
                    size="xs"
                    iconOnly
                    className={styles.close}
                    aria-label={closeLabel}
                    onPress={onClose}
                >
                    <Close />
                </Button>
            )}
            {dirty && <span className={styles.dirtyDot} role="img" aria-label={m.common_unsaved_changes()} />}
        </div>
    );
});

export interface AddTabProps {
    /** Names the button, and is its text when `showLabel` is set. */
    label: string;
    /** Writes the label after the plus: for a strip with no tab, where the button is all there is. */
    showLabel?: boolean;
    /** What it adds is showing and nothing else is selected, so it is the active tab for as long as that lasts. */
    active?: boolean;
    onPress: () => void;
}

/** The button that adds a tab, shaped as a tab (as tall as one, as wide as its plus, or as its label after it) so that it can stand in the row as the tab that is not opened yet. */
export function AddTab({ label, showLabel, active, onPress }: AddTabProps) {
    return (
        <Tooltip content={label} isDisabled={showLabel} placement="bottom">
            <button
                type="button"
                className={styles.add}
                aria-label={label}
                aria-pressed={Boolean(active)}
                data-active={active || undefined}
                data-labelled={showLabel || undefined}
                onClick={onPress}
            >
                <Plus />
                {showLabel && <Text truncate>{label}</Text>}
            </button>
        </Tooltip>
    );
}
