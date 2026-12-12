import { Alert, AlertDescription, AlertIcon, AlertTitle } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { AttentionCircle, AttentionTriangle } from '@clowdy/icons/14';

import { CopyField } from './CopyField';
import { Elapsed } from './Elapsed';
import styles from './EnvironmentNotice.module.css';
import { failureAdvice, fingerprintCommand } from './remoteView';

import type { RemoteEnvironment, RemoteStatus } from '../../../shared/remote';

export interface EnvironmentNoticeProps {
    environment: RemoteEnvironment;
    status: RemoteStatus;
    /** An action of the main process is running: its buttons wait. */
    isBusy: boolean;
    onTrust: (fingerprint: string) => void;
    onCancel: () => void;
}

/**
 * What the person needs to know about an environment beyond its badge: the host key to compare before the first connection, why a connection failed and what to do next, how
 * long a lost one has been down. Nothing for an environment that is idle, connecting or connected, which the badge says.
 */
export function EnvironmentNotice({ environment, status, isBusy, onTrust, onCancel }: EnvironmentNoticeProps) {
    switch (status.state) {
        case 'needs-trust':
            return (
                <div className={styles.notice} data-notice="needs-trust">
                    <Alert color="warning">
                        <AlertIcon>
                            <AttentionCircle />
                        </AlertIcon>
                        <AlertTitle>Trust this server?</AlertTitle>
                        <AlertDescription>
                            This is the first time Clowdy connects to {environment.host}. Compare the fingerprint below
                            with the one the server shows, and trust it only if they match. Clowdy remembers the key,
                            and refuses to connect if it ever changes.
                        </AlertDescription>
                    </Alert>
                    <dl className={styles.facts}>
                        <dt>Host</dt>
                        <dd>{environment.host}</dd>
                        <dt>Key type</dt>
                        <dd>{status.keyType}</dd>
                    </dl>
                    <CopyField label="Fingerprint" value={status.fingerprint} />
                    <Text variant="sm" color="secondary">
                        To see the server&apos;s own fingerprint, run this on the server
                    </Text>
                    <CopyField label="Command" value={fingerprintCommand(status.keyType)} />
                    <div className={styles.buttons}>
                        <Button
                            variant="filled"
                            color="contrast"
                            size="sm"
                            isPending={isBusy}
                            onPress={() => onTrust(status.fingerprint)}
                        >
                            Trust and connect
                        </Button>
                        <Button variant="filling" color="secondary" size="sm" isDisabled={isBusy} onPress={onCancel}>
                            Cancel
                        </Button>
                    </div>
                </div>
            );
        case 'reconnecting':
            return (
                <div className={styles.notice} data-notice="reconnecting">
                    <Alert color="warning" role="status">
                        <AlertIcon>
                            <AttentionCircle />
                        </AlertIcon>
                        <AlertTitle>
                            Reconnecting for <Elapsed since={status.since} />
                        </AlertTitle>
                        <AlertDescription>{status.reason}</AlertDescription>
                    </Alert>
                </div>
            );
        case 'failed': {
            const advice = failureAdvice(status.failure, environment);

            return (
                <div className={styles.notice} data-notice={status.failure}>
                    <Alert color="danger">
                        <AlertIcon>
                            {status.failure === 'host-key-changed' ? <AttentionTriangle /> : <AttentionCircle />}
                        </AlertIcon>
                        <AlertTitle>{advice.title}</AlertTitle>
                        <AlertDescription>{advice.body}</AlertDescription>
                    </Alert>
                    {advice.command && <CopyField label="Command" value={advice.command} />}
                    {status.message && (
                        <Text variant="sm" color="secondary" className={styles.detail}>
                            {status.message}
                        </Text>
                    )}
                </div>
            );
        }
        case 'connected':
            return (
                <div className={styles.notice} data-notice="connected">
                    {status.notice && (
                        <Alert color="warning" role="status">
                            <AlertIcon>
                                <AttentionCircle />
                            </AlertIcon>
                            <AlertTitle>The server restarted</AlertTitle>
                            <AlertDescription>{status.notice}</AlertDescription>
                        </Alert>
                    )}
                    <Text variant="sm" color="secondary">
                        {`Clowdy server ${status.serverVersion}`}
                    </Text>
                </div>
            );
        default:
            return null;
    }
}
