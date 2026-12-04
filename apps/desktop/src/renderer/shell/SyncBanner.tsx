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

    const { requests, unavailableWatches } = root.communication;
    const delayed = requests.length > 0 || unavailableWatches > 0;
    if (!root.bannerVisible && !delayed && !root.communicationRecovered) return null;

    const details = [
        requests.length > 0 &&
            `${requests.length} request(s) waiting at least 10 seconds: ${requests.map(request => `${request.method} ${request.kind}`).join(', ')}`,
        unavailableWatches > 0 && `${unavailableWatches} file watch(es) unavailable`,
    ]
        .filter(Boolean)
        .join('; ');

    return (
        <div
            className={styles.banner}
            role="status"
            title={details || undefined}
            data-communication={delayed ? 'delayed' : root.communicationRecovered ? 'cleared' : undefined}
        >
            {(root.bannerVisible || delayed) && <Spinner size="xs" />}
            {root.bannerVisible
                ? "Can't reach the daemon. Retrying…"
                : delayed
                  ? `${unavailableWatches ? 'File updates unavailable. ' : ''}${requests.length ? `${requests.length} request${requests.length === 1 ? '' : 's'} waiting over 10 seconds. Check results before retrying` : 'Check the connection'}`
                  : 'Connection warnings cleared'}
        </div>
    );
}
