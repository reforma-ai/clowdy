import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';

import { remoteEnvironments } from '../features/remote/remoteStore';
import { thisComputerInSentence, thisComputerName } from '../features/remote/remoteView';
import { useRootStore } from '../stores';
import styles from './Message.module.css';

export interface UnreachableProps {
    /** What went wrong, as the transport put it. */
    message: string;
    onRetry: () => void;
}

/**
 * Shown when the daemon cannot be reached for the first load. While the window works on a remote environment it names the server and offers the way out the person needs
 * most, back to this computer, since nothing else of the window is there to open Settings from.
 */
export function Unreachable({ message, onRetry }: UnreachableProps) {
    const root = useRootStore();
    const environment = remoteEnvironments.active;
    const { bridge } = remoteEnvironments;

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
                {environment && bridge && (
                    <>
                        <Button
                            variant="bordered"
                            onPress={() =>
                                void bridge.disconnect().catch(() => toast.error({ message: "Couldn't switch back" }))
                            }
                        >
                            {`Use ${thisComputerName()}`}
                        </Button>
                        <Button variant="bordered" onPress={() => root.ui.openSettings('environments')}>
                            Open environments
                        </Button>
                    </>
                )}
            </div>
        </div>
    );
}
