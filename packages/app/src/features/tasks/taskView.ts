import { formatDateTime, formatRelativeTime } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { isClosedCategory, isTerminalRunStatus } from '@clowdy/protocol';

import { UNASSIGNED_ID } from './taskAssignees';

import type {
    Actor,
    Artifact,
    Chat,
    Run,
    RunId,
    RunTaskLink,
    Task,
    TaskId,
    TaskStatus,
    TaskStatusCategory,
} from '@clowdy/protocol';
import type { StatusTone } from '../../shared';
import type { TasksView } from '../../stores';

/* ---------------------------------- Runs ---------------------------------- */

const byCreatedAt = (a: Run, b: Run) => a.createdAt - b.createdAt || a.id.localeCompare(b.id);

/**
 * Every task's assigned runs (the orchestrators of the chats working on it), oldest first. A run that only created the task is not listed, and a run
 * assigned twice to one task is listed once.
 */
export function runsByTask(links: Iterable<RunTaskLink>, runs: ReadonlyMap<RunId, Run>): Map<TaskId, Run[]> {
    const byTask = new Map<TaskId, Map<RunId, Run>>();

    for (const { runId, taskId, relation } of links) {
        const run = runs.get(runId);

        if (!run || relation !== 'assigned') continue;

        byTask.set(taskId, (byTask.get(taskId) ?? new Map<RunId, Run>()).set(runId, run));
    }

    return new Map([...byTask].map(([taskId, taskRuns]) => [taskId, [...taskRuns.values()].sort(byCreatedAt)]));
}

/**
 * How a run is named to the person (`runLabel` over the project's chats, `useRunLabel`). The views take it from their caller: a run's own `name` is the
 * daemon's number (`Orchestrator 41`), which says nothing, so nothing in here falls back to it.
 */
export type RunNamer = (run: Run) => string;

/** The runs executing the task right now: what a card shows and what blocks another start. */
export function activeExecutors(taskRuns: readonly Run[] = []): Run[] {
    return taskRuns.filter(run => !isTerminalRunStatus(run.status));
}

/** Why "Start" is unavailable, or `null` when it is. The daemon allows one executing run per task. */
export function startBlockedReason(taskRuns: readonly Run[] | undefined, nameOf: RunNamer): string | null {
    const active = activeExecutors(taskRuns);

    if (active.length === 0) return null;

    return active.length === 1
        ? `${nameOf(active[0])} is already working on this task`
        : `${active.length} agents are already working on this task`;
}

/* --------------------------------- Filters -------------------------------- */

/** What the screen's search and Filter narrow the tasks to. In each facet, nothing chosen means no narrowing by it; within a facet the choices are alternatives. */
export interface TaskFilter {
    query: string;
    statusIds: readonly string[];
    /** Member ids, and `UNASSIGNED_ID` for a task nobody is assigned to. */
    assigneeIds: readonly string[];
    /** A task needs one of these labels. */
    labelIds: readonly string[];
}

export const NO_FILTER: TaskFilter = { query: '', statusIds: [], assigneeIds: [], labelIds: [] };

/** How many of the popover's facets (status, assignee, labels) are narrowing the list: what the Filter button counts. The search box is not one of them. */
export function facetCount(filter: TaskFilter): number {
    return (
        Number(filter.statusIds.length > 0) + Number(filter.assigneeIds.length > 0) + Number(filter.labelIds.length > 0)
    );
}

export function isFiltering(filter: TaskFilter): boolean {
    return facetCount(filter) > 0 || filter.query.trim() !== '';
}

/** The tasks the filter lets through, in the order given. */
export function filterTasks(tasks: readonly Task[], filter: TaskFilter): Task[] {
    const query = filter.query.trim().toLowerCase();
    const statusIds = new Set(filter.statusIds);
    const assigneeIds = new Set(filter.assigneeIds);
    const labelIds = new Set(filter.labelIds);

    return tasks.filter(
        task =>
            (!query || `${task.key} ${task.title} ${task.description}`.toLowerCase().includes(query)) &&
            (statusIds.size === 0 || statusIds.has(task.statusId)) &&
            (assigneeIds.size === 0 || assigneeIds.has(task.assigneeUserId ?? UNASSIGNED_ID)) &&
            (labelIds.size === 0 || (task.labelIds ?? []).some(id => labelIds.has(id)))
    );
}

