import { cn, mergeRefs, type SelectionInput, toSet } from '@clowdy/lib';
import { remPixels } from '@clowdy/lib/css-units';
import { useCallback, useMemo, useRef } from 'react';
import {
    GridList as AriaGridList,
    GridListHeader as AriaGridListHeader,
    GridListItem as AriaGridListItem,
    type GridListItemProps as AriaGridListItemProps,
    GridListSection as AriaGridListSection,
    type Key,
    ListLayout,
    type GridListProps as RACGridListProps,
    type GridListSectionProps as RACGridListSectionProps,
    Rect,
    Virtualizer,
} from 'react-aria-components';

import { useMergedRef } from '../hooks/useMergedRef';
import styles from './ListBox.module.css';
import { type ListRowItemSlotFields, renderListRowItemContent } from './listRowItemContent';
import { useListHoverHighlight } from './useListHoverHighlight';
import { useScrollActiveListItem } from './useScrollActiveListItem';

import type { HTMLAttributes, Ref } from 'react';
import type { ListLayoutOptions } from 'react-aria-components';
import type { ListBoxItemSlots, ListBoxSize } from './ListBox';

export type { GridListProps, GridListSectionProps } from 'react-aria-components';

export type GridListSize = ListBoxSize;

/** The rows of a virtualized list by size: their height and the gap between them, as the CSS of the size draws them, in px of the design (`remPixels`). */
const VIRTUAL_ROWS: Record<GridListSize, { rowSize: number; gap: number }> = {
    sm: { rowSize: 30, gap: 2 },
    md: { rowSize: 36, gap: 2 },
    lg: { rowSize: 56, gap: 2 },
};

/** How far past the view a virtualized list draws rows, in px, above and below alike. */
const OVERSCAN = 240;

/**
 * The list layout, drawing a few rows past both edges of the view. React Aria draws ahead only in the direction of a scroll, so without this the row a key moves to
 * next (`K` on the top row) would not be in the DOM until the list scrolled.
 */
class OverscanListLayout<T> extends ListLayout<T> {
    override getVisibleLayoutInfos(rect: Rect) {
        return super.getVisibleLayoutInfos(
            new Rect(rect.x, Math.max(0, rect.y - OVERSCAN), rect.width, rect.height + 2 * OVERSCAN)
        );
    }
}

/** How a virtualized list lays out its rows: every row is one height, `rowSize` px, the height of the list's size unless given. `padding` is the room above the first row and below the last. */
export type GridListVirtualOptions = Pick<ListLayoutOptions, 'rowSize' | 'gap' | 'padding'>;

/**
 * **General-purpose styled list/grid rows** — settings tables, inspectors, rows with trailing actions or **nested controls** (`keyboardNavigationBehavior="tab"`).
 * For ComboBox-/Select-shaped **option lists** (arrow navigation, picker overlays), prefer {@link ListBox}.
 */
export interface GridListComponentProps<T extends object = object> extends Omit<RACGridListProps<T>, 'selectedKeys'> {
    size?: GridListSize;
    selectedKeys?: SelectionInput<Key>;
    interactive?: boolean;
    /**
     * Draw only the rows in view (and a few around them), for a list of hundreds of rows of one height. The list is then its own scroll container: give it a height,
     * and leave `layout` at `stack`. A row the list does not draw is not in the DOM; the focused row is always drawn.
     */
    virtualized?: boolean | GridListVirtualOptions;
    ref?: Ref<HTMLDivElement>;
}

export type GridListItemProps<T extends object = object> = AriaGridListItemProps<T> &
    ListBoxItemSlots & {
        text?: string;
        isDanger?: boolean;
        /** Top-align the icon with the first line. Default rows stay centered. */
        align?: 'start';
        /** The description goes under the label, in a column, instead of at the row's end (as on `MenuItem`). */
        stacked?: boolean;
        /**
         * Scroll this row into view when it becomes selected. Off when a parent
         * pager already owns the scroll, so a preselected row cannot jump it.
         */
        scrollActive?: boolean;
        /**
         * A row that is a label, such as a group's heading: the pointer draws no hover plate under it. The keyboard focus still does, so the focus is seen.
         */
        plateless?: boolean | 'always';
        /** The row shows or hides rows of its own under it: a screen reader hears whether they are there. */
        expanded?: boolean;
    };

