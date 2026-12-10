import { MarkdownEditor, type MarkdownEditorProps } from '@clowdy/components/MarkdownEditor';
import { cn } from '@clowdy/lib';

import styles from './MarkdownPlate.module.css';

import type { ReactNode } from 'react';

export interface MarkdownPlateProps extends MarkdownEditorProps {
    /** Stops growing at a height and scrolls inside: for a field that sits above other things and can hold a lot, like a comment being written. */
    isBounded?: boolean;
    /** Inside the plate under the text, at its end: the buttons that act on what is written (a comment's Send). */
    footer?: ReactNode;
}

/**
 * The Markdown editor as a field of the detail panel: a bordered plate with a subtle fill whose height follows the text and whose edge turns primary while the
 * editor has focus, with the editor's floating-surface toolbar always on top. The editor itself is the design system's, laid out for a panel through its own custom properties.
 */
export function MarkdownPlate({ isBounded, footer, className, ...props }: MarkdownPlateProps) {
    return (
        <div className={styles.plate} data-bounded={isBounded || undefined}>
            <MarkdownEditor toolbar="compact" {...props} className={cn(styles.editor, className)} />
            {footer && <div className={styles.footer}>{footer}</div>}
        </div>
    );
}
