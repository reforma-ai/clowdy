import { Check, CheckSmall, CheckXsmall, MixedCheck, MixedCheckSmall, MixedCheckXsmalll } from '@clowdy/icons/12';
import { cn } from '@clowdy/lib';
import { Checkbox as RACCheckbox, type CheckboxProps as RACCheckboxProps } from 'react-aria-components';

import styles from './Checkbox.module.css';

import type { ReactNode } from 'react';

export type CheckboxSize = 'xs' | 'sm' | 'md' | 'lg';
export type CheckboxColor = 'primary' | 'contrast';

const CHECK_ICON: Record<CheckboxSize, ReactNode> = {
    xs: <CheckXsmall />,
    sm: <CheckXsmall />,
    md: <CheckSmall />,
    lg: <Check />,
};

const MIXED_ICON: Record<CheckboxSize, ReactNode> = {
    xs: <MixedCheckXsmalll />,
    sm: <MixedCheckXsmalll />,
    md: <MixedCheckSmall />,
    lg: <MixedCheck />,
};

export interface CheckboxProps extends Omit<RACCheckboxProps, 'className' | 'children'> {
    size?: CheckboxSize;
    /** The fill of the ticked box. `contrast` is the neutral ink, for a list of ticks that should stay quiet. */
    color?: CheckboxColor;
    className?: RACCheckboxProps['className'];
    children?: ReactNode;
}

export function Checkbox({ size = 'md', color = 'primary', className, children, ...props }: CheckboxProps) {
    return (
        <RACCheckbox
            {...props}
            className={renderProps =>
                cn(styles.root, typeof className === 'function' ? className(renderProps) : className)
            }
            data-size={size}
            data-color={color}
        >
            {renderProps => (
                <>
                    <span className={styles.box} aria-hidden>
                        <span
                            className={styles.icon}
                            data-visible={(renderProps.isSelected && !renderProps.isIndeterminate) || undefined}
                        >
                            {CHECK_ICON[size]}
                        </span>
                        <span className={styles.icon} data-visible={renderProps.isIndeterminate || undefined}>
                            {MIXED_ICON[size]}
                        </span>
                    </span>
                    {children != null ? <span className={styles.label}>{children}</span> : null}
                </>
            )}
        </RACCheckbox>
    );
}

Checkbox.displayName = 'Checkbox';
