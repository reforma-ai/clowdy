import { aiMemberSchema } from '@clowdy/protocol';

import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { actorOf, authenticateActor, invalid, withSpaceWrite } from './context';

import type { AiMember, BackendPrincipal, BackendSpace, TaskAssignee } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { TaskContext, TaskRow } from './context';

async function listAiMembers(tx: BackendTransaction, spaceId: string): Promise<AiMember[]> {
    return (
        await queryAll<Omit<AiMember, 'archived'> & { archived: number }>(
            tx,
            'SELECT id,name,role,instructions,archived FROM space_ai_members WHERE "spaceId"=$1 ORDER BY name,id',
            [spaceId]
        )
    ).map(({ archived, ...member }) => ({ ...member, ...(archived !== 0 && { archived: true }) }));
}

export async function readAiMembers(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string
): Promise<AiMember[]> {
    await authenticateActor(ctx, tx, principal, spaceId);
    return await listAiMembers(tx, spaceId);
}

/** Shared AI profiles are managed by the Organization's administrators; members read and assign them. */
export async function saveSpaceAiMember(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    input: unknown
): Promise<AiMember> {
    const { space } = await actorOf(ctx, tx, principal, spaceId);
    if (principal.kind !== 'client' || !(await ctx.store.access.isAdmin(tx, space.teamId, principal.userId)))
        throw new BackendError('forbidden', 'Only an Organization administrator manages AI members');
    const parsed = aiMemberSchema.safeParse(input);
    if (!parsed.success) throw invalid('Invalid AI member profile');
    const member = parsed.data;
    return await withSpaceWrite(ctx, tx, spaceId, async () => {
        await tx.execute(
            'INSERT INTO space_ai_members ("spaceId",id,name,role,instructions,archived) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT("spaceId",id) DO UPDATE SET name=excluded.name,role=excluded.role,instructions=excluded.instructions,archived=excluded.archived',
            [spaceId, member.id, member.name, member.role, member.instructions, member.archived ? 1 : 0]
        );
        return member;
    });
}

export async function listSpaceAssignees(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string
): Promise<TaskAssignee[]> {
    const { space } = await authenticateActor(ctx, tx, principal, spaceId);
    // Only people who reach this very Space are listed and eligible.
    const humans: TaskAssignee[] = await ctx.store.access.usersOf(tx, space);
    return [
        ...humans,
        ...(await listAiMembers(tx, spaceId)).map(({ id, name, archived }) => ({
            id,
            name,
            kind: 'ai' as const,
            ...(archived && { archived }),
        })),
    ];
}

export async function currentTaskAssignee(tx: BackendTransaction, row: TaskRow): Promise<string | null> {
    return (
        (
            await queryOne<{ memberId: string }>(tx, 'SELECT "memberId" FROM task_ai_assignees WHERE "taskId"=$1', [
                row.id,
            ])
        )?.memberId ?? row.assigneeUserId
    );
}

export async function resolveTaskAssignee(
    ctx: TaskContext,
    tx: BackendTransaction,
    space: BackendSpace,
    userId: unknown
): Promise<string | null> {
    if (userId === null) return null;
    if (
        typeof userId !== 'string' ||
        (!(await ctx.store.access.canUseSpace(tx, space.id, userId)) &&
            !(await queryOne(tx, 'SELECT 1 FROM space_ai_members WHERE "spaceId"=$1 AND id=$2 AND archived=0', [
                space.id,
                userId,
            ])))
    )
        throw invalid('The assignee must be an active member of this Space');
    return userId;
}
