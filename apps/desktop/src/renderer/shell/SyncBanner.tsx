import { Spinner } from '@clowdy/components/Spinner';

import { remoteEnvironments } from '../features/remote/remoteStore';
import { useRootStore } from '../stores';
import styles from './SyncBanner.module.css';

/**
 * The one sign that the daemon is out of reach. It appears after a few seconds of failure and is absent otherwise, and while a remote environment's own banner says so (`RemoteBanner`),
 * which knows the reason.
 */
export function SyncBanner() {
    const root = useRootStore();

    if (remoteEnvironments.interrupted) return null;

    if (!root.bannerVisible) return null;

    return (
        <div className={styles.banner} role="status">
            <Spinner size="xs" />
            Can't reach the daemon. Retrying…
        </div>
    );
}
