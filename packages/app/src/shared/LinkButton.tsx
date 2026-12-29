import { Button, type ButtonProps } from '@clowdy/components/Button';
import { ArrowUpRight } from '@clowdy/icons/14';

import type { ReactNode } from 'react';

export interface LinkButtonProps extends Omit<ButtonProps, 'variant' | 'color' | 'iconOnly' | 'children'> {
    /** The site's logo when it has one, else the arrow. */
    icon?: ReactNode;
    children: ReactNode;
}

/** A button of Settings that opens a page in the browser: no plate until hover, and an icon that says it leaves the app. An action inside the app is a filled `Button`. */
export function LinkButton({ icon = <ArrowUpRight aria-hidden="true" />, children, ...props }: LinkButtonProps) {
    return (
        <Button
            size="sm"
            {...(props.href !== undefined && { target: '_blank', rel: 'noreferrer' })}
            {...props}
            variant="filling"
            color="secondary"
        >
            {icon}
            {children}
        </Button>
    );
}