/** How many of the tasks each option of the filter would match, by status, assignee (`UNASSIGNED_ID` for nobody) and label: the counts beside the options. */
export function facetCounts(tasks: readonly Task[]): {
    statuses: Map<string, number>;
    assignees: Map<string, number>;
    labels: Map<string, number>;
} {
    const statuses = new Map<string, number>();
    const assignees = new Map<string, number>();
    const labels = new Map<string, number>();
    const add = (counts: Map<string, number>, id: string) => counts.set(id, (counts.get(id) ?? 0) + 1);

    for (const task of tasks) {
        add(statuses, task.statusId);
        add(assignees, task.assigneeUserId ?? UNASSIGNED_ID);

        for (const labelId of new Set(task.labelIds)) add(labels, labelId);
    }

    return { statuses, assignees, labels };
}

export function groupByStatus(tasks: readonly Task[]): Map<string, Task[]> {
    const groups = new Map<string, Task[]>();

    for (const task of tasks) {
        const group = groups.get(task.statusId);

        if (group) group.push(task);
        else groups.set(task.statusId, [task]);
    }

    return groups;
}

/** The board's columns: a column per status in workflow order, with the tasks of that status. A task whose status is gone sits in none. */
export function boardColumns(
    statuses: readonly TaskStatus[],
    tasks: readonly Task[]
): { status: TaskStatus; tasks: Task[] }[] {
    const byStatus = groupByStatus(tasks);

    return statuses.map(status => ({ status, tasks: byStatus.get(status.id) ?? [] }));
}

/**
 * The ids the cursor walks, in the order the view draws them: the board's columns in workflow order, or the list's one column in the order it is given.
 * `tasks` is what the view shows: a board's tasks in any order (the columns group them), and the tree list's rows top to bottom with the insides of folded rows left out,
 * which is the order the cursor must walk (`scopeContent` makes both).
 */
export function taskGrid(view: TasksView, tasks: readonly Task[], statuses: readonly TaskStatus[]): TaskId[][] {
    if (view === 'board') return boardColumns(statuses, tasks).map(column => column.tasks.map(task => task.id));

    return [tasks.map(task => task.id)];
}

/* ------------------------------- Dependencies ------------------------------ */

/**
 * The tasks `taskId` may still depend on: not itself, not one it already depends on, and none that would close a
 * loop (a task that depends on it, directly or through others). Without `taskId` (a task not created yet) only
 * `taken` is left out.
 */
export function dependencyCandidates(
    tasks: readonly Task[],
    { taskId, taken }: { taskId?: TaskId; taken: readonly TaskId[] }
): Task[] {
    const dependents = new Set<TaskId>(taskId ? [taskId] : []);
    let grew = taskId !== undefined;

    while (grew) {
        grew = false;

        for (const task of tasks) {
            if (!dependents.has(task.id) && task.dependsOn.some(id => dependents.has(id))) {
                dependents.add(task.id);
                grew = true;
            }
        }
    }

    return tasks.filter(task => !dependents.has(task.id) && !taken.includes(task.id));
}

/**
 * The tasks that may still start to depend on `taskId`: not itself, none that already does, and none it depends on,
 * directly or through others, because that would close a loop the other way round.
 */
export function blockingCandidates(tasks: readonly Task[], { taskId }: { taskId: TaskId }): Task[] {
    const byId = new Map(tasks.map(task => [task.id, task]));
    const upstream = new Set<TaskId>();
    const pending = [...(byId.get(taskId)?.dependsOn ?? [])];

    for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
        if (upstream.has(id)) continue;

        upstream.add(id);
        pending.push(...(byId.get(id)?.dependsOn ?? []));
    }

    return tasks.filter(task => task.id !== taskId && !upstream.has(task.id) && !task.dependsOn.includes(taskId));
}

/** What the "blocked by" picker lists for a task: the tasks it depends on (to remove) and those it may still depend on (to add), in task order. */
export function blockedByOptions(tasks: readonly Task[], task: Pick<Task, 'id' | 'dependsOn'>): Task[] {
    const listed = new Set([
        ...task.dependsOn,
        ...dependencyCandidates(tasks, { taskId: task.id, taken: task.dependsOn }).map(({ id }) => id),
    ]);

    return tasks.filter(({ id }) => listed.has(id));
}

/** What the "blocking" picker lists for a task: the tasks that depend on it (to remove) and those that may start to (to add), in task order. */
export function blockingOptions(tasks: readonly Task[], task: Pick<Task, 'id'>): Task[] {
    const listed = new Set(
        [
            ...tasks.filter(({ dependsOn }) => dependsOn.includes(task.id)),
            ...blockingCandidates(tasks, { taskId: task.id }),
        ].map(({ id }) => id)
    );

    return tasks.filter(({ id }) => listed.has(id));
}

/**
 * Whether a dependency no longer holds its dependents back, and what to call it: a closed task is resolved, Done or Canceled alike, as the daemon counts it
 * (`isClosedCategory`). A task whose status the workflow lost counts as not done.
 */
