import { Button } from '@clowdy/components/Button';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';

import { CopyField } from '../features/remote/CopyField';
import { reasonOf } from '../features/remote/remoteActions';
import { remoteEnvironments } from '../features/remote/remoteStore';
import { thisComputerInSentence, thisComputerName, unreachableTextOf } from '../features/remote/remoteView';
import { useRootStore } from '../stores';
import styles from './Message.module.css';

export interface UnreachableProps {
    /** What went wrong, as the transport put it. */
    message: string;
    onRetry: () => void;
    /** Offered when an unavailable remote/enrolled selection is held open fail-closed. */
    onUseLocal?: () => void;
}

/**
 * Shown when the daemon cannot be reached for the first load. While the window works on a remote environment it says where that connection stands (`unreachableTextOf`: being
 * made, waiting for the host key to be trusted, failed and why) and offers the ways out the person needs most, back to this computer and the Environments page, since nothing else
 * of the window is there to open Settings from. A connection that is up, or being brought back, only did not answer.
 */
export function Unreachable({ message, onRetry, onUseLocal }: UnreachableProps) {
    const root = useRootStore();
    const environment = remoteEnvironments.active;
    const { bridge } = remoteEnvironments;
    const status = remoteEnvironments.status;
    const remote = environment && bridge ? { environment, bridge } : undefined;
    const known = environment ? unreachableTextOf(environment, status) : undefined;
    const run = (call: Promise<void>) => void call.catch((error: unknown) => toast.error({ message: reasonOf(error) }));
    const openEnvironments = () => root.ui.openSettings('machines');

    if (environment && known) {
        return (
            <div className={styles.message} role="status">
                {known.action === 'wait' && <Spinner size="sm" />}
                <Text variant="heading-2">{known.title}</Text>
                {known.body && <Text color="secondary">{known.body}</Text>}
                {known.command && <CopyField label="Command" value={known.command} />}
                {known.detail && (
                    <Text variant="code" color="secondary">
                        {known.detail}
                    </Text>
                )}
                <div className={styles.actions}>
                    {known.action === 'trust' && (
                        <Button color="contrast" onPress={openEnvironments}>
                            Open environments
                        </Button>
                    )}
                    {known.action === 'retry' && remote && (
                        <Button color="contrast" onPress={() => run(remote.bridge.connect(remote.environment.id))}>
                            Try again
                        </Button>
                    )}
                    {remote && (
                        <Button variant="bordered" onPress={() => run(remote.bridge.disconnect())}>
                            {`Use ${thisComputerName()}`}
                        </Button>
                    )}
                    {known.action !== 'trust' && (
                        <Button variant="bordered" onPress={openEnvironments}>
                            Open environments
                        </Button>
                    )}
                </div>
            </div>
        );
    }

    return (
        <div className={styles.message}>
            <Text variant="heading-2">
                {environment ? `Cannot reach ${environment.name}` : 'Cannot reach the daemon'}
            </Text>
            <Text color="secondary">
                {environment
                    ? `The server did not answer. Check that it is running, then try again, or go back to ${thisComputerInSentence()}.`
                    : 'Clowdy keeps your spaces, chats and agents in a background daemon. Check that it is running, then try again.'}
            </Text>
            {message && (
                <Text variant="code" color="secondary">
                    {message}
                </Text>
            )}
            <div className={styles.actions}>
                <Button color="contrast" onPress={onRetry}>
                    Retry
                </Button>
                {onUseLocal && (
                    <Button variant="bordered" onPress={onUseLocal}>
                        {`Use ${thisComputerName()}`}
                    </Button>
                )}
                {bridge && remote && (
                    <>
                        <Button variant="bordered" onPress={() => run(bridge.disconnect())}>
                            {`Use ${thisComputerName()}`}
                        </Button>
                        <Button variant="bordered" onPress={openEnvironments}>
                            Open environments
                        </Button>
                    </>
                )}
            </div>
        </div>
    );
}
