import { Spinner } from '@clowdy/components/Spinner';
import * as m from '@clowdy/i18n/messages';

import { useRootStore } from '../stores';
import styles from './SyncBanner.module.css';

/**
 * The one sign that the daemon is out of reach. It appears after a few seconds of failure and is absent otherwise.
 */
export function SyncBanner() {
    const root = useRootStore();

    if (!root.bannerVisible) return null;

    return (
        <div className={styles.banner} role="status">
            <Spinner size="xs" />
            {m.desktop_retrying()}
        </div>
    );
}
