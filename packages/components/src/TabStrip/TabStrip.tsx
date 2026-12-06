import { Close, Plus } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { Button } from '../Button';
import { Scrollable } from '../Scrollable';
import { Text } from '../Text';
import { Tooltip } from '../Tooltip';
import styles from './TabStrip.module.css';

import type { ReactNode } from 'react';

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
    /** Optional description shown when hovering over the tab name. */
    tooltip?: string;
    /** Before the label, 14px. */
    icon?: ReactNode;
    active?: boolean;
    /** Unsaved changes: a dot takes the place of the close button until the pointer is over the tab. */
    dirty?: boolean;
    /** What the tab shows is gone: the label is struck through. */
    deleted?: boolean;
    /**
     * The close button takes no room: the tab is as wide as its label, and the button shows over the end of the label while the pointer or the keyboard is on the tab,
     * the label fading out in front of it. A label too long for the tab fades at its end all the time, with no ellipsis. The active tab shows no close button until
     * then, and a `dirty` tab has no dot.
     */
    overlayClose?: boolean;
    /** Names the close button, as `Close name.txt`. */
    closeLabel: string;
    className?: string;
    onSelect: () => void;
    /** From the close button and from a click with the middle button anywhere on the tab. */
    onClose: () => void;
}

/** One tab of a `TabStrip`: the whole of it up to the close button selects it, and an opened or chosen one scrolls into view. */
export function Tab({
    label,
    tooltip,
    icon,
    active,
    dirty,
    deleted,
    overlayClose,
    closeLabel,
    className,
    onSelect,
    onClose,
}: TabProps) {
    const tab = useRef<HTMLDivElement>(null);
    // A label that does not fit is cut short, and its end fades out where it is cut.
    const [overflow, setOverflow] = useState(false);

    useEffect(() => {
        if (active) {
            tab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
    }, [active]);

    // The label and the icon change what is measured, so a change of either measures again.
    useLayoutEffect(() => {
        const element = tab.current;
        const text = element?.querySelector<HTMLElement>('[data-tab-label]');

        if (!overlayClose || !element || !text) {
            setOverflow(false);

            return;
        }

        const measure = () => setOverflow(text.scrollWidth > text.clientWidth);

        measure();

        const observer = new ResizeObserver(measure);

        observer.observe(element);
        observer.observe(text);

        return () => observer.disconnect();
    }, [overlayClose, label, icon]);

    return (
        <div
            ref={tab}
            className={cn(styles.tab, className)}
            data-active={active || undefined}
            data-dirty={dirty || undefined}
            data-deleted={deleted || undefined}
            data-overlay-close={overlayClose || undefined}
            data-overflow={overflow || undefined}
            onMouseDown={event => {
                // Middle click closes instead of starting autoscroll.
                if (event.button === 1) {
                    event.preventDefault();
                }
            }}
            onAuxClick={event => {
                if (event.button === 1) {
                    onClose();
                }
            }}
        >
            <Tooltip content={tooltip} isDisabled={!tooltip} delay={2000} placement="bottom">
                <button
                    type="button"
                    role="tab"
                    aria-selected={Boolean(active)}
                    className={styles.name}
                    onClick={onSelect}
                >
                    {icon}
                    <Text
                        truncate={!overlayClose}
                        className={overlayClose ? styles.label : undefined}
                        data-tab-label=""
                    >
                        {label}
                    </Text>
                </button>
            </Tooltip>
            <Button
                variant="filling"
                color="secondary"
                size="xs"
                iconOnly
                className={styles.close}
                aria-label={closeLabel}
                onPress={onClose}
            >
                <Close className={styles.closeIcon} />
                <span className={styles.dirtyDot} />
            </Button>
        </div>
    );
}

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