export function dependencyState(category: TaskStatusCategory | undefined): {
    resolved: boolean;
    label: string;
} {
    if (category === undefined || !isClosedCategory(category))
        return {
            resolved: false,
            get label() {
                return m.desktop_workspace_not_done_text();
            },
        };

    return { resolved: true, label: category === 'canceled' ? 'Canceled' : m.desktop_conversation_done() };
}

/** The dependency list with `id` taken out when it is there and added at the end when it is not. `task.update` replaces the whole list, so this is what to send. */
export function toggleDependency(dependsOn: readonly TaskId[], id: TaskId): TaskId[] {
    return dependsOn.includes(id) ? dependsOn.filter(candidate => candidate !== id) : [...dependsOn, id];
}

/* --------------------------------- Statuses -------------------------------- */

/** The status one step along the workflow from `statusId`, or nothing at either end and for a status the workflow no longer has. */
export function adjacentStatus(
    statuses: readonly TaskStatus[],
    statusId: string,
    step: 1 | -1
): TaskStatus | undefined {
    const index = statuses.findIndex(status => status.id === statusId);

    return index < 0 ? undefined : statuses[index + step];
}

/* --------------------------------- Sources -------------------------------- */

const PROVIDER_NAMES: Record<string, string> = { linear: 'Linear' };

export function providerName(provider: string): string {
    return PROVIDER_NAMES[provider] ?? provider.charAt(0).toUpperCase() + provider.slice(1);
}

/* --------------------------------- Activity -------------------------------- */

export interface Activity {
    id: string;
    at: number;
    text: string;
    /** More about the event: a run's report or error. */
    detail?: string;
    /** The run that did it, when a run did. */
    run?: Run;
}

const FINISHED_TEXT = {
    succeeded: m.desktop_task_activity_agent_finished,
    failed: m.desktop_task_activity_agent_failed,
    cancelled: m.desktop_task_activity_agent_cancelled,
    interrupted: m.desktop_task_activity_agent_interrupted,
};

function finishedMessage(run: Run, nameOf: RunNamer): string | undefined {
    switch (run.status) {
        case 'succeeded':
        case 'failed':
        case 'cancelled':
        case 'interrupted':
            return FINISHED_TEXT[run.status]({ name: nameOf(run) });
        default:
            return undefined;
    }
}

function createdText(actor: Actor, creator: Run | undefined, nameOf: RunNamer): string {
    switch (actor.kind) {
        case 'user':
            return m.desktop_workspace_you_created_the_task_text();
        case 'run':
            return creator
                ? m.desktop_task_activity_agent_created({ name: nameOf(creator) })
                : m.desktop_task_activity_unknown_agent_created();
        case 'provider':
            return m.desktop_task_activity_imported({ name: providerName(actor.provider) });
    }
}

/**
 * What happened to the task, newest first, derived from the task and the runs on it.
 */
export function taskActivity(
    task: Task,
    taskRuns: readonly Run[],
    runsById: ReadonlyMap<RunId, Run>,
    nameOf: RunNamer,
    limit = 5
): Activity[] {
    const activity: Activity[] = [];
    const creator = task.createdBy.kind === 'run' ? runsById.get(task.createdBy.runId) : undefined;

    activity.push({
        id: 'created',
        at: task.createdAt,
        text: createdText(task.createdBy, creator, nameOf),
        run: creator,
    });

    if (task.updatedAt - task.createdAt > 1000)
        activity.push({ id: 'updated', at: task.updatedAt, text: m.desktop_task_updated() });

    for (const run of taskRuns) {
        if (run.startedAt === undefined) {
            activity.push({
                id: `${run.id}:queued`,
                at: run.createdAt,
                text: m.desktop_task_activity_agent_waiting({ name: nameOf(run) }),
                run,
            });
        } else {
            activity.push({
                id: `${run.id}:started`,
                at: run.startedAt,
                text: m.desktop_task_activity_agent_started({ name: nameOf(run) }),
                run,
            });
        }

        const finished = run.finishedAt !== undefined ? finishedMessage(run, nameOf) : undefined;
        if (run.finishedAt !== undefined && finished !== undefined) {
            activity.push({
                id: `${run.id}:finished`,
                at: run.finishedAt,
                text: finished,
                detail: run.error ?? run.result,
                run,
            });
        }
    }

    return activity.sort((a, b) => b.at - a.at).slice(0, limit);
}

