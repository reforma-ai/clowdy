import { Autocomplete } from '@clowdy/components/Autocomplete';
import { ListBox, ListBoxHeader, ListBoxItem, ListBoxSection, listBoxItemDataShow } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { useAppLocale } from '@clowdy/i18n/react';
import { Check } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import {
    type ComponentProps,
    type KeyboardEvent,
    type ReactNode,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from 'react';
import { Collection } from 'react-aria-components';

import styles from './PickerPopover.module.css';

import type { PopoverProps } from '@clowdy/components/Popover';

export interface PickerOption {
    id: string;
    /** What the row says, and what typing filters on. */
    label: string;
    icon?: ReactNode;
    /** Smaller text after the label. It is not searched, so put whatever should be findable in the label. */
    description?: ReactNode;
    /** The description is a line under the label, not after it: for rows that have a name and then a sentence of facts. */
    stacked?: boolean;
    /** A marker at the row's end, before the check of the current option. */
    trailing?: ReactNode;
    /** A key that picks the row while the list is open (`1` for Urgent), shown at the row's end. A list with shortcuts takes those keys from the search field. */
    shortcut?: string;
    /** A control at the row's very end, after the check of the current option, so it stands where it does whether the row is current or not: put it in `RowControls`. */
    action?: ReactNode;
    /** When true, `action` (revealed on hover or open menu) occupies the same slot as the current checkmark instead of sitting beside it. */
    actionReplacesCurrent?: boolean;
    /** The row is shown dimmed and is not picked: the arrows pass it by, and Enter and a press leave it. Say why in `description`. */
    isDisabled?: boolean;
    /** The heading of the group the option is under (`Local`, `Remote`): options that name one are listed in groups, in the order the first of each appeared. Options with none are listed as they come. */
    group?: string;
    /** Localized group heading when the group has a stable identifier. */
    groupLabel?: () => string;
}

export interface PickerListProps {
    options: readonly PickerOption[];
    /** The options that hold the current value; each gets a check. Picking one is still a pick, so a list that toggles can take a link off. */
    selectedIds?: readonly string[];
    /** Several options can be chosen, and a pick puts one on or takes it off. `Enter` then needs a highlighted row or some text, so it never changes what nobody pointed at. */
    toggles?: boolean;
    /** Highlight current options without moving keyboard focus to them. */
    highlightSelected?: boolean;
    /** Names the list for a screen reader. */
    'aria-label': string;
    /** The hint in the search field. */
    placeholder?: string;
    /** Content shown when no options match. Defaults to `Nothing found`. It is not shown for an empty list that is still loading. */
    empty?: ReactNode;
    /** The options are still being read: a spinner stands at the end of the search field, and an empty list shows nothing yet. */
    loading?: boolean;
    /** Styles for the list area below the filter. */
    listClassName?: string;
    /** Custom filter function; pass `null` to disable client-side filtering when the owner filters asynchronously. */
    filter?: ((textValue: string, inputValue: string) => boolean) | null;
    /** Called when the scrollable list approaches its bottom edge (for infinite loading). */
    onScrollNearEnd?: () => void;
    /** Reports the filter text to an owner that adjusts the options while searching. */
    onQueryChange?: (query: string) => void;
    /** The person chose an option that is not disabled. The list does not close anything: its owner does. */
    onPick: (id: string) => void;
}

export interface PickerPopoverProps extends Omit<PickerListProps, 'onPick'> {
    /** An alternative pane inside the same popover. */
    content?: ReactNode;
    /** Drawn under the list inside the popover: a reason the options are off, a way out. */
    footer?: ReactNode;
    /** The element the popover opens beside. Without one it opens near the top of the window. */
    anchor: Element | null;
    /** Where the popover opens against its anchor; below it, at its start, when the caller does not say (below the window's top when there is no anchor). */
    placement?: PopoverProps['placement'];
    /** Width of the popover, including the option to match its anchor. */
    width?: PopoverProps['width'];
    /** Extra class on the popover container. */
    popoverClassName?: string;
    /** The person chose an option. The popover closes right after. */
    onPick: (id: string) => void;
    /** The popover closed: after a pick, `Esc`, or a press outside. The owner stops rendering it. */
    onClose: () => void;
}

/**
 * Whether an element is in a picker's popover. A popover that holds a picker, and shuts when focus or a press goes outside it, says (`shouldCloseOnInteractOutside`) that the picker
 * is not outside: the picker is drawn as its child and sits in another place of the page.
 */
export const isInPickerPopover = (element: Element): boolean => element.closest('[data-picker-popover]') !== null;

/** What a caller says to open a picker: everything but the place it opens and what happens when it closes, which the screen that renders it supplies. */
export type PickerRequest = Omit<PickerPopoverProps, 'anchor' | 'onClose'>;

/** The options as the list draws them: in sections by `group` when any option names one, else one list that has no heading. */
function groupsOf(
    options: readonly PickerOption[]
): Array<{ id: string; title?: string; label?: () => string; items: PickerOption[] }> {
    const groups: Array<{ id: string; title?: string; label?: () => string; items: PickerOption[] }> = [];

    for (const option of options) {
        const id = option.group ?? '';
        const group =
            groups.find(candidate => candidate.id === id) ??
            (groups[
                groups.push({ id, title: option.group, label: option.groupLabel, items: [] }) - 1
            ] as (typeof groups)[number]);

        group.items.push(option);
    }

    return groups;
}

/** Every word typed has to be in the label, in any order, so `car 12` finds `CAR-12 Fix login`. */
const matches = (label: string, query: string) =>
    query
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean)
        .every(word => label.toLowerCase().includes(word));

