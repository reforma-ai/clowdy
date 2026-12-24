import { cn, mergeRefs } from '@clowdy/lib';
import { useLayoutEffect, useRef, useState } from 'react';
import {
    Header as AriaHeader,
    Menu as AriaMenu,
    MenuItem as AriaMenuItem,
    type MenuItemProps as AriaMenuItemProps,
    type MenuProps as AriaMenuProps,
    MenuSection as AriaMenuSection,
    type MenuSectionProps as AriaMenuSectionProps,
    Separator as AriaSeparator,
    type SeparatorProps as AriaSeparatorProps,
    MenuTrigger,
    SubmenuTrigger,
} from 'react-aria-components';

import { Tooltip } from '../Tooltip';
import { type OverlayWidth, resolveOverlayWidth } from '../utils/resolveOverlayWidth';
import styles from './ListBox.module.css';
import { renderListRowItemContent } from './listRowItemContent';
import { useListHoverHighlight } from './useListHoverHighlight';
import { useScrollActiveListItem } from './useScrollActiveListItem';

import type { CSSProperties, HTMLAttributes, ReactNode, Ref } from 'react';

export type {
    Key,
    MenuTriggerProps,
    SubmenuTriggerProps,
} from 'react-aria-components';
export { MenuTrigger, SubmenuTrigger };

export type MenuSize = 'sm' | 'md' | 'lg';
export type MenuSelectionAppearance = 'row' | 'control';

export interface MenuProps<T extends object = object> extends Omit<AriaMenuProps<T>, 'className' | 'style'> {
    className?: string;
    size?: MenuSize;
    interactive?: boolean;
    /** Show selected state by filling the row (`row`, default) or keep rows unshaded and hoverable when an end control (such as `SwitchIndicator`) carries selection (`control`). */
    selectionAppearance?: MenuSelectionAppearance;
    style?: CSSProperties;
    width?: OverlayWidth;
}

export interface MenuItemSlots {
    icon?: ReactNode;
    description?: ReactNode;
    startAffix?: ReactNode;
    endAffix?: ReactNode;
    stacked?: boolean;
}

export type MenuItemProps<T extends object = object> = Omit<AriaMenuItemProps<T>, 'className'> &
    MenuItemSlots & {
        className?: string;
        text?: string;
        /** Native tooltip on the row, including on disabled items. */
        title?: string;
        isDanger?: boolean;
        /** Keep the action text visible while its end affix truncates. */
        preserveLabel?: boolean;
    };

/** Command / action list (RAC **Menu**). For picker content in a popover, wrap **`ListBox`** in **`PopoverScroll`**. */
export function Menu<T extends object>({
    className,
    size = 'sm',
    selectionMode = 'none',
    selectionAppearance = 'row',
    interactive = true,
    style: styleProp,
    width,
    ...props
}: MenuProps<T>) {
    const listRef = useRef<HTMLDivElement>(null);

    useListHoverHighlight(listRef, interactive);

    const widthStyle = resolveOverlayWidth(width);

    const style = widthStyle != null || styleProp != null ? { ...styleProp, ...widthStyle } : undefined;

    return (
        <AriaMenu
            className={cn(styles.list, styles.menuList, className)}
            style={style}
            selectionMode={selectionMode}
            data-size={size}
            data-interactive={interactive || undefined}
            data-selection-appearance={selectionAppearance === 'control' ? 'control' : undefined}
            {...props}
            ref={listRef}
        />
    );
}

export function MenuItem<T extends object>({
    startAffix,
    icon,
    text,
    description,
    endAffix,
    stacked,
    children,
    className,
    title,
    isDanger,
    preserveLabel,
    render,
    ref,
    ...props
}: MenuItemProps<T> & { ref?: Ref<HTMLDivElement> }) {
    const itemRef = useRef<HTMLDivElement>(null);
    const textValue = text || props.textValue || (typeof children === 'string' ? children : undefined);
    const [descriptionTruncated, setDescriptionTruncated] = useState(false);

    const scrollRef = useScrollActiveListItem(itemRef);

    useLayoutEffect(() => {
        if (typeof description !== 'string' || description.length === 0) {
            return;
        }

        const node = itemRef.current?.querySelector(`.${CSS.escape(styles.itemDescription)}`);

        if (!(node instanceof HTMLElement)) {
            return;
        }

        const update = () => {
            const truncated = node.scrollWidth > node.clientWidth + 1;

            setDescriptionTruncated(current => (current === truncated ? current : truncated));
        };

        const frame = requestAnimationFrame(update);
        const observer = new ResizeObserver(update);

        observer.observe(node);

        return () => {
            cancelAnimationFrame(frame);
            observer.disconnect();
        };
    }, [description]);

    const item = (
        <AriaMenuItem
            ref={mergeRefs(scrollRef, ref)}
            className={cn(styles.item, stacked && styles.itemStacked, isDanger && styles.itemDanger, className)}
            textValue={textValue}
            data-preserve-label={preserveLabel || undefined}
            render={
                title === undefined
                    ? render
                    : (domProps, state) => {
                          if (render) return render({ ...domProps, title }, state);
                          return 'href' in domProps ? (
                              <a {...domProps} title={title} />
                          ) : (
                              <div {...domProps} title={title} />
                          );
                      }
            }
            {...props}
        >
            {renderListRowItemContent(children, {
                icon,
                description,
                startAffix,
                endAffix,
                stacked,
                textValue,
            })}
        </AriaMenuItem>
    );

    if (typeof description !== 'string' || description.length === 0) {
        return item;
    }

    return (
        <Tooltip content={description} placement="right" isDisabled={!descriptionTruncated}>
            {item}
        </Tooltip>
    );
}

export function MenuSeparator({ className, ...props }: Omit<AriaSeparatorProps, 'className'> & { className?: string }) {
    return <AriaSeparator className={cn(styles.menuSeparator, className)} {...props} />;
}

export function MenuHeader({ className, sticky, ...props }: HTMLAttributes<HTMLElement> & { sticky?: boolean }) {
    return <AriaHeader className={cn(styles.sectionHeader, className)} {...props} data-sticky={sticky || undefined} />;
}

export function MenuSection<T extends object>({
    className,
    ...props
}: Omit<AriaMenuSectionProps<T>, 'className'> & { className?: string }) {
    return <AriaMenuSection className={cn(styles.section, className)} {...props} />;
}

Menu.displayName = 'Menu';
MenuItem.displayName = 'MenuItem';
MenuSeparator.displayName = 'MenuSeparator';
MenuHeader.displayName = 'MenuHeader';
MenuSection.displayName = 'MenuSection';
