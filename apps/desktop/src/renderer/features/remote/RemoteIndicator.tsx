import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';

import { StatusDot } from '../../shared';
import { useRootStore } from '../../stores';
import { Elapsed } from './Elapsed';
import { EnrolledSelection } from './EnrolledSelection';
import styles from './RemoteIndicator.module.css';
import { remoteEnvironments } from './remoteStore';
import { addressOf, failureAdvice, statusView } from './remoteView';

import type { ReactNode } from 'react';
import type { RemoteEnvironment, RemoteStatus } from '../../../shared/remote';

/** What the tooltip says: the full status, with the address, how long a lost connection has been down and why, or what failed. */
function Details({ environment, status }: { environment: RemoteEnvironment; status: RemoteStatus }): ReactNode {
    switch (status.state) {
        case 'connected':
            return `Connected to ${addressOf(environment)}, Clowdy server ${status.serverVersion}${status.notice ? `. ${status.notice}` : ''}`;
        case 'reconnecting':
            return (
                <>
                    Reconnecting for <Elapsed since={status.since} />. {status.reason}
                </>
            );
        case 'failed':
            return failureAdvice(status.failure, environment).title;
        default:
            return `${statusView(status).label}, ${addressOf(environment)}`;
    }
}

/**
 * Which environment the window works on, always in the title band while it is not this computer, and quiet: a dot in the tone of the connection, the environment's name and the
 * word for its state. A press opens Settings > Machines, where the state is explained. It draws nothing while the window works on this computer's own daemon.
 */
export function RemoteIndicator() {
    const root = useRootStore();
    const environment = remoteEnvironments.active;

    if (remoteEnvironments.enrolled)
        return <EnrolledSelection compact onOpen={() => root.ui.openSettings('machines')} />;
    if (!environment) return null;

    const status = remoteEnvironments.status;
    const { label, tone } = statusView(status, environment);

    return (
        <Button
            variant="filling"
            size="sm"
            className={styles.indicator}
            tooltip={<Details environment={environment} status={status} />}
            tooltipPlacement="bottom"
            aria-label={`Working on ${environment.name}: ${label}`}
            data-tone={tone}
            onPress={() => root.ui.openSettings('machines')}
        >
            <StatusDot tone={tone} />
            <Text truncate className={styles.name}>
                {environment.name}
            </Text>
            <Text color="secondary" className={styles.state}>
                {label}
                {status.state === 'reconnecting' && (
                    <>
                        {' '}
                        <Elapsed since={status.since} />
                    </>
                )}
            </Text>
        </Button>
    );
}
