import { MarkdownEditor, type MarkdownEditorProps } from '@clowdy/components/MarkdownEditor';
import { cn } from '@clowdy/lib';

import styles from './MarkdownPlate.module.css';

import type { ReactNode } from 'react';

export interface MarkdownPlateProps extends MarkdownEditorProps {
    /** `plate` draws a bordered card with padding; `inline` removes the chrome so the text sits directly on the panel canvas. */
    variant?: 'plate' | 'inline';
    /** Stops growing at a height and scrolls inside: for a field that sits above other things and can hold a lot, like a comment being written. */
    isBounded?: boolean;
    /** Inside the plate under the text, at its end: the buttons that act on what is written (a comment's Send). */
    footer?: ReactNode;
}

/**
 * The Markdown editor as a field of the detail panel: either a bordered plate with a subtle fill or a borderless inline canvas whose height follows the text.
 * The editor itself is the design system's, laid out for a panel through its own custom properties.
 */
export function MarkdownPlate({ variant = 'plate', isBounded, footer, className, ...props }: MarkdownPlateProps) {
    return (
        <div className={styles.plate} data-variant={variant} data-bounded={isBounded || undefined}>
            <MarkdownEditor toolbar="compact" {...props} className={cn(styles.editor, className)} />
            {footer && <div className={styles.footer}>{footer}</div>}
        </div>
    );
}