/**
 * The searchable list of a picker, with no popover of its own, for an owner that draws more around it (a title, a reason, a button). Typing filters, the arrows move, `Enter` picks the
 * highlighted row or else the first that is not disabled (see `toggles`), a press picks a row; a disabled row is never picked, whatever reaches the list. The search field takes focus when
 * the list is drawn (inside a popover, a layer of the hotkey dispatcher). One `Enter` or press is one pick, and it closes nothing: `PickerPopover` closes after a pick, a caller that keeps
 * its popover open (a switch that may be refused) says what happened itself.
 */
export function PickerList({
    options,
    selectedIds = [],
    toggles = false,
    highlightSelected = false,
    'aria-label': ariaLabel,
    placeholder,
    empty = m.common_nothing_found(),
    loading = false,
    listClassName,
    filter: filterProp,
    onScrollNearEnd,
    onQueryChange,
    onPick,
}: PickerListProps) {
    const [query, setQuery] = useState('');
    const list = useRef<HTMLDivElement>(null);
    const scrollRef = useRef<HTMLDivElement>(null);
    const nearEndFired = useRef(false);
    const scrollNearEndRef = useRef(onScrollNearEnd);
    scrollNearEndRef.current = onScrollNearEnd;

    useEffect(() => {
        const el = scrollRef.current;
        if (!el || !onScrollNearEnd) return;
        const handleScroll = () => {
            const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
            if (distance < 80) {
                if (!nearEndFired.current) {
                    nearEndFired.current = true;
                    scrollNearEndRef.current?.();
                }
            } else {
                nearEndFired.current = false;
            }
        };
        el.addEventListener('scroll', handleScroll, { passive: true });
        return () => el.removeEventListener('scroll', handleScroll);
    }, [Boolean(onScrollNearEnd)]);

    useEffect(() => {
        void options;
        nearEndFired.current = false;
        const el = scrollRef.current;
        if (!el || !scrollNearEndRef.current || el.clientHeight === 0) return;
        if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) {
            nearEndFired.current = true;
            scrollNearEndRef.current();
        }
    }, [options]);
    const disabled = useMemo(
        () => new Set(options.filter(option => option.isDisabled).map(option => option.id)),
        [options]
    );

    const pick = (id: string) => {
        if (!disabled.has(id)) onPick(id);
    };

    // The Enter that ends an IME composition (Japanese, Chinese, Korean) confirms the text typed. It is not a pick.
    const isComposing = (event: KeyboardEvent) => event.nativeEvent.isComposing || event.keyCode === 229;

    /**
     * The Enter of the search field is taken here, before react-aria gives it to the row as well, which would pick twice. The row is the one drawn as highlighted:
     * `aria-activedescendant` of the field comes half a second late after typing.
     */
    const onEnter = (event: KeyboardEvent) => {
        if (event.key !== 'Enter' || (event.target as Element).tagName !== 'INPUT') return;

        event.stopPropagation();
        if (isComposing(event)) return;

        event.preventDefault();
        // Held down, it is still one Enter.
        if (event.repeat) return;

        const row =
            list.current?.querySelector<HTMLElement>('[role="option"][data-focused]') ??
            (toggles && query.trim() === ''
                ? null
                : list.current?.querySelector<HTMLElement>('[role="option"][data-key]:not([aria-disabled="true"])'));

        if (row?.dataset.key !== undefined) pick(row.dataset.key);
    };

    const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        if (isComposing(event)) return;

        const shortcut =
            !event.metaKey && !event.ctrlKey && !event.altKey
                ? options.find(option => option.shortcut === event.key && !option.isDisabled)
                : undefined;

        if (shortcut) {
            event.preventDefault();
            pick(shortcut.id);
        }
    };

    // The search field focuses itself after 50 ms, and keys typed before that would land on the popover. A picker is opened by a key, so the next one is already on its way.
    useLayoutEffect(() => {
        list.current?.closest('[data-modal-clickout-layer]')?.querySelector('input')?.focus({ preventScroll: true });
    }, []);

    const current = new Set(selectedIds);
    const groups = useMemo(() => groupsOf(options), [options]);
    // The rows are built once per option and kept: what a row reads from here (the mark of the current option) has to be said to the list, or it stays as it was.
    const dependencies = [selectedIds.join('\n'), highlightSelected, useAppLocale(), options];

    return (
        <Autocomplete
            inputValue={query}
            onInputChange={value => {
                setQuery(value);
                onQueryChange?.(value);
            }}
            filter={filterProp === null ? () => true : (filterProp ?? matches)}
            scrollContainerRef={scrollRef}
            isPending={loading}
            maxHeight="16rem"
            placeholder={placeholder}
            aria-label={ariaLabel}
            onKeyDown={onKeyDown}
            onKeyDownCapture={onEnter}
        >
            <ListBox
                aria-label={ariaLabel}
                ref={list}
                size="sm"
                className={cn(styles.list, listClassName)}
                autoFocus={false}
                // The list acts on a row and selects nothing itself, so react-aria does not say what is chosen.
                render={props => <div {...props} aria-multiselectable={toggles || undefined} />}
                items={groups}
                dependencies={dependencies}
                onAction={key => pick(String(key))}
                renderEmptyState={() =>
                    loading && options.length === 0 ? null : <div className={styles.empty}>{empty}</div>
                }
            >
                {group => (
                    <ListBoxSection id={group.id} aria-label={group.label?.() ?? group.title ?? ariaLabel}>
                        {group.title !== undefined && <ListBoxHeader>{group.label?.() ?? group.title}</ListBoxHeader>}
                        <Collection items={group.items} dependencies={dependencies}>
                            {option => (
                                <ListBoxItem
                                    id={option.id}
                                    text={option.label}
                                    icon={option.icon}
                                    description={option.description}
                                    stacked={option.stacked}
                                    isDisabled={option.isDisabled}
                                    data-highlighted={(highlightSelected && current.has(option.id)) || undefined}
                                    render={props => (
                                        <div
                                            {...(props as ComponentProps<'div'>)}
                                            aria-selected={current.has(option.id)}
                                        />
                                    )}
                                    endAffix={
                                        option.trailing ||
                                        option.action ||
                                        option.shortcut ||
                                        current.has(option.id) ? (
                                            <>
                                                {option.trailing}
                                                {option.action && option.actionReplacesCurrent ? (
                                                    <>
                                                        <span
                                                            className={cn(
                                                                styles.actionSlot,
                                                                current.has(option.id) && styles.hasCurrent
                                                            )}
                                                        >
                                                            {current.has(option.id) && (
                                                                <Check
                                                                    className={styles.current}
                                                                    data-show={listBoxItemDataShow.itemRest}
                                                                    aria-label={m.desktop_settings_extra_current()}
                                                                />
                                                            )}
                                                            {option.action}
                                                        </span>
                                                        {option.shortcut && (
                                                            <kbd className={styles.shortcut} data-hotkey="" aria-hidden>
                                                                {option.shortcut}
                                                            </kbd>
                                                        )}
                                                    </>
                                                ) : (
                                                    <>
                                                        {current.has(option.id) && (
                                                            <Check
                                                                className={styles.current}
                                                                aria-label={m.desktop_settings_extra_current()}
                                                            />
                                                        )}
                                                        {option.shortcut && (
                                                            <kbd className={styles.shortcut} data-hotkey="" aria-hidden>
                                                                {option.shortcut}
                                                            </kbd>
                                                        )}
                                                        {option.action}
                                                    </>
                                                )}
                                            </>
                                        ) : undefined
                                    }
                                />
                            )}
                        </Collection>
                    </ListBoxSection>
                )}
            </ListBox>
        </Autocomplete>
    );
}

