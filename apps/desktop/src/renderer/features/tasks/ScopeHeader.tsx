import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import * as localizedMessages from '@clowdy/i18n/messages';
import { Box } from '@clowdy/icons/14';

import styles from './ScopeHeader.module.css';
import { StatusPill } from './status';
import { RollUpChip } from './TaskChips';

import type { Task, TaskStatus } from '@clowdy/protocol';
import type { Rollup } from './taskTree';

export interface ScopeHeaderProps {
    /** The task whose insides the screen shows. */
    task: Task;
    status: TaskStatus | undefined;
    /** The work inside the task, over everything below it. */
    rollUp: Rollup | undefined;
    /** The task can hold tasks: it is not at the last level the daemon allows. */
    canHaveChildren: boolean;
    /** Opens the "New task" dialog for a task inside this one. */
    onCreate: () => void;
    /** Opens the detail panel for the task itself. */
    onDetails: () => void;
}

/**
 * The strip over a task's own board or list: the task's key, title, status and the work inside it, and two buttons, "New sub-task" and "Details".
 * It only shows the task and opens things; the task is edited in its detail panel.
 */
export function ScopeHeader({ task, status, rollUp, onDetails }: ScopeHeaderProps) {
    return (
        <section className={styles.scope} aria-label={m.desktop_inside_task({ key: task.key })}>
            <span className={styles.key}>
                <Box aria-hidden width={12} height={12} />
                {task.key}
            </span>
            <Text variant="heading-5" truncate className={styles.title}>
                {task.title}
            </Text>
            <StatusPill status={status} />
            {rollUp && <RollUpChip rollUp={rollUp} taskKey={task.key} />}

            <span className={styles.spacer} />

            <Button variant="bordered" size="sm" onPress={onDetails}>
                {localizedMessages.desktop_workspace_details()}
            </Button>
        </section>
    );
}
