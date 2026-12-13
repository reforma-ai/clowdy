import { Alert, AlertDescription, AlertIcon, AlertTitle } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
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
                    <div className={styles.fieldGroup}>
                        <Text variant="xs" weight="medium" color="secondary">
                            {m.desktop_connections_server_fingerprint_v0({ v0: status.keyType })}
                        </Text>
                        <CopyField label={m.desktop_connections_fingerprint()} value={status.fingerprint} />
                    </div>
                    <div className={styles.fieldGroup}>
                        <Text variant="xs" color="secondary">
                            {m.desktop_connections_to_verify_on_the_server_run_this_command()}
                        </Text>
                        <CopyField
                            label={m.desktop_settings_copy_command()}
                            value={fingerprintCommand(status.keyType)}
                        />
                    </div>
                    <Alert color="warning">
                        <AlertIcon>
                            <AttentionCircle />
                        </AlertIcon>
                        <AlertTitle>{m.desktop_connections_trust_v0({ v0: environment.host })}</AlertTitle>
                        <AlertDescription>
                            {m.desktop_connections_compare_the_fingerprint_with_your_server_before_trusting_it_future_connections_fail_if_the_key_changes()}
                        </AlertDescription>
                    </Alert>
                    <div className={styles.buttons}>
                        <Button
                            variant="filled"
                            color="contrast"
                            size="sm"
                            isPending={isBusy}
                            onPress={() => onTrust(status.fingerprint)}
                        >
                            {m.desktop_connections_trust_and_connect()}
                        </Button>
                        <Button variant="bordered" color="secondary" size="sm" isDisabled={isBusy} onPress={onCancel}>
                            {m.common_cancel()}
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
                            {m.desktop_connections_reconnecting_for()} <Elapsed since={status.since} />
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
                    {advice.command && <CopyField label={m.desktop_settings_copy_command()} value={advice.command} />}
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
                            <AlertTitle>{m.desktop_connections_the_server_restarted()}</AlertTitle>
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
