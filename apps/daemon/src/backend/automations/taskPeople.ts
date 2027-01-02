import { spaceAccessSql } from '../access';
import { queryAll } from '../database';

import type { BackendTask } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';

/** The one place where automations read who a task belongs to. A list of people and AI roles comes here with CLO-1349. */

/** How a condition keeps a person. */
export const personKey = (userId: string) => `user:${userId}`;

export const assigneeKeysOf = ({ assigneeUserId }: Pick<BackendTask, 'assigneeUserId'>): string[] =>
    assigneeUserId === null ? [] : [personKey(assigneeUserId)];

/** The people of a task who may see its Space now. */
export async function peopleOfTask(tx: BackendTransaction, taskId: string): Promise<string[]> {
    return (
        await queryAll<{ id: string }>(
            tx,
            `SELECT u.id FROM tasks t JOIN users u ON u.id=t."assigneeUserId" JOIN spaces s ON s.id=t."spaceId"
             WHERE t.id=$1 AND ${spaceAccessSql('u.id', 's.id', 's."teamId"')}`,
            [taskId]
        )
    ).map(({ id }) => id);
}
