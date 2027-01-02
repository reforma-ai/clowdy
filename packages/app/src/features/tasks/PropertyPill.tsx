import { Button } from '@clowdy/components/Button';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';

import styles from './PropertyPill.module.css';

import type { ButtonColor } from '@clowdy/components/Button';
import type { ReactNode, Ref } from 'react';

export interface PropertyPillProps {
    ref?: Ref<HTMLButtonElement | HTMLAnchorElement | null>;
    /** The property's name: the tooltip, and the start of the name a screen reader hears (`Status, In progress`). */
    name: string;
    /** What the pill says: the value, or the property's name in the muted tone when it has none. */
    text: string;
    /** What a screen reader hears after the name when it is not the text: `Unassigned` for a pill that says "Assignee". */
    spoken?: string;
    icon?: ReactNode;
    /** The icon is wider than one glyph: a pill folded to its icon keeps the room for it. */
    hasWideIcon?: boolean;
    /** The property has no value: the text and the icon are muted. */
    isEmpty?: boolean;
    /** A tone for a value that asks for attention (an open dependency). */
    color?: ButtonColor;
    /** The pill only shows the value: it is not a button. */
    isStatic?: boolean;
    /** Opens the control. A pill that is a menu's trigger leaves it out and takes the menu's press. */
    onPress?: () => void;
    isDisabled?: boolean;
    disabledReason?: ReactNode;
    isPending?: boolean;
    /** The pill keeps its text when the row is too narrow for the others' (the status): see `PropertyPills`. */
    keepsText?: boolean;
    /** Renders without a pill border or pill width cap (used above the task title for Parent). */
    isBorderless?: boolean;
}

/**
 * One property of a task under its title, as a small bordered pill: the value with its icon, which opens the control that changes it. The row of them (`PropertyPills`) takes the
 * place of a label column, so the property's name is the tooltip and part of the accessible name. A static pill is the same shape and only shows the value.
 */
export function PropertyPill({
    ref,
    name,
    text,
    spoken,
    icon,
    hasWideIcon,
    isEmpty = false,
    color,
    isStatic = false,
    onPress,
    isDisabled,
    disabledReason,
    isPending,
    keepsText,
    isBorderless = false,
}: PropertyPillProps) {
    const label = `${name}, ${spoken ?? text}`;
    const content = (
        <>
            {icon && (
                <span aria-hidden className={styles.icon}>
                    {icon}
                </span>
            )}
            <span className={styles.text}>{text}</span>
        </>
    );

    if (isStatic)
        return (
            <Tooltip content={name}>
                {/* As a static chip: the tooltip makes it focusable, and `img` keeps the label as its name. */}
                <span
                    role="img"
                    aria-label={label}
                    className={styles.static}
                    data-empty={isEmpty || undefined}
                    data-wide-icon={hasWideIcon || undefined}
                    data-keeps-text={keepsText || undefined}
                    data-borderless={isBorderless || undefined}
                >
                    {content}
                </span>
            </Tooltip>
        );

    return (
        <Button
            ref={ref}
            variant={isBorderless ? 'filling' : 'bordered'}
            size="sm"
            rounded={!isBorderless}
            truncate
            color={color}
            className={styles.pill}
            data-empty={isEmpty || undefined}
            data-wide-icon={hasWideIcon || undefined}
            data-keeps-text={keepsText || undefined}
            data-borderless={isBorderless || undefined}
            aria-label={label}
            tooltip={name}
            isDisabled={isDisabled}
            disabledReason={disabledReason}
            isPending={isPending}
            onPress={onPress}
        >
            {content}
        </Button>
    );
}

/**
 * The task's properties side by side, wrapping onto a second line when they do not fit. A row with little room folds pills to their icon, which keeps the tooltip and
 * the name a screen reader hears: under 40rem the pills that only say their property's name, under 24rem every pill but the one that `keepsText`.
 */
export function PropertyPills({ children }: { children: ReactNode }) {
    return (
        <div role="group" aria-label={m.desktop_workspace_properties()} className={styles.row}>
            {children}
        </div>
    );
}
