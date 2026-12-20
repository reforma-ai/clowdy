import { Check } from '@clowdy/icons/12';

import styles from './AskOptionMarker.module.css';

/**
 * Leading mark of an answer row. A pick-one question numbers its rows; a pick-several question
 * draws a checkbox that fills the badge it sits in, so the two never read alike.
 */
export function AskOptionMarker({ number, multiSelect }: { number: number; multiSelect?: boolean }) {
    if (!multiSelect) {
        return number;
    }

    return (
        <span className={styles.box}>
            <Check className={styles.check} />
        </span>
    );
}
