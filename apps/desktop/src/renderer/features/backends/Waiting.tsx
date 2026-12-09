import { Loader } from '@clowdy/components/Loader';
import { Text } from '@clowdy/components/Text';

import styles from './Backends.module.css';

/** What a page or a list shows until its first answer: the brand mark and a line of text. */
export function Waiting() {
    return (
        <span className={styles.waiting} role="status">
            <Loader size="xs" />
            <Text color="secondary">Loading…</Text>
        </span>
    );
}
