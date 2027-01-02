import {
    assignableRoles,
    assigneeKey,
    changedAssignees,
    MAX_TASK_ASSIGNEES,
    type TaskAssignee,
    type TaskAssigneeRef,
} from '@clowdy/protocol';

import { queryAll } from '../database';
import { rolesOfOrganization } from '../organizationRoles';
import { authenticateActor, eachAsync, invalid, newId, queryByTaskIds } from './context';

import type { BackendPrincipal, BackendSpace, BackendTaskInput } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { TaskContext } from './context';

type AssigneeRow = TaskAssignee & { taskId: string };

// A person has the name of their account now. A role, and a person this backend does not know, have the name kept with the task.
const ASSIGNEES =
    'SELECT a."taskId", a.kind, a."assigneeId" AS id, COALESCE(u.name, a.name) AS name FROM task_assignees a LEFT JOIN users u ON a.kind=\'user\' AND u.id=a."assigneeId"';

/** The people who reach this very Space, then the roles of its Organization that are allowed on tasks. */
async function eligible(ctx: TaskContext, tx: BackendTransaction, space: BackendSpace): Promise<TaskAssignee[]> {
    const people = await ctx.store.access.usersOf(tx, space);
    const { roles } = await rolesOfOrganization(tx, space.teamId);
    return [
        ...people.map(({ id, name }) => ({ kind: 'user' as const, id, name })),
        ...assignableRoles(roles).map(({ id, label }) => ({ kind: 'role' as const, id, name: label })),
    ];
}

export async function listSpaceAssignees(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    { withRoles = false }: { withRoles?: boolean } = {}
): Promise<TaskAssignee[]> {
    const { space } = await authenticateActor(ctx, tx, principal, spaceId);
    const all = await eligible(ctx, tx, space);
    // An app or agent older than roles on tasks would take one for a person, and be refused.
    return withRoles ? all : all.filter(({ kind }) => kind === 'user');
}

/** The assignees of the given tasks, or of all tasks of a Space that are on its board. */
export async function readAssignees(
    tx: BackendTransaction,
    of: { taskIds: readonly string[] } | { spaceId: string; nonArchived?: boolean }
): Promise<Map<string, TaskAssignee[]>> {
    const rows =
        'taskIds' in of
            ? await queryByTaskIds<AssigneeRow>(
                  tx,
                  of.taskIds,
                  slots => `${ASSIGNEES} WHERE a."taskId" IN (${slots}) ORDER BY a.position`
              )
            : await queryAll<AssigneeRow>(
                  tx,
                  `${ASSIGNEES} JOIN tasks t ON t.id=a."taskId" WHERE t."spaceId"=$1${of.nonArchived ? ' AND NOT EXISTS (SELECT 1 FROM task_archive x WHERE x."taskId"=t.id)' : ''} ORDER BY a.position`,
                  [of.spaceId]
              );
    const byTask = new Map<string, TaskAssignee[]>();
    for (const { taskId, ...assignee } of rows) {
        const list = byTask.get(taskId);
        if (list) list.push(assignee);
        else byTask.set(taskId, [assignee]);
    }
    return byTask;
}

/** An app older than the list knows one person. It changes the first one only, and nobody else leaves the task by it. */
function withOnlyPerson(current: readonly TaskAssigneeRef[], userId: string | null): TaskAssigneeRef[] {
    const first = current.find(({ kind }) => kind === 'user');
    if (userId === null) return current.filter(item => item !== first);
    const person: TaskAssigneeRef = { kind: 'user', id: userId };
    return changedAssignees(first ? current.map(item => (item === first ? person : item)) : current, {
        add: [person],
    });
}

function nextAssignees(current: readonly TaskAssignee[], input: BackendTaskInput): TaskAssigneeRef[] | undefined {
    const { assignees, addAssignees, removeAssignees, assigneeUserId } = input;
    const ways = [assignees, addAssignees ?? removeAssignees, assigneeUserId].filter(way => way !== undefined);
    if (ways.length > 1) throw invalid('Change the assignees in one way: the whole list, or who to add and remove');
    if (assignees) return changedAssignees([], { add: assignees });
    if (addAssignees || removeAssignees)
        return changedAssignees<TaskAssigneeRef>(current, { add: addAssignees, remove: removeAssignees });
    return assigneeUserId === undefined ? undefined : withOnlyPerson(current, assigneeUserId);
}

async function writeAssignees(tx: BackendTransaction, taskId: string, list: readonly TaskAssignee[]): Promise<void> {
    await tx.execute('DELETE FROM task_assignees WHERE "taskId"=$1', [taskId]);
    await eachAsync(list, (item, position) =>
        tx.execute('INSERT INTO task_assignees ("taskId",position,kind,"assigneeId",name) VALUES ($1,$2,$3,$4,$5)', [
            taskId,
            position,
            item.kind,
            item.id,
            item.name,
        ])
    );
}

/** Applies what a write says of the assignees. Who is on the task may stay there, even when they can no longer be added. */
export async function applyAssignees(
    ctx: TaskContext,
    tx: BackendTransaction,
    space: BackendSpace,
    taskId: string,
    input: BackendTaskInput
): Promise<void> {
    const current = (await readAssignees(tx, { taskIds: [taskId] })).get(taskId) ?? [];
    const next = nextAssignees(current, input);
    if (!next) return;
    if (next.length > MAX_TASK_ASSIGNEES) throw invalid(`A task has at most ${MAX_TASK_ASSIGNEES} assignees`);
    const known = new Map(current.map(item => [assigneeKey(item), item]));
    if (next.some(item => !known.has(assigneeKey(item))))
        for (const item of await eligible(ctx, tx, space))
            if (!known.has(assigneeKey(item))) known.set(assigneeKey(item), item);
    await writeAssignees(
        tx,
        taskId,
        next.map(item => {
            const found = known.get(assigneeKey(item));
            if (!found)
                throw invalid(
                    item.kind === 'user'
                        ? 'The assignee must be an active member of this Space'
                        : 'The role must be one of the Organization that can be assigned to tasks'
                );
            return found;
        })
    );
}

/** Takes over the assignees of imported tasks. Who this Space does not have gets an ID of their own and keeps the name. */
export async function assigneeImporter(ctx: TaskContext, tx: BackendTransaction, space: BackendSpace) {
    const known = new Map((await eligible(ctx, tx, space)).map(item => [assigneeKey(item), item]));
    return (taskId: string, assignees: readonly TaskAssignee[] = []) => {
        for (const item of assignees)
            if (!known.has(assigneeKey(item))) known.set(assigneeKey(item), { ...item, id: newId('imported') });
        return writeAssignees(
            tx,
            taskId,
            changedAssignees([], { add: assignees.map(item => known.get(assigneeKey(item))!) })
        );
    };
}