export function GridList<T extends object>({
    className,
    size = 'sm',
    selectionMode = 'none',
    selectedKeys,
    escapeKeyBehavior = 'none',
    interactive = true,
    keyboardNavigationBehavior = 'arrow',
    layout = 'stack',
    selectionBehavior,
    virtualized,
    ref,
    ...props
}: GridListComponentProps<T>) {
    const listRef = useRef<HTMLDivElement>(null);
    const mergedRef = useMergedRef(listRef, ref);
    // A set is passed on as it is: the selection React Aria hands to `onSelectionChange` carries the anchor of a Shift range, which a copy would lose.
    const selectedKeysSet = useMemo(
        () => (selectedKeys instanceof Set ? selectedKeys : toSet(selectedKeys)),
        [selectedKeys]
    );
    const virtual = virtualized
        ? {
              rowSize: remPixels(VIRTUAL_ROWS[size].rowSize),
              gap: remPixels(VIRTUAL_ROWS[size].gap),
              ...(virtualized === true ? {} : virtualized),
          }
        : undefined;
    const rowSize = virtual?.rowSize;
    const gap = virtual?.gap;
    const padding = virtual?.padding;
    // One object while the numbers hold, so the layout is not invalidated by a render of the list's owner.
    const layoutOptions = useMemo(
        () => (rowSize === undefined ? undefined : { rowSize, gap, padding }),
        [rowSize, gap, padding]
    );

    useListHoverHighlight(listRef, interactive);

    const list = (
        <AriaGridList
            className={cn(styles.list, className)}
            selectionMode={selectionMode}
            selectedKeys={selectedKeysSet}
            escapeKeyBehavior={escapeKeyBehavior}
            keyboardNavigationBehavior={keyboardNavigationBehavior}
            layout={layout}
            data-size={size}
            data-interactive={interactive || undefined}
            data-virtualized={layoutOptions ? '' : undefined}
            selectionBehavior={selectionBehavior}
            {...props}
            ref={mergedRef}
        />
    );

    return layoutOptions ? (
        <Virtualizer layout={OverscanListLayout} layoutOptions={layoutOptions}>
            {list}
        </Virtualizer>
    ) : (
        list
    );
}

export function GridListItem<T extends object>({
    startAffix,
    icon,
    text,
    description,
    endAffix,
    children,
    className,
    isDanger,
    align,
    stacked,
    scrollActive = true,
    plateless,
    expanded,
    ref,
    ...props
}: GridListItemProps<T> & { ref?: Ref<HTMLDivElement> }) {
    const itemRef = useRef<HTMLDivElement>(null);
    const textValue = text || props.textValue || (typeof children === 'string' ? children : undefined);

    const scrollRef = useScrollActiveListItem(itemRef, scrollActive);

    // React Aria passes no `aria-expanded` on to the row, and mounts the row itself after this component.
    const expandedRef = useCallback(
        (row: HTMLDivElement | null) => {
            if (expanded === undefined) row?.removeAttribute('aria-expanded');
            else row?.setAttribute('aria-expanded', String(expanded));
        },
        [expanded]
    );

    const slotFields: ListRowItemSlotFields = {
        icon,
        description,
        startAffix,
        endAffix,
        stacked,
        textValue,
    };

    return (
        <AriaGridListItem
            ref={mergeRefs(scrollRef, expandedRef, ref)}
            className={cn(styles.item, stacked && styles.itemStacked, isDanger && styles.itemDanger, className)}
            data-align={align}
            data-plateless={plateless === 'always' ? 'always' : plateless || undefined}
            textValue={textValue}
            {...props}
        >
            {renderListRowItemContent(children, slotFields)}
        </AriaGridListItem>
    );
}

export function GridListHeader({ className, sticky, ...props }: HTMLAttributes<HTMLDivElement> & { sticky?: boolean }) {
    return (
        <AriaGridListHeader
            className={cn(styles.sectionHeader, className)}
            data-sticky={sticky || undefined}
            {...props}
        />
    );
}

export function GridListSection<T extends object>({ className, ...props }: RACGridListSectionProps<T>) {
    return <AriaGridListSection className={cn(styles.section, className)} {...props} />;
}

GridList.displayName = 'GridList';
GridListItem.displayName = 'GridListItem';
GridListHeader.displayName = 'GridListHeader';
GridListSection.displayName = 'GridListSection';