/**
 * A searchable list that opens beside an element to choose one option, with no trigger of its own: a command opens it, so render it only while it is open.
 * Typing filters, the arrows move, `Enter` picks the highlighted row or else the first, `Esc` closes. Focus goes to the search field and,
 * when the popover closes, back to the element that had it (react-aria's focus scope does that). When that element is gone by then, say a
 * card that moved to another column, nothing has focus and the owner has to put it somewhere.
 * The popover is a modal layer for the hotkey dispatcher (`data-modal-clickout-layer`), so no command of the page behind it runs while it is open.
 */
export function PickerPopover({
    anchor,
    options,
    selectedIds = [],
    highlightSelected,
    'aria-label': ariaLabel,
    placeholder,
    empty,
    loading,
    listClassName,
    filter,
    onScrollNearEnd,
    onQueryChange,
    footer,
    content,
    placement,
    width,
    popoverClassName,
    onPick,
    onClose,
}: PickerPopoverProps) {
    const fallback = useRef<HTMLSpanElement>(null);
    const anchorRef = useMemo(() => (anchor ? { current: anchor } : fallback), [anchor]);
    // The popover closes on the first pick, and another that is on its way finds it closed.
    const picked = useRef(false);

    const pick = (id: string) => {
        if (picked.current) return;

        picked.current = true;
        onPick(id);
        onClose();
    };

    return (
        <>
            {!anchor && <span ref={fallback} className={styles.fallbackAnchor} aria-hidden />}
            <Popover
                triggerRef={anchorRef}
                isOpen
                onOpenChange={isOpen => {
                    if (!isOpen) onClose();
                }}
                placement={placement ?? (anchor ? 'bottom start' : 'bottom')}
                width={width}
                className={cn(styles.popover, popoverClassName)}
                data-picker-popover=""
            >
                {content ?? (
                    <>
                        <PickerList
                            options={options}
                            selectedIds={selectedIds}
                            highlightSelected={highlightSelected}
                            aria-label={ariaLabel}
                            placeholder={placeholder}
                            empty={empty}
                            loading={loading}
                            listClassName={listClassName}
                            filter={filter}
                            onScrollNearEnd={onScrollNearEnd}
                            onQueryChange={onQueryChange}
                            onPick={pick}
                        />
                        {footer}
                    </>
                )}
            </Popover>
        </>
    );
}
