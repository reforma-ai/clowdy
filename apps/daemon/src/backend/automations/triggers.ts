import { MAX_TASK_RUNS_IN_LINE } from '@clowdy/protocol';

import { queryOne } from '../database';
import { type AutomationRow, grow, type StoredVersion, versionOf } from './automations';
import { chainLimit } from './origin';
import { missingPlace, PLACE_TEXT, type SpacePlaces, shown } from './places';
import { createRun, IS_TRIGGERED, type NewRun, replaces, subjectKeyOf } from './runs';

import type { AutomationRunFailure, AutomationTrigger } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';

/** What a condition looks at, by field. */
export type Facts = Record<string, readonly string[]>;

/** Any value within a field, and every field that has values. A field that nothing is known of fits nothing. */
export const fits = (facts: Facts, when: Facts): boolean =>
    Object.entries(when).every(
        ([field, values]) =>
            values.length === 0 || (Object.hasOwn(facts, field) && values.some(value => facts[field]!.includes(value)))
    );

/** Conditions as they are kept, or nothing when they are not what was written there. */
export function readFacts(text: string, fields: readonly string[]): Facts | undefined {
    try {
        const when: unknown = JSON.parse(text);
        if (when === null || typeof when !== 'object' || Array.isArray(when)) return undefined;
        const isKnown = Object.entries(when).every(
            ([field, values]) =>
                fields.includes(field) && Array.isArray(values) && values.every(value => typeof value === 'string')
        );
        return isKnown ? (when as Facts) : undefined;
    } catch {
        return undefined;
    }
}

export interface TriggerRow {
    automationId: string;
    position: number;
    spaceId: string;
    conditions: string;
    broken: number;
}
export type TriggerTable = 'automation_task_triggers' | 'automation_event_triggers';

/** People see at the automation whether its trigger works. */
export async function markTrigger(
    tx: BackendTransaction,
    table: TriggerTable,
    { automationId, position, spaceId, broken }: TriggerRow,
    isBroken: boolean
): Promise<void> {
    if (Boolean(broken) === isBroken) return;
    await tx.execute(`UPDATE ${table} SET broken=$3 WHERE "automationId"=$1 AND position=$2`, [
        automationId,
        position,
        Number(isBroken),
    ]);
    await grow(tx, spaceId, 'automations');
}

export async function markUnreadable(tx: BackendTransaction, table: TriggerTable, rows: readonly TriggerRow[]) {
    for (const row of rows) {
        if (!row.broken) console.error(`A trigger of ${row.automationId} cannot be read`);
        await markTrigger(tx, table, row, true);
    }
}

/** Does something for automations beside other work. Its failure undoes only itself. Answers whether it was done. */
export async function aside(tx: BackendTransaction, what: string, work: () => Promise<unknown>): Promise<boolean> {
    try {
        await tx.savepoint(work);
        return true;
    } catch (error) {
        console.error(what, error instanceof Error ? error.name : 'unknown');
        return false;
    }
}

export interface NoStart {
    failure: AutomationRunFailure;
    error: string;
}

/** Why a start that somebody has to hear of does not happen. */
async function whyNot(
    tx: BackendTransaction,
    automationId: string,
    { document }: StoredVersion,
    places: SpacePlaces,
    run: NewRun
): Promise<NoStart | undefined> {
    const missing = missingPlace(document, places);
    if (missing) return { failure: 'place_missing', error: PLACE_TEXT[missing] };
    const tooDeep = chainLimit(run.depth ?? 1);
    if (tooDeep) return tooDeep;
    // One that takes the place of another in line makes the line no longer.
    const { n } = (await queryOne<{ n: number }>(
        tx,
        `SELECT COUNT(*) AS n FROM automation_runs WHERE "automationId"=$1 AND state='queued' AND ${IS_TRIGGERED}
            ${replaces(document) ? 'AND "subjectKey"<>$2' : "AND $2<>''"}`,
        [automationId, subjectKeyOf(run)!]
    ))!;
    if (n < MAX_TASK_RUNS_IN_LINE) return undefined;
    return { failure: 'line_full', error: `${MAX_TASK_RUNS_IN_LINE} runs of this automation were in line already` };
}

/**
 * Starts the automation of a trigger that fits, whatever it was that fits. One that should start and cannot is kept as a failed run. `no` is a reason the caller found, and a fault of
 * Cloud marks only this trigger.
 */
export async function startByTrigger(
    tx: BackendTransaction,
    table: TriggerTable,
    row: TriggerRow,
    places: SpacePlaces,
    now: number,
    runOf: (trigger: AutomationTrigger) => NewRun,
    no?: NoStart
): Promise<void> {
    const { automationId, position } = row;
    const isDone = await aside(tx, `A trigger could not start ${automationId}:`, async () => {
        const automation = (await queryOne<AutomationRow>(tx, 'SELECT * FROM automations WHERE id=$1', [
            automationId,
        ]))!;
        const version = await versionOf(tx, automationId, automation.version);
        const run = runOf(shown(version.document, places, version.names).triggers[position]!);
        await createRun(
            tx,
            automation,
            version,
            run,
            now,
            no ?? (await whyNot(tx, automationId, version, places, run))
        );
    });
    await markTrigger(tx, table, row, !isDone);
}
