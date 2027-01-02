import { queryAll, queryOne } from '../database';
import { findServiceUserKind } from '../store/serviceUsers';
import { spacePrefix } from '../tasks/context';
import { grow } from './automations';
import { forgetFailures, recallPeople } from './calls';
import { chainOf, originOf } from './origin';
import { placesOf } from './places';
import { failRun, type RunRow } from './runs';
import { assigneeKeysOf } from './taskPeople';
import {
    aside,
    type Facts,
    fits,
    markUnreadable,
    type NoStart,
    readFacts,
    startByTrigger,
    type TriggerRow,
} from './triggers';

import type {
    AutomationAuthor,
    AutomationTaskConditions,
    AutomationTaskTrigger,
    BackendActor,
    BackendTask,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendStore } from '../store';
import type { TaskChange, TaskRow, TaskWatcher } from '../tasks/context';

/** What a condition looks at. */
const factsOf = (task: BackendTask): Record<keyof AutomationTaskConditions, string[]> => ({
    status: [task.statusId],
    labels: task.labelIds,
    priority: task.priority === undefined ? [] : [task.priority],
    assignees: assigneeKeysOf(task),
});
type TaskFacts = ReturnType<typeof factsOf>;

const isSame = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every(each => b.includes(each));

const FIELDS: readonly string[] = [
    'status',
    'labels',
    'priority',
    'assignees',
] satisfies (keyof AutomationTaskConditions)[];

/** Too little must never read as "every task". */
function readConditions(text: string): Facts | undefined {
    const when = readFacts(text, FIELDS);
    return when && Object.values(when).some(values => values.length > 0) ? when : undefined;
}

/** The triggers that begin to fit, the first one of each automation, and those that cannot be read. */
async function firedBy(
    tx: BackendTransaction,
    spaceId: string,
    before: Facts | undefined,
    after: Facts
): Promise<{ fired: TriggerRow[]; unreadable: TriggerRow[] }> {
    const triggers = await queryAll<TriggerRow>(
        tx,
        'SELECT * FROM automation_task_triggers WHERE "spaceId"=$1 ORDER BY "automationId", position',
        [spaceId]
    );
    const fired = new Map<string, TriggerRow>();
    const unreadable: TriggerRow[] = [];
    for (const trigger of triggers) {
        const when = readConditions(trigger.conditions);
        if (!when) unreadable.push(trigger);
        else if (!fired.has(trigger.automationId) && fits(after, when) && !(before && fits(before, when)))
            fired.set(trigger.automationId, trigger);
    }
    return { fired: [...fired.values()], unreadable };
}

const LIMITED: NoStart = { failure: 'limited_agent', error: 'An agent with limited permissions changed this task' };

/** Whoever changed the task. Nobody for an agent of the Automations account. */
async function authorOf(tx: BackendTransaction, actor: BackendActor): Promise<AutomationAuthor | undefined> {
    const userId = actor.kind === 'user' ? actor.userId : actor.ownerUserId;
    if ((await findServiceUserKind(tx, userId)) !== null) return undefined;
    const user = await queryOne<{ name: string }>(tx, 'SELECT name FROM users WHERE id=$1', [userId]);
    const who = { userId, name: user?.name ?? '' };
    return actor.kind === 'user'
        ? { kind: 'person', ...who }
        : { kind: 'agent', ...who, ...(actor.chatId && { chatId: actor.chatId }) };
}

/** What automations do when a task changes. It is called inside the transaction of the change, and never makes that fail. */
export function automationTaskWatcher(store: BackendStore, clock: () => number = Date.now): TaskWatcher {
    const startAll = async (
        tx: BackendTransaction,
        { spaceId, after, actor, execution }: TaskChange,
        { fired, unreadable }: Awaited<ReturnType<typeof firedBy>>
    ) => {
        await markUnreadable(tx, 'automation_task_triggers', unreadable);
        if (fired.length === 0) return;
        const origin =
            actor.kind === 'agent' ? await originOf(tx, { ...actor, automationRunId: execution?.automationRunId }) : [];
        const chain = chainOf(origin);
        const by = await authorOf(tx, actor);
        const places = await placesOf(tx, store, spaceId);
        const mayRun = actor.kind === 'user' || execution?.rights === 'full';

        for (const row of fired) {
            if (origin.some(run => run.automationId === row.automationId && run.taskId === after.id)) continue;
            await startByTrigger(
                tx,
                'automation_task_triggers',
                row,
                places,
                clock(),
                trigger => ({
                    trigger: {
                        type: 'task',
                        at: clock(),
                        ...(by && { by }),
                        when: (trigger as AutomationTaskTrigger).when,
                    },
                    task: after,
                    ...chain,
                }),
                mayRun ? undefined : LIMITED
            );
        }
    };

    return {
        async changed(tx, change) {
            const { spaceId, before, after } = change;
            const [old, now] = [before && factsOf(before), factsOf(after)];
            if (old && !isSame(old.assignees, now.assignees))
                await aside(tx, 'The people of a task could not be called:', () => recallPeople(tx, after.id, clock()));
            if (after.archivedAt !== null) return;
            if (old && (Object.keys(now) as (keyof TaskFacts)[]).every(field => isSame(old[field], now[field]))) return;
            await aside(tx, 'A task could not start automations:', async () =>
                startAll(tx, change, await firedBy(tx, spaceId, old, now))
            );
        },

        /** The runs of the task keep its last words. One that no device has would have nothing to work on, and nobody is wanted for a failure about it. */
        async removed(tx, row: TaskRow) {
            await aside(tx, 'The runs of a deleted task could not be changed:', async () => {
                const runs = await queryAll<RunRow>(
                    tx,
                    'SELECT * FROM automation_runs WHERE "taskId"=$1 ORDER BY position',
                    [row.id]
                );
                if (runs.length === 0) return;
                await tx.execute(
                    'UPDATE automation_runs SET "taskKey"=$2, "taskTitle"=$3, revision=$4 WHERE "taskId"=$1',
                    [
                        row.id,
                        `${await spacePrefix(tx, row.spaceId)}-${row.number}`,
                        row.title,
                        await grow(tx, row.spaceId, 'runs'),
                    ]
                );
                for (const run of runs)
                    if (run.finishedAt === null && run.takenAt === null)
                        await failRun(tx, run, 'task_missing', 'The task was deleted', clock(), 'cancelled');
                await forgetFailures(tx, row.id);
                await recallPeople(tx, row.id, clock());
            });
        },
    };
}
