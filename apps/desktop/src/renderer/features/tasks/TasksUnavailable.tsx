import { Text } from '@clowdy/components/Text';

import styles from './TasksUnavailable.module.css';

export interface TasksUnavailableProps {
    /** Why the backend of the Space cannot be used now. */
    reason: string;
}

/** The board of a backend Space cannot reach its backend: the last board stays readable, and changes wait for it. */
export function TasksUnavailable({ reason }: TasksUnavailableProps) {
    return (
        <div className={styles.banner} role="status">
            <Text>{reason}</Text>
            <Text color="secondary">Tasks stay as they were and cannot be changed until it answers</Text>
        </div>
    );
}
