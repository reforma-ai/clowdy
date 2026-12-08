import { cn } from '@clowdy/lib';
import { useRef } from 'react';
import { Button } from 'react-aria-components';

import styles from './ListBox.module.css';
import { renderListRowItemContent } from './listRowItemContent';
import { useListHoverHighlight } from './useListHoverHighlight';

import type { HTMLAttributes, Ref } from 'react';
import type { ButtonProps } from 'react-aria-components';
import type { ListBoxItemSlots, ListBoxSize } from './ListBox';

/** One row layout and hover plate for a list and its actions. Nested lists use `interactive={false}`. */
export function ListGroup({
    className,
    size = 'sm',
    ...props
}: HTMLAttributes<HTMLDivElement> & { size?: ListBoxSize }) {
    const ref = useRef<HTMLDivElement>(null);
    useListHoverHighlight(ref, true);
    return <div ref={ref} className={cn(styles.list, className)} data-size={size} data-interactive {...props} />;
}

/** A button alongside list options, sharing their geometry without becoming a selectable option. */
export function ListAction({
    text,
    icon,
    description,
    startAffix,
    endAffix,
    stacked,
    className,
    ref,
    ...props
}: Omit<ButtonProps, 'children' | 'className'> &
    ListBoxItemSlots & { text: string; className?: string; ref?: Ref<HTMLButtonElement> }) {
    return (
        <Button
            ref={ref}
            className={cn(styles.item, styles.action, stacked && styles.itemStacked, className)}
            {...props}
        >
            {renderListRowItemContent(undefined, { textValue: text, icon, description, startAffix, endAffix, stacked })}
        </Button>
    );
}
