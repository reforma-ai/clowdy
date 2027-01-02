import { MAX_TASK_RUNS_IN_LINE } from '@clowdy/protocol';

import { queryAll, queryOne } from '../database';
import { findServiceUserKind } from '../store/serviceUsers';
import { spacePrefix } from '../tasks/context';
import { type AutomationRow, grow, versionOf } from './automations';
import { forgetFailures, recallPeople } from './calls';
import { chainLimit, chainOf, originOf } from './origin';
import { missingPlace, PLACE_TEXT, placesOf, shown } from './places';
import { createRun, failRun, type NewRun, type RunRow, replaces } from './runs';
import { assigneeKeysOf } from './taskPeople';

import type {
    AutomationAuthor,
    AutomationRunFailure,
    AutomationTaskConditions,
    AutomationTaskTrigger,
    BackendActor,
    BackendTask,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendStore } from '../store';
import type { TaskChange, TaskRow, TaskWatcher } from '../tasks/context';
import type { StoredVersion } from './automations';
import type { SpacePlaces } from './places';

/** What a condition looks at. */
const factsOf = (task: BackendTask): Record<keyof AutomationTaskConditions, string[]> => ({
    status: [task.statusId],
    labels: task.labelIds,
    priority: task.priority === undefined ? [] : [task.priority],
    assignees: assigneeKeysOf(task),
});
type Facts = ReturnType<typeof factsOf>;

const isSame = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every(each => b.includes(each));

/** Any value within a field, and every field that has values. */
export const fits = (facts: Facts, when: AutomationTaskConditions): boolean =>
    Object.entries(when).every(
        ([field, values]) =>
            values.length === 0 || values.some((value: string) => facts[field as keyof Facts].includes(value))
    );

const FIELDS: readonly string[] = [
    'status',
    'labels',
    'priority',
    'assignees',
] satisfies (keyof AutomationTaskConditions)[];

/** Conditions as they are kept, or nothing when they are not what was written there. Too little must never read as "every task". */
function readConditions(text: string): AutomationTaskConditions | undefined {
    try {
        const when: unknown = JSON.parse(text);
        if (when === null || typeof when !== 'object') return undefined;
        const fields = Object.entries(when);
        const isKnown = fields.every(([field, values]) => FIELDS.includes(field) && Array.isArray(values));
        return isKnown && fields.some(([, values]) => values.length > 0)
            ? (when as AutomationTaskConditions)
            : undefined;
    } catch {
        return undefined;
    }
}

interface TriggerRow {
    automationId: string;
    position: number;
    conditions: string;
    broken: number;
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
        'SELECT "automationId", position, conditions, broken FROM automation_task_triggers WHERE "spaceId"=$1 ORDER BY "automationId", position',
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

/** People see at the automation whether its trigger works. */
async function markTrigger(
    tx: BackendTransaction,
    spaceId: string,
    { automationId, position, broken }: TriggerRow,
    isBroken: boolean
): Promise<void> {
    if (Boolean(broken) === isBroken) return;
    await tx.execute('UPDATE automation_task_triggers SET broken=$3 WHERE "automationId"=$1 AND position=$2', [
        automationId,
        position,
        Number(isBroken),
    ]);
    await grow(tx, spaceId, 'automations');
}

/** Does something for automations while a task changes. Its failure undoes only itself: the board works whatever automations do. Answers whether it was done. */
async function aside(tx: BackendTransaction, what: string, work: () => Promise<unknown>): Promise<boolean> {
    try {
        await tx.savepoint(work);
        return true;
    } catch (error) {
        console.error(what, error instanceof Error ? error.name : 'unknown');
        return false;
    }
}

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

/** Why a start that somebody has to hear of does not happen. */
async function whyNot(
    tx: BackendTransaction,
    { document }: StoredVersion,
    places: SpacePlaces,
    { automationId, taskId, depth, mayRun }: { automationId: string; taskId: string; depth: number; mayRun: boolean }
): Promise<{ failure: AutomationRunFailure; error: string } | undefined> {
    if (!mayRun) return { failure: 'limited_agent', error: 'An agent with limited permissions changed this task' };
    const missing = missingPlace(document, places);
    if (missing) return { failure: 'place_missing', error: PLACE_TEXT[missing] };
    const tooDeep = chainLimit(depth);
    if (tooDeep) return tooDeep;
    // One that takes the place of another in line makes the line no longer.
    const { n } = (await queryOne<{ n: number }>(
        tx,
        `SELECT COUNT(*) AS n FROM automation_runs WHERE "automationId"=$1 AND state='queued' AND "triggerType"='task'
            ${replaces(document) ? 'AND "taskId"<>$2' : "AND $2<>''"}`,
        [automationId, taskId]
    ))!;
    if (n < MAX_TASK_RUNS_IN_LINE) return undefined;
    return { failure: 'line_full', error: `${MAX_TASK_RUNS_IN_LINE} runs of this automation were in line already` };
}

/** What automations do when a task changes. It is called inside the transaction of the change, and never makes that fail. */
export function automationTaskWatcher(store: BackendStore, clock: () => number = Date.now): TaskWatcher {
    const startAll = async (
        tx: BackendTransaction,
        { spaceId, after, actor, execution }: TaskChange,
        { fired, unreadable }: Awaited<ReturnType<typeof firedBy>>
    ) => {
        for (const trigger of unreadable) {
            if (!trigger.broken) console.error(`A trigger of ${trigger.automationId} cannot be read`);
            await markTrigger(tx, spaceId, trigger, true);
        }
        if (fired.length === 0) return;
        const origin =
            actor.kind === 'agent' ? await originOf(tx, { ...actor, automationRunId: execution?.automationRunId }) : [];
        const chain = chainOf(origin);
        const by = await authorOf(tx, actor);
        const places = await placesOf(tx, store, spaceId);
        const mayRun = actor.kind === 'user' || execution?.rights === 'full';

        const start = async ({ automationId, position }: TriggerRow) => {
            const automation = (await queryOne<AutomationRow>(tx, 'SELECT * FROM automations WHERE id=$1', [
                automationId,
            ]))!;
            const version = await versionOf(tx, automationId, automation.version);
            const trigger = shown(version.document, places, version.names).triggers[position] as AutomationTaskTrigger;
            const run: NewRun = {
                trigger: { type: 'task', at: clock(), ...(by && { by }), when: trigger.when },
                task: after,
                ...chain,
            };
            const about = { automationId, taskId: after.id, depth: chain.depth, mayRun };
            await createRun(tx, automation, version, run, clock(), await whyNot(tx, version, places, about));
        };
        for (const trigger of fired) {
            const { automationId } = trigger;
            if (origin.some(run => run.automationId === automationId && run.taskId === after.id)) continue;
            const isDone = await aside(tx, `A task could not start ${automationId}:`, () => start(trigger));
            await markTrigger(tx, spaceId, trigger, !isDone);
        }
    };

    return {
        async changed(tx, change) {
            const { spaceId, before, after } = change;
            const [old, now] = [before && factsOf(before), factsOf(after)];
            if (old && !isSame(old.assignees, now.assignees))
                await aside(tx, 'The people of a task could not be called:', () => recallPeople(tx, after.id, clock()));
            if (after.archivedAt !== null) return;
            if (old && (Object.keys(now) as (keyof Facts)[]).every(field => isSame(old[field], now[field]))) return;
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
