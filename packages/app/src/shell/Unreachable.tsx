import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';

import { thisComputerName } from '../features/remote/remoteView';
import styles from './Message.module.css';

export interface UnreachableProps {
    /** What went wrong, as the transport put it. */
    message: string;
    onRetry?: () => void;
    /** Offered when an unavailable enrolled selection is held open fail-closed. */
    onUseLocal?: () => void;
}

/**
 * Shown when the daemon cannot be reached for the first load, or when an enrolled remote Space is unavailable.
 */
export function Unreachable({ message, onRetry, onUseLocal }: UnreachableProps) {
    return (
        <div className={styles.message}>
            <Text variant="heading-2">{m.desktop_unreachable()}</Text>
            <Text color="secondary">{m.desktop_daemon_help()}</Text>
            {message && (
                <Text variant="code" color="secondary">
                    {message}
                </Text>
            )}
            <div className={styles.actions}>
                {onRetry && (
                    <Button color="contrast" onPress={onRetry}>
                        {m.desktop_retry()}
                    </Button>
                )}
                {onUseLocal && (
                    <Button variant="bordered" onPress={onUseLocal}>
                        {m.desktop_use_computer({ name: thisComputerName() })}
                    </Button>
                )}
            </div>
        </div>
    );
}
