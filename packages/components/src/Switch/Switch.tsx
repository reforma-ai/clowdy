import { cn } from '@clowdy/lib';
import { Switch as RACSwitch, type SwitchProps as RACSwitchProps } from 'react-aria-components';

import { Show } from '../Show';
import { useSlotContextProps } from '../Slot';
import { Spinner } from '../Spinner';
import { Tooltip } from '../Tooltip';
import styles from './Switch.module.css';

import type { ReactNode } from 'react';

export type SwitchSize = 'sm' | 'md' | 'lg';

export interface SwitchProps extends Omit<RACSwitchProps, 'children'> {
    size?: SwitchSize;
    className?: string;
    children?: ReactNode;
    isPending?: boolean;
    /** Why the switch is off. Shown as a tooltip while `isDisabled`: a disabled switch takes no pointer or focus, so it sits in a focusable stand-in that does. */
    disabledReason?: ReactNode;
    tooltipPlacement?: 'top' | 'bottom' | 'left' | 'right';
}

export interface SwitchIndicatorProps {
    isSelected: boolean;
    size?: SwitchSize;
    isPending?: boolean;
    className?: string;
}

/** Presentational switch track/handle for rows (such as `MenuItem`) that manage checked state and keyboard focus on the row itself. */
export function SwitchIndicator({ isSelected, size = 'sm', isPending, className }: SwitchIndicatorProps) {
    return (
        <span
            className={cn(styles.root, className)}
            data-switch-indicator=""
            data-size={size}
            data-selected={isSelected || undefined}
            data-pending={isPending || undefined}
            aria-hidden="true"
        >
            <span className={styles.track}>
                <span className={styles.handle}>
                    <Show when={isPending}>
                        <Spinner size="inherit" className={styles.spinner} aria-hidden="true" />
                    </Show>
                </span>
            </span>
        </span>
    );
}

SwitchIndicator.displayName = 'SwitchIndicator';

export function Switch(props: SwitchProps) {
    const {
        size = 'md',
        className,
        children,
        isPending,
        isReadOnly,
        disabledReason,
        tooltipPlacement,
        ...switchProps
    } = useSlotContextProps(props);

    const racSwitch = (
        <RACSwitch
            {...switchProps}
            className={cn(styles.root, className)}
            data-size={size}
            data-pending={isPending || undefined}
            isReadOnly={isReadOnly || isPending}
            aria-busy={isPending || undefined}
        >
            <span className={styles.track}>
                <span className={styles.handle}>
                    <Show when={isPending}>
                        <Spinner size="inherit" className={styles.spinner} aria-hidden="true" />
                    </Show>
                </span>
            </span>

            {children}
        </RACSwitch>
    );

    if (switchProps.isDisabled && disabledReason != null) {
        return (
            <Tooltip content={disabledReason} placement={tooltipPlacement}>
                <span
                    className={styles.unavailable}
                    role="switch"
                    aria-checked={Boolean(switchProps.isSelected ?? switchProps.defaultSelected)}
                    aria-disabled="true"
                    aria-label={switchProps['aria-label'] ?? (typeof children === 'string' ? children : undefined)}
                    tabIndex={switchProps.excludeFromTabOrder ? -1 : 0}
                >
                    <span aria-hidden="true">{racSwitch}</span>
                </span>
            </Tooltip>
        );
    }

    return racSwitch;
}

Switch.displayName = 'Switch';
