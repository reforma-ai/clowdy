import { cn } from '@clowdy/lib';
import { createContext, use, useMemo } from 'react';

import { Input } from '../Input';
import styles from './ControlGroup.module.css';

import type { CSSProperties, HTMLAttributes } from 'react';
import type { InputProps, InputSize, InputVariant } from '../Input';

export type ControlGroupSize = InputSize;
export type ControlGroupVariant = Extract<InputVariant, 'filled' | 'bordered' | 'transparent'>;

interface ControlGroupContextValue {
    size: ControlGroupSize;
    variant: ControlGroupVariant;
}

type ControlGroupStyle = CSSProperties & {
    '--clowdy-control-group-columns'?: string;
};

const ControlGroupContext = createContext<ControlGroupContextValue | null>(null);

export interface ControlGroupProps extends HTMLAttributes<HTMLDivElement> {
    size?: ControlGroupSize;
    variant?: ControlGroupVariant;
    /** The columns of the row: equal ones by default, or a count of equal ones. */
    columns?: number;
    /** The columns as a CSS `grid-template-columns` value, for fields that are not all of a width (`76px repeat(4, minmax(0, 1fr))`). */
    templateColumns?: string;
}

export type ControlGroupInputProps = InputProps & {
    size?: ControlGroupSize;
    variant?: ControlGroupVariant;
};

/**
 * Inputs joined into one control: they sit side by side with no space between them, and only the outer corners of the row are rounded, so a color's channels or a width and a
 * height read as one field. Put `ControlGroupInput`s in it; they take the size and the variant of the group.
 */
export function ControlGroup({
    size = 'sm',
    variant = 'filled',
    columns,
    templateColumns,
    className,
    style,
    children,
    ...props
}: ControlGroupProps) {
    const contextValue = useMemo(() => ({ size, variant }), [size, variant]);
    const groupStyle = useMemo<ControlGroupStyle>(
        () => ({
            ...style,
            '--clowdy-control-group-columns':
                templateColumns ?? (columns ? `repeat(${columns}, minmax(0, 1fr))` : undefined),
        }),
        [columns, style, templateColumns]
    );

    return (
        <ControlGroupContext value={contextValue}>
            <div
                {...props}
                className={cn(styles.group, className)}
                style={groupStyle}
                data-size={size}
                data-variant={variant}
            >
                {children}
            </div>
        </ControlGroupContext>
    );
}

/** An `Input` of a `ControlGroup`: the group's size and variant, and the corners of the place it has in the row. */
export function ControlGroupInput({ className, size, variant, ...props }: ControlGroupInputProps) {
    const context = use(ControlGroupContext);

    return (
        <Input
            {...props}
            className={cn(styles.control, className)}
            size={size ?? context?.size ?? 'sm'}
            variant={variant ?? context?.variant ?? 'filled'}
        />
    );
}

ControlGroup.displayName = 'ControlGroup';
ControlGroupInput.displayName = 'ControlGroupInput';
