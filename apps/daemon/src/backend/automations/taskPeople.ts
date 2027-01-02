import { assigneeKey } from '@clowdy/protocol';

import { spaceAccessSql } from '../access';
import { queryAll } from '../database';

import type { BackendTask } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';

/** Who a task belongs to, as a condition keeps it. */
export const assigneeKeysOf = ({ assignees }: Pick<BackendTask, 'assignees'>): string[] => assignees.map(assigneeKey);

/**
 * The people of the task of a run who may see its Space now, for a query that names the run `r`: joins and the beginning of the `WHERE`. `a` is the assignee. A role is nobody
 * to call.
 */
export const ASSIGNED_PEOPLE = `JOIN tasks t ON t.id=r."taskId" JOIN spaces s ON s.id=t."spaceId" JOIN task_assignees a ON a."taskId"=t.id
    WHERE a.kind='user' AND ${spaceAccessSql('a."assigneeId"', 's.id', 's."teamId"')}`;

/** The people of a task who may see its Space now. A role is nobody to call. */
export async function peopleOfTask(tx: BackendTransaction, taskId: string): Promise<string[]> {
    return (
        await queryAll<{ id: string }>(
            tx,
            `SELECT u.id FROM task_assignees a JOIN tasks t ON t.id=a."taskId" JOIN users u ON u.id=a."assigneeId"
             JOIN spaces s ON s.id=t."spaceId"
             WHERE a."taskId"=$1 AND a.kind='user' AND ${spaceAccessSql('u.id', 's.id', 's."teamId"')} ORDER BY a.position`,
            [taskId]
        )
    ).map(({ id }) => id);
}
