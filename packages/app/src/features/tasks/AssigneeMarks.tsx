import { Robot } from '@clowdy/icons/14';
import { assigneeKey } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';

import { UserAvatar } from '../backends/UserAvatar';
import styles from './AssigneeMarks.module.css';

import type { TaskAssignee } from '@clowdy/protocol';
import type { BackendTaskSource } from '../backends/taskSource';

/** At most this many marks stand for the assignees of a task, and a number for the rest. */
const MAX_MARKS = 3;

/** A person is their picture, an AI role is a round plate with a glyph. The name is said by what the mark stands beside. */
export const AssigneeMark = observer(function AssigneeMark({
    assignee,
    source,
}: {
    assignee: TaskAssignee;
    source?: BackendTaskSource;
}) {
    if (assignee.kind === 'role')
        return (
            <span className={styles.role} data-assignee-kind="role" aria-hidden>
                <Robot />
            </span>
        );

    return (
        <span className={styles.person} data-assignee-kind="user" aria-hidden>
            <UserAvatar size="xxs" userId={assignee.id} avatar={source?.personOf(assignee.id).avatar} />
        </span>
    );
});

/** Several assignees in little room: the first marks over each other, then how many more there are. */
export function AssigneeMarks({
    assignees,
    source,
}: {
    assignees: readonly TaskAssignee[];
    source?: BackendTaskSource;
}) {
    const more = assignees.length - MAX_MARKS;

    return (
        <span className={styles.stack} aria-hidden>
            {assignees.slice(0, MAX_MARKS).map(item => (
                <AssigneeMark key={assigneeKey(item)} assignee={item} source={source} />
            ))}
            {more > 0 && <span className={styles.more}>+{more}</span>}
        </span>
    );
}
