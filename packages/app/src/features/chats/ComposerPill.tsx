import { Button } from '@clowdy/components/Button';
import { cn } from '@clowdy/lib';

import styles from './ComposerPill.module.css';

import type { ReactNode } from 'react';

export interface ComposerPillProps {
    /** What the pill says: the provider's mark and the model. */
    children: ReactNode;
    /** What a screen reader says of the pill: its kind and the label (`Model: Fable 5.2, Max`). */
    'aria-label': string;
    isDisabled?: boolean;
    className?: string;
    square?: boolean;
}

/**
 * A pill of the line under the message box that opens a menu or a popover: its words. It goes inside a `MenuTrigger`
 * or a `PopoverTrigger`, which keeps the button pressed while what it opens is there; the pressed pill keeps its plate, mutes its
 * label.
 */
export function ComposerPill({ children, className, square = false, ...props }: ComposerPillProps) {
    return (
        <Button
            size={square ? 'xs' : 'sm'}
            variant={square ? 'bordered' : 'filling'}
            rounded={!square}
            truncate
            className={cn(styles.pill, className)}
            {...props}
        >
            {children}
        </Button>
    );
}
