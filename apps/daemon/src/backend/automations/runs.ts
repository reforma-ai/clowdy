import { randomUUID } from 'node:crypto';
import {
    AUTOMATION_CLOSE_AFTER_MS,
    AUTOMATION_PUSH_DELAY_MS,
    AUTOMATION_RUN_RETENTION_DAYS,
    AUTOMATION_START_WINDOW_MS,
    flattenAutomationSteps,
    isTerminalAutomationRunState,
    MAX_FINISHED_AUTOMATION_RUNS,
    MAX_PARALLEL_AUTOMATION_RUNS,
} from '@clowdy/protocol';

import { type DatabaseBinding, queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { findTaskRow, spacePrefix, taskArchivedAt } from '../tasks/context';
import { readSpaceFolders } from '../tasks/folders';
import { answerById, answerCopy, answerRun, answersOf, takeAnswered, withAsked } from './answers';
import {
    automationOf,
    type BackendAutomationStore,
    grow,
    isVerified,
    readableVersion,
    type StoredVersion,
    versionOf,
    versionToShow,
} from './automations';
import { callKeyOf, callPeople, isMended, mendEarlier } from './calls';
import { hostOfFolder, pullRequestLink } from './links';
import { type AskingAgent, chainLimit, chainOf, keepChats, keepLinks, originOf } from './origin';
import { missingPlace, placesOf, shown } from './places';
import { refusal } from './refusal';
import { bounded, fire } from './schedule';
import { requestStop } from './stops';

import type { IntegrationSubject } from '@clowdy/integrations';
import type {
    AutomationAnswer,
    AutomationAuthor,
    AutomationCheckout,
    AutomationDocument,
    AutomationListItem,
    AutomationRunDetail,
    AutomationRunEvent,
    AutomationRunFailure,
    AutomationRunFilter,
    AutomationRunListItem,
    AutomationRunNote,
    AutomationRunReport,
    AutomationRunState,
    AutomationRunsList,
    AutomationRunTask,
    AutomationRunTrigger,
    AutomationRunWait,
    AutomationScheduleTrigger,
    AutomationsRevision,
    AutomationTaskConditions,
    BackendTask,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendStore } from '../store';
import type { TaskRow } from '../tasks/context';
import type { AutomationRow } from './automations';

export interface RunRow {
    id: string;
    spaceId: string;
    automationId: string;
    position: number;
    name: string;
    version: number;
    machineId: string;
    folderId: string | null;
    state: AutomationRunState;
    triggerType: AutomationRunTrigger['type'];
    plannedAt: number;
    startedBy: string | null;
    againOf: string | null;
    /** The conditions of a task trigger that began to fit, as JSON. */
    triggerWhen: string | null;
    /** The task it is about, which may be deleted by now: then the key and the title are the last known ones. */
    taskId: string | null;
    taskKey: string | null;
    taskTitle: string | null;
    /** What it is about: the ID of the task, or the connection with what the service calls the subject. */
    subjectKey: string | null;
    /** The event it is about, as JSON of a `RunEvent`. */
    event: string | null;
    /** The code it is about, as JSON of an `AutomationCheckout`. */
    checkout: string | null;
    /** Whoever caused it is not known to be on the team. */
    outsider: number;
    /** Its place in a chain of runs that start each other, from 1. */
    depth: number;
    /** The run whose agent caused this one. */
    causedBy: string | null;
    stepsTotal: number;
    waitSince: number | null;
    waitReason: 'device_offline' | 'device_not_ready' | null;
    waitText: string | null;
    startUntil: number | null;
    nextTryAt: number | null;
    /** When a start first left for the device. From then on the device may have the run, whatever it answered. */
    sentAt: number | null;
    /** When the device said that it has the run. */
    takenAt: number | null;
    deviceSeq: number;
    report: string | null;
    reportedAt: number | null;
    /** Since when it waits for a person, whether or not Cloud has the answer. */
    askedAt: number | null;
    /** The card it waits with. */
    questionId: string | null;
    /** The last cards it waited with, as JSON: an answer that a device tells of counts only for one of them. */
    askedIds: string | null;
    /** The answer to that card, which the device has yet to take. */
    answerId: string | null;
    /** What a person is wanted for now (`callKeyOf`). */
    callKey: string | null;
    error: string | null;
    failure: AutomationRunFailure | null;
    note: AutomationRunNote | null;
    retryKey: string | null;
    cancelRequestedAt: number | null;
    cancelledBy: string | null;
    createdAt: number;
    startedAt: number | null;
    finishedAt: number | null;
    revision: number;
}

const DAY = 24 * 60 * 60_000;
/** Runs by hand, and by schedules, that can stand in line for one automation. */
const MAX_RUNS_IN_LINE = 50;
/** A run that could not be tried before, because Cloud was away or others were in front, gets at least this long. Devices need a moment to come back after Cloud does. */
const SHORTEST_WINDOW_MS = 5 * 60_000;

/** How much of the text of an event is in a list. The device gets all that Cloud has. */
const LISTED_TEXT = 300;

/** Both take the time before which things are old as `$1`. */
const GONE_AUTOMATIONS = `SELECT a.id FROM automations a WHERE a."deletedAt"<$1 AND NOT EXISTS (SELECT 1 FROM automation_runs r WHERE r."automationId"=a.id)`;
const UNHEARD_STOPS = '("requestedAt"<$1 OR "machineId" IN (SELECT id FROM machines WHERE "revokedAt" IS NOT NULL))';

/** Rows one step of the cleanup removes, so none of them holds up the writes of others. */
const CLEAN_UP_STEP = 200;

type Changes = Partial<
    Omit<RunRow, 'id' | 'spaceId' | 'automationId' | 'position' | 'revision' | 'answerId' | 'callKey'>
>;

/**
 * Writes fields of a run and gives it a new revision. What follows from them is decided here and nowhere else: which answer the device has yet to take, and whom the run
 * wants now.
 */
export async function changeRun(tx: BackendTransaction, { id }: Pick<RunRow, 'id'>, changes: Changes, now: number) {
    const before = (await runById(tx, id))!;
    const run: RunRow = { ...before, ...changes };
    const isOver = run.finishedAt !== null || run.cancelRequestedAt !== null;
    if (isOver)
        await tx.execute(`UPDATE automation_answers SET state='not_taken' WHERE "runId"=$1 AND state='waiting'`, [id]);
    const answer =
        isOver || run.questionId === null
            ? null
            : await queryOne<{ id: string }>(
                  tx,
                  `SELECT id FROM automation_answers WHERE "runId"=$1 AND "questionId"=$2 AND state='waiting'`,
                  [id, run.questionId]
              );
    run.answerId = answer?.id ?? null;
    run.callKey = callKeyOf(run);
    if (run.callKey !== null && run.finishedAt !== null && (await isMended(tx, run))) run.callKey = null;
    const entries = Object.entries({
        ...changes,
        answerId: run.answerId,
        callKey: run.callKey,
        revision: await grow(tx, run.spaceId, 'runs'),
    });
    await tx.execute(
        `UPDATE automation_runs SET ${entries.map(([name], index) => `"${name}"=$${index + 2}`).join(', ')} WHERE id=$1`,
        [id, ...entries.map(([, value]) => value as DatabaseBinding)]
    );
    if (run.callKey !== before.callKey) await callPeople(tx, run, now);
    if (run.state === 'succeeded' && before.state !== 'succeeded') await mendEarlier(tx, run);
}

export const runById = (tx: BackendTransaction, id: string) =>
    queryOne<RunRow>(tx, 'SELECT * FROM automation_runs WHERE id=$1', [id]);

/** Ends a run that Cloud gives up on. A device that may have it is told to stop it, and what it reports later changes nothing. */
export async function failRun(
    tx: BackendTransaction,
    run: RunRow,
    failure: AutomationRunFailure,
    error: string,
    now: number,
    state: 'failed' | 'cancelled' = 'failed'
): Promise<void> {
    await changeRun(tx, run, { ...ENDED, state, failure, error, finishedAt: now }, now);
    if (run.sentAt !== null && failure !== 'run_lost') await requestStop(tx, run, error, now);
    await nextInLine(tx, run.automationId, now);
}

const ENDED = {
    waitSince: null,
    waitReason: null,
    waitText: null,
    startUntil: null,
    nextTryAt: null,
    askedAt: null,
    questionId: null,
    askedIds: null,
} as const;

/** Lets as many runs out of the line as may work at once, the oldest first. `waited`: they stood behind others, so their hour begins with their turn. */
export async function nextInLine(tx: BackendTransaction, automationId: string, now: number, waited = true) {
    const { n } = (await queryOne<{ n: number }>(
        tx,
        `SELECT COUNT(*) AS n FROM automation_runs WHERE "automationId"=$1 AND "finishedAt" IS NULL AND state<>'queued'`,
        [automationId]
    ))!;
    if (n >= MAX_PARALLEL_AUTOMATION_RUNS) return;
    const next = await queryAll<RunRow>(
        tx,
        `SELECT * FROM automation_runs WHERE "automationId"=$1 AND state='queued' ORDER BY position LIMIT ${MAX_PARALLEL_AUTOMATION_RUNS - n}`,
        [automationId]
    );
    for (const run of next)
        await changeRun(
            tx,
            run,
            {
                state: 'waiting_device',
                waitSince: now,
                startUntil: Math.max(
                    (waited ? now : run.plannedAt) + AUTOMATION_START_WINDOW_MS,
                    now + SHORTEST_WINDOW_MS
                ),
                nextTryAt: now,
            },
            now
        );
}

/** Ends the runs of an automation that no device has confirmed yet, and answers how many. Switched off, it keeps those that a person started. */
export async function endWaitingRuns(
    tx: BackendTransaction,
    automationId: string,
    why: 'deleted' | 'switched_off',
    now: number
): Promise<number> {
    const isOff = why === 'switched_off';
    const waiting = await queryAll<RunRow>(
        tx,
        `SELECT * FROM automation_runs WHERE "automationId"=$1 AND "finishedAt" IS NULL AND "takenAt" IS NULL ${isOff ? `AND "triggerType"<>'manual'` : ''} ORDER BY position`,
        [automationId]
    );
    // The line goes first, so nobody steps out of it.
    for (const run of waiting.sort((a, b) => Number(b.state === 'queued') - Number(a.state === 'queued')))
        if (isOff) await failRun(tx, run, 'switched_off', 'The automation was switched off', now, 'cancelled');
        else await failRun(tx, run, 'automation_changed', 'The automation was deleted', now);
    return waiting.length;
}

/** What a run takes from the version it works by. */
const fromVersion = (automation: AutomationRow, { document }: StoredVersion) => ({
    name: automation.name,
    version: automation.version,
    machineId: document.where!.device!,
    folderId: document.where!.folder ?? null,
    stepsTotal: flattenAutomationSteps(document.flow).length,
});

/**
 * Gives a run the newest version, which the caller knows to be verified. One that has left for its device keeps its version: the device may have it already, and an ID
 * never stands for two documents.
 */
export async function takeNewestVersion(
    tx: BackendTransaction,
    run: RunRow,
    automation: AutomationRow,
    now: number
): Promise<RunRow> {
    if (run.version === automation.version || run.sentAt !== null) return run;
    const changes = fromVersion(automation, await versionOf(tx, automation.id, automation.version));
    await changeRun(tx, run, changes, now);
    return { ...run, ...changes };
}

/** The event of a run: what it takes to reply, and what people read. */
export interface RunEvent {
    connectionId: string;
    subject: IntegrationSubject;
    shown: AutomationRunEvent;
}

/** What a run is made of, beside its automation. */
export interface NewRun {
    trigger: AutomationRunTrigger;
    task?: Pick<BackendTask, 'id' | 'key' | 'title'>;
    event?: RunEvent;
    depth?: number;
    causedBy?: string | null;
    outsider?: boolean;
}

/** What runs are "about the same" by. */
export const subjectKeyOf = ({ task, event }: Pick<NewRun, 'task' | 'event'>): string | null =>
    task?.id ?? (event ? `${event.connectionId}:${event.subject.id}` : null);

/** Something that happened started the run, for a query on `automation_runs`. These have a line of their own. */
export const IS_TRIGGERED = `"triggerType" IN ('task','event')`;

/** Whether a new run takes the place of the one before about the same subject, as the engine does for everything with one subject. */
export const replaces = ({ where }: AutomationDocument) => where?.chat === 'same' || where?.overlap === 'cancel';

/**
 * Whether the run goes on in a chat where a run of an outsider was. The words of strangers are in it still, so every later run there has their trust. The device picks the
 * chat of the last run about the same, and Cloud counts every earlier one.
 */
export const isInChatOfOutsider = async (
    tx: BackendTransaction,
    { id, automationId, subjectKey, machineId }: RunRow,
    { where }: AutomationDocument
): Promise<boolean> =>
    where?.chat === 'same' &&
    (await queryOne(
        tx,
        `SELECT 1 FROM automation_runs WHERE "automationId"=$1 AND "machineId"=$2 AND COALESCE("subjectKey",'')=$3 AND id<>$4
            AND "sentAt" IS NOT NULL AND outsider=1 LIMIT 1`,
        [automationId, machineId, subjectKey ?? '', id]
    )) !== null;

/** Makes a run and puts it in line. With `no` it is kept as one that failed at once, so people see that it did not start. */
export async function createRun(
    tx: BackendTransaction,
    automation: AutomationRow,
    version: StoredVersion,
    { trigger, task, event, depth = 1, causedBy = null, outsider = false }: NewRun,
    now: number,
    no?: { failure: AutomationRunFailure; error: string }
): Promise<string> {
    const id = `atr_${randomUUID()}`;
    const position = await grow(tx, automation.spaceId, 'runs');
    const made = fromVersion(automation, version);
    await tx.execute(
        `INSERT INTO automation_runs (id, "spaceId", "automationId", position, name, version, "machineId", "folderId", state, "triggerType",
            "plannedAt", "startedBy", "againOf", "stepsTotal", "deviceSeq", "createdAt", revision, "triggerWhen", "taskId", "taskKey", "taskTitle",
            depth, "causedBy", "subjectKey", event, outsider)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'queued',$9,$10,$11,$12,$13,0,$14,$4,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
        [
            id,
            automation.spaceId,
            automation.id,
            position,
            made.name,
            made.version,
            made.machineId,
            made.folderId,
            trigger.type,
            trigger.at,
            trigger.by ? JSON.stringify(trigger.by) : null,
            trigger.againOf ?? null,
            made.stepsTotal,
            now,
            trigger.when ? JSON.stringify(trigger.when) : null,
            task?.id ?? null,
            task?.key ?? null,
            task?.title ?? null,
            depth,
            causedBy,
            subjectKeyOf({ task, event }),
            event ? JSON.stringify(event) : null,
            Number(outsider),
        ]
    );
    const run = (await runById(tx, id))!;
    if (no) {
        await failRun(tx, run, no.failure, no.error, now);
        return id;
    }
    if (run.subjectKey !== null && replaces(version.document)) await replaceEarlier(tx, run, now);
    await nextInLine(tx, automation.id, now, false);
    return id;
}

const REPLACED = 'A newer run about the same subject took its place';

/** Ends the runs about the same subject that no device has, and has the others stopped. The device itself also waits for them before the new one begins. */
async function replaceEarlier(tx: BackendTransaction, run: RunRow, now: number): Promise<void> {
    const earlier = await queryAll<RunRow>(
        tx,
        `SELECT * FROM automation_runs WHERE "subjectKey"=$1 AND "automationId"=$2 AND id<>$3 AND "finishedAt" IS NULL ORDER BY position`,
        [run.subjectKey, run.automationId, run.id]
    );
    // The line goes first, so nobody steps out of it.
    for (const old of earlier.sort((a, b) => Number(b.state === 'queued') - Number(a.state === 'queued')))
        if (old.takenAt === null) await failRun(tx, old, 'replaced', REPLACED, now, 'cancelled');
        else if (old.cancelRequestedAt === null) {
            await requestStop(tx, old, REPLACED, now);
            await changeRun(tx, old, { cancelRequestedAt: now, failure: 'replaced' }, now);
        }
}

/** The task a word of a person names, by ID or key. Nothing when there is none. */
async function findTask(tx: BackendTransaction, spaceId: string, reference: string): Promise<TaskRow | undefined> {
    // Before the first look at its tasks a Space has no keys.
    if (!(await queryOne(tx, 'SELECT 1 FROM task_spaces WHERE "spaceId"=$1', [spaceId]))) return undefined;
    try {
        return await findTaskRow(tx, spaceId, reference);
    } catch (error) {
        if (error instanceof BackendError && error.code === 'not_found') return undefined;
        throw error;
    }
}

/**
 * The state people see. The device says `waiting_user` until it has the answer, and Cloud knows more: an answer that it has waits for the device, and one that the device
 * has taken lets the run go on.
 */
function shownState(run: Pick<RunRow, 'state' | 'askedAt' | 'answerId'>): AutomationRunState {
    if (run.state !== 'waiting_user') return run.state;
    if (run.answerId !== null) return 'waiting_device';
    return run.askedAt === null ? 'running' : run.state;
}

/** The run made last of each automation. */
export async function lastRunsOf(
    tx: BackendTransaction,
    automationIds: readonly string[]
): Promise<Map<string, NonNullable<AutomationListItem['lastRun']>>> {
    const rows = await queryAll<
        Pick<RunRow, 'id' | 'automationId' | 'state' | 'askedAt' | 'answerId' | 'createdAt' | 'finishedAt'>
    >(
        tx,
        `SELECT id, "automationId", state, "askedAt", "answerId", "createdAt", "finishedAt" FROM automation_runs r
         WHERE "automationId" IN (${automationIds.map((_, index) => `$${index + 1}`).join(',')})
           AND position=(SELECT MAX(position) FROM automation_runs o WHERE o."automationId"=r."automationId")`,
        automationIds
    );
    return new Map(
        rows.map(run => [
            run.automationId,
            {
                id: run.id,
                state: shownState(run),
                createdAt: run.createdAt,
                ...(run.finishedAt !== null && { finishedAt: run.finishedAt }),
            },
        ])
    );
}

const FILTERS: Record<AutomationRunFilter, string> = {
    active: '"finishedAt" IS NULL',
    waiting: `"finishedAt" IS NULL AND "callKey" IS NOT NULL`,
    finished: '"finishedAt" IS NOT NULL',
    failed: `state='failed'`,
};

/** The runs of automations: what people read and ask for, and what the runner decides. Nothing here talks to a device. */
export class BackendAutomationRuns {
    constructor(
        private readonly store: BackendStore,
        private readonly automations: BackendAutomationStore,
        private readonly isOnline: (machineId: string) => boolean,
        private readonly now: () => number = Date.now
    ) {}

    /* -------------------------------- Reading ------------------------------- */

    async revision(tx: BackendTransaction, spaceId: string): Promise<AutomationsRevision> {
        const counters = await queryOne<{ automations: number; runs: number }>(
            tx,
            'SELECT automations, runs FROM automation_spaces WHERE "spaceId"=$1',
            [spaceId]
        );
        const count = async (query: string) => (await queryOne<{ n: number }>(tx, query, [spaceId]))!.n;
        return {
            automations: counters?.automations ?? 0,
            runs: counters?.runs ?? 0,
            waitingRuns: await count(
                `SELECT COUNT(*) AS n FROM automation_runs WHERE "spaceId"=$1 AND ${FILTERS.waiting}`
            ),
            notVerified: await count(
                `SELECT COUNT(*) AS n FROM automations WHERE "spaceId"=$1 AND "deletedAt" IS NULL AND ("verifiedVersion" IS NULL OR "verifiedVersion"<>version)`
            ),
            now: this.now(),
        };
    }

    async list(
        tx: BackendTransaction,
        spaceId: string,
        query: { automation?: string; task?: string; filter?: AutomationRunFilter; cursor?: string; limit: number }
    ): Promise<AutomationRunsList> {
        const before = query.cursor === undefined ? Number.MAX_SAFE_INTEGER : Number(query.cursor);
        if (!Number.isSafeInteger(before) || before < 0) throw new BackendError('invalid', 'The cursor is not valid');
        // A task that is gone is known by its ID only.
        const taskId = query.task && ((await findTask(tx, spaceId, query.task))?.id ?? query.task);
        const only = Object.entries({ automationId: query.automation, taskId }).filter(([, id]) => id !== undefined);
        const rows = await queryAll<RunRow>(
            tx,
            `SELECT * FROM automation_runs WHERE "spaceId"=$1 AND position<$2
                ${only.map(([field], index) => `AND "${field}"=$${index + 3}`).join(' ')} ${query.filter ? `AND ${FILTERS[query.filter]}` : ''}
             ORDER BY position DESC LIMIT ${query.limit + 1}`,
            [spaceId, before, ...only.map(([, id]) => id!)]
        );
        const page = rows.slice(0, query.limit);
        const runs: AutomationRunListItem[] = [];
        for (const row of page) runs.push(await this.item(tx, row));
        return { runs, nextCursor: rows.length > query.limit ? String(page.at(-1)!.position) : null };
    }

    async require(tx: BackendTransaction, spaceId: string, id: string): Promise<RunRow> {
        const run = await runById(tx, id);
        if (run?.spaceId !== spaceId) throw new BackendError('not_found', 'Run not found');
        return run;
    }

    async item(tx: BackendTransaction, run: RunRow): Promise<AutomationRunListItem> {
        const known = await queryOne<{ machineName: string; deletedAt: number | null }>(
            tx,
            'SELECT m.name AS "machineName", a."deletedAt" FROM automations a JOIN machines m ON m.id=$2 WHERE a.id=$1',
            [run.automationId, run.machineId]
        );
        const report = run.report === null ? undefined : (JSON.parse(run.report) as AutomationRunReport);
        const by = run.startedBy === null ? undefined : (JSON.parse(run.startedBy) as AutomationAuthor);
        const event = run.event === null ? undefined : (JSON.parse(run.event) as RunEvent).shown;
        const checkout = run.checkout === null ? undefined : (JSON.parse(run.checkout) as AutomationCheckout);
        const wait = await this.waitOf(tx, run, report);
        const error = run.error ?? report?.error;
        const steps = report?.steps ?? [];
        return {
            id: run.id,
            spaceId: run.spaceId,
            automation: {
                id: run.automationId,
                name: run.name,
                version: run.version,
                ...(known?.deletedAt != null && { deleted: true }),
            },
            state: shownState(run),
            trigger: {
                type: run.triggerType,
                at: run.plannedAt,
                ...(by && { by }),
                ...(run.againOf !== null && { againOf: run.againOf }),
                ...(run.triggerWhen !== null && { when: JSON.parse(run.triggerWhen) as AutomationTaskConditions }),
                ...(event && { event: { ...event, ...(event.text && { text: event.text.slice(0, LISTED_TEXT) }) } }),
                ...(run.outsider && { outsider: true as const }),
                ...(run.causedBy !== null && { causedBy: run.causedBy }),
            },
            ...(run.taskId !== null && { task: await this.taskOf(tx, run, run.taskId) }),
            ...(wait && { wait }),
            device: {
                machineId: run.machineId,
                name: known?.machineName ?? '',
                online: this.isOnline(run.machineId),
            },
            stepsTotal: run.stepsTotal,
            stepsDone: steps.filter(({ state }) => state === 'succeeded' || state === 'failed' || state === 'skipped')
                .length,
            currentSteps:
                run.finishedAt !== null
                    ? []
                    : steps.flatMap(({ stepId, name, state }, index) =>
                          state === 'running' || state === 'waiting_user' || state === 'retrying'
                              ? [{ stepId, ...(name && { name }), index }]
                              : []
                      ),
            ...(report?.result && run.state === 'succeeded' && { result: report.result }),
            ...(error && run.finishedAt !== null && { error }),
            ...(run.failure && { failure: run.failure }),
            ...(run.note && { note: run.note }),
            ...(checkout && {
                checkout: { commit: checkout.commit, ...(checkout.isForeign && { isForeign: true as const }) },
            }),
            ...(run.cancelRequestedAt !== null && { cancelRequestedAt: run.cancelRequestedAt }),
            ...(run.cancelledBy !== null && { cancelledBy: JSON.parse(run.cancelledBy) as AutomationAuthor }),
            pullRequests: await this.pullRequestsOf(tx, run, report),
            ...(report?.usage && { usage: report.usage }),
            workMs: report?.workMs ?? 0,
            createdAt: run.createdAt,
            ...(run.startedAt !== null && { startedAt: run.startedAt }),
            ...(run.finishedAt !== null && { finishedAt: run.finishedAt }),
            ...(run.reportedAt !== null && { reportedAt: run.reportedAt }),
            revision: run.revision,
        };
    }

    /** The task of a run in today's words, or in the last known ones when it is gone. */
    async taskOf(
        tx: BackendTransaction,
        run: Pick<RunRow, 'taskKey' | 'taskTitle'>,
        id: string
    ): Promise<AutomationRunTask> {
        const task = await queryOne<{ title: string; number: number; prefix: string }>(
            tx,
            'SELECT t.title, t.number, s.prefix FROM tasks t JOIN task_spaces s ON s."spaceId"=t."spaceId" WHERE t.id=$1',
            [id]
        );
        return task
            ? { id, key: `${task.prefix}-${task.number}`, title: task.title }
            : { id, key: run.taskKey!, title: run.taskTitle!, deleted: true };
    }

    private async pullRequestsOf(
        tx: BackendTransaction,
        run: RunRow,
        report: AutomationRunReport | undefined
    ): Promise<AutomationRunListItem['pullRequests']> {
        if (!report || report.pullRequests.length === 0) return [];
        const folders = await readSpaceFolders(tx, run.spaceId);
        const folder = run.folderId === null ? folders[0] : folders.find(({ id }) => id === run.folderId);
        const host = folder?.git ? hostOfFolder(folder.git.url) : undefined;
        return report.pullRequests.map(each => pullRequestLink(each, host));
    }

    private async waitOf(
        tx: BackendTransaction,
        run: RunRow,
        report: AutomationRunReport | undefined
    ): Promise<AutomationRunWait | undefined> {
        if (run.state === 'queued') {
            const { n } = (await queryOne<{ n: number }>(
                tx,
                `SELECT COUNT(*) AS n FROM automation_runs WHERE "automationId"=$1 AND state='queued' AND position<$2`,
                [run.automationId, run.position]
            ))!;
            return { for: 'line', since: run.createdAt, ahead: n };
        }
        if (run.state === 'waiting_device' && run.waitReason)
            return {
                for: 'device',
                since: run.waitSince!,
                until: run.startUntil!,
                reason: run.waitReason,
                ...(run.waitText && { text: run.waitText }),
            };
        if (run.askedAt === null || run.cancelRequestedAt !== null) return undefined;
        const answer = run.answerId === null ? undefined : await answerById(tx, run.answerId);
        if (answer) return { for: 'answer', since: answer.answeredAt, answer: answerCopy(answer) };
        return { for: 'person', ...report?.wait, since: run.askedAt };
    }

    async detail(tx: BackendTransaction, spaceId: string, id: string): Promise<AutomationRunDetail> {
        const run = await this.require(tx, spaceId, id);
        const { document, names } = await versionToShow(tx, { id: run.automationId, name: run.name }, run.version);
        const report = run.report === null ? undefined : (JSON.parse(run.report) as AutomationRunReport);
        return {
            ...(await this.item(tx, run)),
            document: shown(document, await placesOf(tx, this.store, spaceId), names),
            steps:
                report?.steps ??
                flattenAutomationSteps(document.flow).map(({ id: stepId, kind, name }) => ({
                    stepId,
                    kind,
                    ...(name && { name }),
                    state: 'pending',
                    attempts: 0,
                })),
            answers: await answersOf(tx, run.id),
            ...(report && { projectId: report.projectId, ...(report.git && { git: report.git }) }),
        };
    }

    /* ------------------------------- By people ------------------------------ */

    async start(
        tx: BackendTransaction,
        by: AutomationAuthor,
        spaceId: string,
        automationId: string,
        { task: reference, again, agent }: { task?: string; again?: RunRow; agent?: AskingAgent } = {}
    ): Promise<AutomationRunListItem> {
        const automation = await automationOf(tx, spaceId, automationId);
        const version = await this.automations.assertReady(tx, automation);
        if (reference === undefined && version.document.triggers.every(({ type }) => type === 'task'))
            throw refusal('task_needed', 'This automation starts from a task, so name one');
        const task = reference === undefined ? undefined : await this.taskToWorkOn(tx, spaceId, reference);
        const { n } = (await queryOne<{ n: number }>(
            tx,
            `SELECT COUNT(*) AS n FROM automation_runs WHERE "automationId"=$1 AND state='queued' AND NOT (${IS_TRIGGERED})`,
            [automationId]
        ))!;
        if (n >= MAX_RUNS_IN_LINE) throw refusal('too_many', 'Too many runs of this automation are in line');
        const now = this.now();
        const trigger: AutomationRunTrigger = { type: 'manual', at: now, by, ...(again && { againOf: again.id }) };
        const chain = chainOf(agent ? await originOf(tx, agent) : []);
        const id = await createRun(
            tx,
            automation,
            version,
            {
                trigger,
                ...(task && { task }),
                ...(again?.event && { event: JSON.parse(again.event) as RunEvent }),
                ...chain,
                // A person repeats it, and what it works on comes from the same people still.
                outsider: chain.outsider || Boolean(again?.outsider),
            },
            now,
            chainLimit(chain.depth)
        );
        return this.item(tx, (await runById(tx, id))!);
    }

    private async taskToWorkOn(tx: BackendTransaction, spaceId: string, reference: string) {
        const row = await findTask(tx, spaceId, reference);
        if (!row) throw new BackendError('not_found', `Task ${reference} not found`);
        if ((await taskArchivedAt(tx, row.id)) !== null)
            throw new BackendError('invalid', 'The task is archived: restore it first');
        return { id: row.id, key: `${await spacePrefix(tx, spaceId)}-${row.number}`, title: row.title };
    }

    async again(tx: BackendTransaction, by: AutomationAuthor, spaceId: string, id: string, agent?: AskingAgent) {
        const run = await this.require(tx, spaceId, id);
        if (run.taskId !== null && !(await queryOne(tx, 'SELECT 1 FROM tasks WHERE id=$1', [run.taskId])))
            throw refusal('task_missing', 'The task was deleted');
        return this.start(tx, by, spaceId, run.automationId, {
            again: run,
            ...(run.taskId !== null && { task: run.taskId }),
            ...(agent && { agent }),
        });
    }

    /**
     * What no device has ends now. Otherwise the device is told, now or when it is back, and it says when the run has stopped. Asked again after a minute, Cloud stops waiting
     * for that: the run is closed here, and the device is still told.
     */
    async cancel(
        tx: BackendTransaction,
        by: AutomationAuthor,
        spaceId: string,
        id: string
    ): Promise<AutomationRunListItem> {
        const run = await this.require(tx, spaceId, id);
        if (run.finishedAt !== null) throw refusal('run_state', 'The run has ended');
        const now = this.now();
        const cancelled: Changes = {
            cancelRequestedAt: run.cancelRequestedAt ?? now,
            cancelledBy: run.cancelledBy ?? JSON.stringify(by),
        };
        if (run.sentAt !== null) await requestStop(tx, run, `Cancelled by ${by.name}`, now);
        if (run.takenAt === null) {
            await changeRun(tx, run, { ...ENDED, ...cancelled, state: 'cancelled', finishedAt: now }, now);
            await nextInLine(tx, run.automationId, now);
        } else if (run.cancelRequestedAt === null) await changeRun(tx, run, cancelled, now);
        else if (Math.abs(now - run.cancelRequestedAt) > AUTOMATION_CLOSE_AFTER_MS) {
            await changeRun(tx, run, { ...ENDED, state: 'cancelled', note: 'may_still_run', finishedAt: now }, now);
            await nextInLine(tx, run.automationId, now);
        }
        return this.item(tx, (await runById(tx, id))!);
    }

    /** A person answers the question of a run in the app. Another service that brings answers has its own caller of `answerRun`. */
    async answer(
        tx: BackendTransaction,
        { userId, name }: AutomationAuthor,
        spaceId: string,
        id: string,
        answer: AutomationAnswer
    ): Promise<AutomationRunListItem> {
        const run = await this.require(tx, spaceId, id);
        await answerRun(tx, run, answer, { by: { userId, name }, source: 'app' }, this.now());
        return this.item(tx, (await runById(tx, id))!);
    }

    /* ------------------------------- Schedules ------------------------------ */

    /** What is planned, tried or given up later than it can be from now, after the clock of Cloud went back. */
    private async lateTimes(tx: BackendTransaction) {
        const now = this.now();
        const schedules = (
            await queryAll<{ automationId: string; position: number; schedule: string; nextAt: number }>(
                tx,
                'SELECT "automationId", position, schedule, "nextAt" FROM automation_schedules WHERE "nextAt">$1',
                [now]
            )
        )
            .map(each => ({
                ...each,
                at: bounded(JSON.parse(each.schedule) as AutomationScheduleTrigger, each.nextAt, now),
            }))
            .filter(({ at, nextAt }) => at !== nextAt);
        const runs = await queryAll<RunRow>(
            tx,
            `SELECT * FROM automation_runs WHERE "finishedAt" IS NULL AND state='waiting_device' AND ("startUntil">$1 OR "nextTryAt">$1)`,
            [now + AUTOMATION_START_WINDOW_MS]
        );
        const push = await queryOne(tx, 'SELECT 1 FROM automation_calls WHERE "pushAt">$1 LIMIT 1', [
            now + AUTOMATION_PUSH_DELAY_MS,
        ]);
        return { schedules, runs, hasPushes: push !== null };
    }

    async hasLateTimes(tx: BackendTransaction): Promise<boolean> {
        const { schedules, runs, hasPushes } = await this.lateTimes(tx);
        return schedules.length > 0 || runs.length > 0 || hasPushes;
    }

    async boundTimes(tx: BackendTransaction): Promise<void> {
        const now = this.now();
        const { schedules, runs } = await this.lateTimes(tx);
        for (const { automationId, position, at } of schedules) {
            await tx.execute('UPDATE automation_schedules SET "nextAt"=$3 WHERE "automationId"=$1 AND position=$2', [
                automationId,
                position,
                at,
            ]);
            const automation = await queryOne<{ spaceId: string }>(
                tx,
                'SELECT "spaceId" FROM automations WHERE id=$1',
                [automationId]
            );
            await grow(tx, automation!.spaceId, 'automations');
        }
        const last = now + AUTOMATION_START_WINDOW_MS;
        for (const run of runs)
            await changeRun(tx, run, { startUntil: Math.min(run.startUntil ?? last, last), nextTryAt: now }, now);
        await tx.execute('UPDATE automation_calls SET "pushAt"=$1 WHERE "pushAt">$2', [
            now,
            now + AUTOMATION_PUSH_DELAY_MS,
        ]);
    }

    async dueAutomations(tx: BackendTransaction): Promise<string[]> {
        return (
            await queryAll<{ id: string }>(
                tx,
                'SELECT DISTINCT "automationId" AS id FROM automation_schedules WHERE "nextAt"<=$1',
                [this.now()]
            )
        ).map(({ id }) => id);
    }

    /**
     * Moves the schedules of one automation whose time has come and makes their run, in the one transaction of the caller, so a crash between the two leaves neither.
     * Times that came together, or that were missed, make one run. None is made while an earlier one has not reached a device yet.
     */
    async fireSchedules(tx: BackendTransaction, automationId: string): Promise<string | undefined> {
        const now = this.now();
        const due = await queryAll<{ position: number; schedule: string; nextAt: number }>(
            tx,
            'SELECT position, schedule, "nextAt" FROM automation_schedules WHERE "automationId"=$1 AND "nextAt"<=$2',
            [automationId, now]
        );
        if (due.length === 0) return undefined;
        let at = 0;
        for (const { position, schedule, nextAt } of due) {
            const { plannedAt, next } = fire(JSON.parse(schedule) as AutomationScheduleTrigger, nextAt, now);
            at = Math.max(at, plannedAt);
            if (next === null)
                await tx.execute('DELETE FROM automation_schedules WHERE "automationId"=$1 AND position=$2', [
                    automationId,
                    position,
                ]);
            else
                await tx.execute(
                    'UPDATE automation_schedules SET "nextAt"=$3 WHERE "automationId"=$1 AND position=$2',
                    [automationId, position, next]
                );
        }
        const automation = (await queryOne<AutomationRow>(tx, 'SELECT * FROM automations WHERE id=$1', [
            automationId,
        ]))!;
        await grow(tx, automation.spaceId, 'automations');
        if (!automation.enabled || automation.deletedAt !== null || !isVerified(automation)) return undefined;
        const version = await readableVersion(tx, automation);
        if (!version || missingPlace(version.document, await placesOf(tx, this.store, automation.spaceId)))
            return undefined;
        const earlier = await queryOne(
            tx,
            `SELECT 1 FROM automation_runs WHERE "automationId"=$1 AND "triggerType"='schedule' AND "finishedAt" IS NULL AND "takenAt" IS NULL`,
            [automationId]
        );
        if (earlier) return undefined;
        return createRun(tx, automation, version, { trigger: { type: 'schedule', at } }, now);
    }

    /* -------------------------------- Reports ------------------------------- */

    /**
     * Takes what a device said about a run. It counts only from the device the run was sent to, for a run that is still open and when it is newer than what is known:
     * anything late, repeated or out of order changes nothing. Answers whether it counted.
     */
    async report(tx: BackendTransaction, machineId: string, report: AutomationRunReport): Promise<boolean> {
        const run = await runById(tx, report.runId);
        if (!run || run.machineId !== machineId || run.takenAt === null || run.finishedAt !== null) return false;
        if (report.seq <= run.deviceSeq) return false;
        // These two are Cloud's own words for a run that no device has.
        if (report.state === 'queued' || report.state === 'waiting_device') return false;
        const now = this.now();
        const ended = isTerminalAutomationRunState(report.state);
        // The clock of a device can be wrong, and how long a run is kept must not hang on it.
        const within = (time: number) => Math.min(now, Math.max(run.createdAt, time));
        // A script that broke off with the restart of its device fails there before the stop arrives. Somebody had cancelled the run by then, and that is how it ended.
        const isCancelled = report.state === 'failed' && run.cancelRequestedAt !== null;
        await takeAnswered(tx, run, report, now);
        await keepChats(tx, run, report);
        await keepLinks(tx, run, report);
        const waits = !ended && report.state !== 'stopping';
        // A device that waits for a person always says since when.
        const asked = waits
            ? (report.wait ?? (report.state === 'waiting_user' ? { since: now } : undefined))
            : undefined;
        const questionId = (asked && 'question' in asked && asked.question?.questionId) || null;
        await changeRun(
            tx,
            run,
            {
                state: isCancelled ? 'cancelled' : report.state,
                askedAt: asked ? within(asked.since) : null,
                questionId,
                askedIds: withAsked(run, questionId),
                deviceSeq: report.seq,
                report: JSON.stringify(report),
                reportedAt: now,
                // What the report says of itself is new, and a message that was lost stays lost.
                note: run.note === 'message_lost' ? run.note : null,
                // Asked to make room for a newer one, it may still have ended by itself.
                failure: ended && report.state !== 'cancelled' && !isCancelled ? null : run.failure,
                startedAt: within(report.startedAt ?? run.startedAt ?? run.takenAt),
                finishedAt: ended ? within(report.finishedAt ?? now) : null,
            },
            now
        );
        if (ended) await nextInLine(tx, run.automationId, now);
        return true;
    }

    /** The device said something about the run that cannot be read. What is known stays, and the run says that there is more. */
    async unreadable(tx: BackendTransaction, machineId: string, id: string): Promise<void> {
        const run = await runById(tx, id);
        if (!run || run.machineId !== machineId || run.takenAt === null || run.finishedAt !== null || run.note) return;
        await changeRun(tx, run, { note: 'report_unreadable' }, this.now());
    }

    /* -------------------------------- Cleanup ------------------------------- */

    /** Some finished runs that are past their time or too many, the oldest first. */
    private async oldRuns(tx: BackendTransaction): Promise<{ id: string; spaceId: string }[]> {
        const old = await queryAll<{ id: string; spaceId: string }>(
            tx,
            `SELECT id, "spaceId" FROM automation_runs WHERE "finishedAt"<$1 ORDER BY "finishedAt" LIMIT ${CLEAN_UP_STEP}`,
            [this.now() - AUTOMATION_RUN_RETENTION_DAYS * DAY]
        );
        if (old.length > 0) return old;
        const full = await queryOne<{ automationId: string; n: number }>(
            tx,
            `SELECT "automationId", COUNT(*) AS n FROM automation_runs WHERE "finishedAt" IS NOT NULL
             GROUP BY "automationId" HAVING COUNT(*)>${MAX_FINISHED_AUTOMATION_RUNS} LIMIT 1`
        );
        if (!full) return [];
        return queryAll<{ id: string; spaceId: string }>(
            tx,
            `SELECT id, "spaceId" FROM automation_runs WHERE "automationId"=$1 AND "finishedAt" IS NOT NULL
             ORDER BY position LIMIT ${Math.min(CLEAN_UP_STEP, full.n - MAX_FINISHED_AUTOMATION_RUNS)}`,
            [full.automationId]
        );
    }

    async hasOldRuns(tx: BackendTransaction): Promise<boolean> {
        return (await this.oldRuns(tx)).length > 0;
    }

    async removeOldRuns(tx: BackendTransaction): Promise<void> {
        const old = await this.oldRuns(tx);
        if (old.length === 0) return;
        for (const table of ['automation_answers', 'automation_calls', 'automation_chats', 'automation_run_links'])
            await tx.execute(
                `DELETE FROM ${table} WHERE "runId" IN (${old.map((_, index) => `$${index + 1}`).join(',')})`,
                old.map(({ id }) => id)
            );
        await tx.execute(
            `DELETE FROM automation_runs WHERE id IN (${old.map((_, index) => `$${index + 1}`).join(',')})`,
            old.map(({ id }) => id)
        );
        for (const spaceId of new Set(old.map(each => each.spaceId))) await grow(tx, spaceId, 'runs');
    }

    async hasTheRest(tx: BackendTransaction): Promise<boolean> {
        const before = [this.now() - AUTOMATION_RUN_RETENTION_DAYS * DAY];
        return (
            (await queryOne(tx, `${GONE_AUTOMATIONS} LIMIT 1`, before)) !== null ||
            (await queryOne(tx, `SELECT 1 FROM automation_stops WHERE ${UNHEARD_STOPS} LIMIT 1`, before)) !== null
        );
    }

    /** Removes deleted automations without any run left, and stops that nobody will ever hear. */
    async removeTheRest(tx: BackendTransaction): Promise<void> {
        const before = [this.now() - AUTOMATION_RUN_RETENTION_DAYS * DAY];
        await tx.execute(`DELETE FROM automation_versions WHERE "automationId" IN (${GONE_AUTOMATIONS})`, before);
        await tx.execute(`DELETE FROM automations WHERE id IN (${GONE_AUTOMATIONS})`, before);
        await tx.execute(`DELETE FROM automation_stops WHERE ${UNHEARD_STOPS}`, before);
    }
}
