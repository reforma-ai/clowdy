import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';

import styles from './TasksUnavailable.module.css';

export interface TasksUnavailableProps {
    /** Why the backend of the Space cannot be used now. */
    reason: string;
    action?: {
        label: string;
        onPress: () => void;
    };
}

/** The board of a backend Space cannot reach its backend: the last board stays readable, and changes wait for it. */
export function TasksUnavailable({ reason, action }: TasksUnavailableProps) {
    return (
        <div className={styles.banner} role="status">
            <Text>{reason}</Text>
            {action && (
                <Button variant="bordered" size="sm" onPress={action.onPress}>
                    {action.label}
                </Button>
            )}
        </div>
    );
}
