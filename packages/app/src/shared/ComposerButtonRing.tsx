import { Spinner } from '@clowdy/components/Spinner';

import styles from './ComposerButtonRing.module.css';

export function ComposerButtonRing() {
    return <Spinner size="unset" className={styles.ring} aria-hidden />;
}
