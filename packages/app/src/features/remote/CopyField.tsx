import { CopyButton } from '@clowdy/components/CopyButton';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';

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
                size="sm"
                aria-label={m.desktop_connections_copy_v0({ v0: label.toLowerCase() })}
                tooltip={m.desktop_connections_copy_v0({ v0: label.toLowerCase() })}
            />
        </div>
    );
}

/** The place of a `CopyField` whose value is still being made: the same box, with what is going on in it. */
export function PendingCopyField({ label, status }: { label: string; status: string }) {
    return (
        <div className={styles.field} role="group" aria-label={label} aria-busy="true">
            <Spinner size="xs" aria-hidden="true" />
            <Text variant="code" color="secondary" className={styles.value} role="status">
                {status}
            </Text>
        </div>
    );
}
