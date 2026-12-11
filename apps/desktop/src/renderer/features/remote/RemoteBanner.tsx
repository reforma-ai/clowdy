import { Button } from '@clowdy/components/Button';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { AttentionCircle } from '@clowdy/icons/14';

import { useRootStore } from '../../stores';
import { Elapsed } from './Elapsed';
import styles from './RemoteBanner.module.css';
import { remoteEnvironments } from './remoteStore';
import { failureAdvice } from './remoteView';

/**
 * A thin strip under the title band while the window's connection to its remote environment needs a word: what the window shows stays as it was, and the strip says why it is not
 * current. While the main process retries it names how long that has been and gives its own reason, which says whether the runs in progress were interrupted; once it has given up it
 * says what failed; when the connection came back after the server restarted it says what the restart interrupted, until it is closed. It takes a line of the window and covers
 * nothing, and it is not there while all is well or while the window works on this computer.
 */
export function RemoteBanner() {
    const root = useRootStore();
    const environment = remoteEnvironments.active;
    const { status, notice } = remoteEnvironments;

    if (remoteEnvironments.enrolled) {
        if (!remoteEnvironments.interrupted) return null;
        const detail =
            status.state === 'failed' ? status.message : status.state === 'reconnecting' ? status.reason : '';
        return (
            <div className={styles.banner} role="status" data-state={status.state}>
                <AttentionCircle aria-hidden="true" />
                <Text variant="sm" className={styles.text}>
                    {`${remoteEnvironments.environmentName}: ${detail}`}
                </Text>
                <Button variant="inline" size="xs" onPress={() => root.ui.openSettings('machines')}>
                    Open machines
                </Button>
            </div>
        );
    }
    if (!environment) return null;

    if (status.state === 'reconnecting')
        return (
            <div className={styles.banner} role="status" data-state="reconnecting">
                <Spinner size="xs" />
                <Text variant="sm" className={styles.text}>
                    <Text variant="sm" weight="medium">
                        {`Reconnecting to ${environment.name} for `}
                        <Elapsed since={status.since} />
                    </Text>{' '}
                    <Text variant="sm" color="secondary">
                        {status.reason}
                    </Text>
                </Text>
                <Button variant="inline" size="xs" onPress={() => root.ui.openSettings('machines')}>
                    Open environments
                </Button>
            </div>
        );

    if (status.state === 'failed')
        return (
            <div className={styles.banner} role="status" data-state="failed">
                <AttentionCircle aria-hidden="true" />
                <Text variant="sm" weight="medium" className={styles.text}>
                    {`${environment.name}: ${failureAdvice(status.failure, environment).title}`}
                </Text>
                <Button variant="inline" size="xs" onPress={() => root.ui.openSettings('machines')}>
                    Open environments
                </Button>
            </div>
        );

    if (notice)
        return (
            <div className={styles.banner} role="status" data-state="notice">
                <AttentionCircle aria-hidden="true" />
                <Text variant="sm" className={styles.text}>
                    <Text variant="sm" weight="medium">
                        {`${environment.name} restarted`}
                    </Text>{' '}
                    <Text variant="sm" color="secondary">
                        {notice}
                    </Text>
                </Text>
                <Button variant="inline" size="xs" onPress={() => remoteEnvironments.dismissNotice()}>
                    Dismiss
                </Button>
            </div>
        );

    return null;
}
