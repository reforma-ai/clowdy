import { CopyButton } from '@clowdy/components/CopyButton';
import { Text } from '@clowdy/components/Text';

import styles from './CopyField.module.css';

export interface CopyFieldProps {
    /** What the field holds, and what a press of its button copies. */
    value: string;
    /** Names the field, and the copy button: `Fingerprint`. */
    label: string;
}

/** A line of text the person copies whole, in the code face: a command to run, a fingerprint to compare. A long value wraps anywhere instead of leaving the card. */
export function CopyField({ value, label }: CopyFieldProps) {
    return (
        <div className={styles.field} role="group" aria-label={label}>
            <Text as="code" variant="code" className={styles.value} select="all">
                {value}
            </Text>
            <CopyButton
                value={value}
                variant="filling"
                color="secondary"
                size="xs"
                aria-label={`Copy ${label.toLowerCase()}`}
                tooltip={`Copy ${label.toLowerCase()}`}
            />
        </div>
    );
}
