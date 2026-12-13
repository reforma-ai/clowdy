import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';

import { thisComputerName } from '../features/remote/remoteView';
import styles from './Message.module.css';

export interface UnreachableProps {
    /** What went wrong, as the transport put it. */
    message: string;
    onRetry: () => void;
    /** Offered when an unavailable enrolled selection is held open fail-closed. */
    onUseLocal?: () => void;
}

/**
 * Shown when the daemon cannot be reached for the first load, or when an enrolled remote Space is unavailable.
 */
export function Unreachable({ message, onRetry, onUseLocal }: UnreachableProps) {
    return (
        <div className={styles.message}>
            <Text variant="heading-2">Cannot reach the daemon</Text>
            <Text color="secondary">
                Clowdy keeps your spaces, chats and agents in a background daemon. Check that it is running, then try
                again.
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
            </div>
        </div>
    );
}
