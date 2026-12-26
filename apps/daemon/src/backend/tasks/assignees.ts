import { authenticateActor, invalid } from './context';

import type { BackendPrincipal, BackendSpace, TaskAssignee } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { TaskContext } from './context';

export async function listSpaceAssignees(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string
): Promise<TaskAssignee[]> {
    const { space } = await authenticateActor(ctx, tx, principal, spaceId);
    // Only people who reach this very Space are listed and eligible.
    return await ctx.store.access.usersOf(tx, space);
}

export async function resolveTaskAssignee(
    ctx: TaskContext,
    tx: BackendTransaction,
    space: BackendSpace,
    userId: unknown
): Promise<string | null> {
    if (userId === null) return null;
    if (typeof userId !== 'string' || !(await ctx.store.access.canUseSpace(tx, space.id, userId)))
        throw invalid('The assignee must be an active member of this Space');
    return userId;
}
