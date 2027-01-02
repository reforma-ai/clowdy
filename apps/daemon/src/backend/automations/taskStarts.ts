import { MAX_TASK_RUNS_IN_LINE } from '@clowdy/protocol';

import { queryAll, queryOne } from '../database';
import { findServiceUserKind } from '../store/serviceUsers';
import { spacePrefix } from '../tasks/context';
import { type AutomationRow, grow, versionOf } from './automations';
import { recallPeople } from './calls';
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
import type { TaskRow, TaskWatcher } from '../tasks/context';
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

interface Fired {
    position: number;
    automation: AutomationRow;
}

/** The automations with a trigger that begins to fit, each once with the first such trigger. */
async function firedBy(
    tx: BackendTransaction,
    spaceId: string,
    before: Facts | undefined,
    after: Facts
): Promise<Fired[]> {
    const triggers = await queryAll<{ automationId: string; position: number; conditions: string }>(
        tx,
        'SELECT "automationId", position, conditions FROM automation_task_triggers WHERE "spaceId"=$1 ORDER BY "automationId", position',
        [spaceId]
    );
    const first = new Map<string, number>();
    for (const { automationId, position, conditions } of triggers) {
        if (first.has(automationId)) continue;
        const when = JSON.parse(conditions) as AutomationTaskConditions;
        if (fits(after, when) && !(before && fits(before, when))) first.set(automationId, position);
    }
    const fired: Fired[] = [];
    for (const [id, position] of first)
        fired.push({
            position,
            automation: (await queryOne<AutomationRow>(tx, 'SELECT * FROM automations WHERE id=$1', [id]))!,
        });
    return fired;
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
    { automationId, taskId, depth }: { automationId: string; taskId: string; depth: number }
): Promise<{ failure: AutomationRunFailure; error: string } | undefined> {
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

/** What automations do when a task changes. It is called inside the transaction of the change, so both are written or neither is. */
export function automationTaskWatcher(store: BackendStore, clock: () => number = Date.now): TaskWatcher {
    return {
        async changed(tx, { spaceId, before, after, actor }) {
            const [old, now] = [before && factsOf(before), factsOf(after)];
            if (old && !isSame(old.assignees, now.assignees)) await recallPeople(tx, after.id, clock());
            if (after.archivedAt !== null) return;
            if (old && (Object.keys(now) as (keyof Facts)[]).every(field => isSame(old[field], now[field]))) return;
            const fired = await firedBy(tx, spaceId, old, now);
            if (fired.length === 0) return;

            const origin = actor.kind === 'agent' ? await originOf(tx, actor) : [];
            const chain = chainOf(origin);
            const by = await authorOf(tx, actor);
            const places = await placesOf(tx, store, spaceId);
            for (const { automation, position } of fired) {
                if (origin.some(run => run.automationId === automation.id && run.taskId === after.id)) continue;
                const version = await versionOf(tx, automation.id, automation.version);
                const trigger = shown(version.document, places, version.names).triggers[
                    position
                ] as AutomationTaskTrigger;
                const start: NewRun = {
                    trigger: { type: 'task', at: clock(), ...(by && { by }), when: trigger.when },
                    task: after,
                    ...chain,
                };
                const no = await whyNot(tx, version, places, {
                    automationId: automation.id,
                    taskId: after.id,
                    depth: chain.depth,
                });
                await createRun(tx, automation, version, start, clock(), no);
            }
        },

        /** The runs of the task keep its last words. One that no device has would have nothing to work on. */
        async removed(tx, row: TaskRow) {
            const runs = await queryAll<RunRow>(
                tx,
                'SELECT * FROM automation_runs WHERE "taskId"=$1 ORDER BY position',
                [row.id]
            );
            if (runs.length === 0) return;
            await tx.execute('UPDATE automation_runs SET "taskKey"=$2, "taskTitle"=$3, revision=$4 WHERE "taskId"=$1', [
                row.id,
                `${await spacePrefix(tx, row.spaceId)}-${row.number}`,
                row.title,
                await grow(tx, row.spaceId, 'runs'),
            ]);
            for (const run of runs)
                if (run.finishedAt === null && run.takenAt === null)
                    await failRun(tx, run, 'task_missing', 'The task was deleted', clock(), 'cancelled');
            await recallPeople(tx, row.id, clock());
        },
    };
}