/** `just now`, `2 minutes ago`, `yesterday`, then the date once it is a week old. */
export function formatAgo(at: number, now: number): string {
    const minutes = Math.round((now - at) / 60_000);

    if (minutes < 1) return m.desktop_workspace_just_now();

    if (minutes < 60) return formatRelativeTime(-minutes, 'minute', { numeric: 'auto' });

    const hours = Math.round(minutes / 60);

    if (hours < 24) return formatRelativeTime(-hours, 'hour', { numeric: 'auto' });

    const days = Math.round(hours / 24);

    return days < 7
        ? formatRelativeTime(-days, 'day', { numeric: 'auto' })
        : formatDateTime(at, { month: 'short', day: 'numeric' });
}

/* --------------------------------- Results --------------------------------- */

export interface ResultRow {
    id: string;
    kind: Artifact['kind'];
    title: string;
    /** Smaller text after the title: the change size, the commit. */
    meta?: string;
    /** A pill for rows that have a verdict. */
    verdict?: { label: string; tone: StatusTone };
    /** A document the row opens. */
    docPath?: string;
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const count = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);

function artifactRow(artifact: Artifact): ResultRow {
    const { id, kind, title, ref } = artifact;
    const row: ResultRow = { id, kind, title };

    if (kind === 'diff') {
        const added = count(ref.added);
        const removed = count(ref.removed);

        if (added !== undefined || removed !== undefined) row.meta = `+${added ?? 0} −${removed ?? 0}`;
    } else if (kind === 'commit') {
        row.meta = text(ref.sha)?.slice(0, 7);
    } else if (kind === 'check') {
        const exitCode = count(ref.exitCode);

        row.verdict =
            exitCode === undefined
                ? {
                      get label() {
                          return m.desktop_status_waiting();
                      },
                      tone: 'warning',
                  }
                : exitCode === 0
                  ? {
                        get label() {
                            return m.desktop_workspace_passed_text();
                        },
                        tone: 'success',
                    }
                  : {
                        get label() {
                            return m.desktop_status_failed();
                        },
                        tone: 'danger',
                    };
    } else if (kind === 'doc') {
        row.docPath = text(ref.path);
    } else {
        row.meta = text(ref.path);
    }

    return row;
}

/** The documents and builds a task produced are its outputs (`ReferencesSection`); its changes, commits and checks are its results. */
const isOutput = ({ kind }: Artifact): boolean => kind === 'doc' || kind === 'build';

const newestFirst = (artifacts: readonly Artifact[]): ResultRow[] =>
    artifacts.toSorted((a, b) => b.createdAt - a.createdAt).map(artifactRow);

/** The documents and builds the task's runs produced, newest first. */
export const outputRows = (artifacts: readonly Artifact[]): ResultRow[] => newestFirst(artifacts.filter(isOutput));

/**
 * The task's changes, commits and checks, newest first. While an agent works and no check has reported, a "Checks" row says they
 * are still to come.
 */
export function resultRows(artifacts: readonly Artifact[], { expectChecks }: { expectChecks: boolean }): ResultRow[] {
    const rows = newestFirst(artifacts.filter(artifact => !isOutput(artifact)));

    if (expectChecks && !artifacts.some(artifact => artifact.kind === 'check')) {
        rows.push({
            id: 'checks-waiting',
            kind: 'check',
            get title() {
                return m.desktop_workspace_checks_text();
            },
            verdict: {
                get label() {
                    return m.desktop_status_waiting();
                },
                tone: 'warning',
            },
        });
    }

    return rows;
}

/** The path of the document the task produced last, which is the first document row of `outputRows`. A document artifact that names no file is not one. */
export function newestDocPath(artifacts: readonly Artifact[]): string | null {
    return outputRows(artifacts).find(row => row.docPath)?.docPath ?? null;
}

/** The chat that was active last among the chats that discuss a task. */
export function newestChat<T extends Pick<Chat, 'updatedAt'>>(chats: readonly T[]): T | undefined {
    return chats.reduce<T | undefined>(
        (newest, chat) => (newest === undefined || chat.updatedAt > newest.updatedAt ? chat : newest),
        undefined
    );
}

/** The id of the comment a `task.comment.add` answered with: `{ comment }`. */
export function createdCommentId(data: unknown): string | undefined {
    const comment = data && typeof data === 'object' && 'comment' in data ? data.comment : undefined;

    return comment && typeof comment === 'object' && 'id' in comment && typeof comment.id === 'string'
        ? comment.id
        : undefined;
}

/** The id of the task a `task.create` answered with: the daemon and the fixture daemon answer `{ task }`. */
export function createdTaskId(data: unknown): TaskId | undefined {
    const task = data && typeof data === 'object' && 'task' in data ? data.task : undefined;

    return task && typeof task === 'object' && 'id' in task && typeof task.id === 'string' ? task.id : undefined;
}
