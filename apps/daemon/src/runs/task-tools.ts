import { parseChecklist } from '@clowdy/lib/checklist';
import {
    BLOCKED_LABEL,
    labelKey,
    localTaskAssignees,
    MAX_TASK_DEPTH,
    shownRunStatus,
    taskEstimate,
    taskPriority,
} from '@clowdy/protocol';
import { z } from 'zod';

import { listTaskAttachments } from '../db/attachments';
import { taskIdsOfChat } from '../db/chats';
import { listStatuses } from '../db/projects';
import { countTaskComments, latestTaskComments } from '../db/taskComments';
import { listLabels } from '../db/taskLabels';
import { childIdsOf, dependentsOf, getTask, listAllTasks } from '../db/tasks';
import { requireProject } from '../domain/projects';
import { archiveTask, unarchiveTask } from '../domain/taskArchive';
import { attachFromPath, checkTaskFilePaths } from '../domain/taskAttachmentPaths';
import { removeTaskAttachment } from '../domain/taskAttachments';
import { addTaskComment, taskCommentsPage } from '../domain/taskComments';
import { labelNamed, labelsNamed } from '../domain/taskLabels';
import { addLocation, changeLocation, removeLocation } from '../domain/taskLocations';
import { countByCategory, DEFAULT_LIMIT, isoTime, MAX_LIMIT, parseSince, queryTasks } from '../domain/taskQuery';
import { referenceFromText, referencesNamed, spellReference } from '../domain/taskReferences';
import {
    categoryOf,
    createTask,
    linkChatTask,
    linkRunTask,
    requireNotArchived,
    resolveTask,
    updateTask,
} from '../domain/tasks';
import { sameArchiveSide, TaskTree } from '../domain/taskTree';
import { invalid, notFound } from '../errors';
import { clip, defineTool, taskRef } from './tool-kit';

import type {
    Actor,
    Run,
    Task,
    TaskAttachment,
    TaskComment,
    TaskLabel,
    TaskReference,
    TaskStatus,
} from '@clowdy/protocol';
import type { AttachmentsService } from '../attachments/service';
import type { ToolDefinition } from '../engine/types';
import type { Store } from '../store';
import type { ToolDeps } from './tool-kit';

const CATEGORIES = 'backlog, todo, active, review, done, canceled';

/** The most children `task_get` names: an epic with hundreds of them would fill the model's context, and `childrenTotal` says how many there are. */
const MAX_CHILDREN = 50;

/** How many comments `task_get` shows, the newest ones, and how many characters of each: `task_comments` reads the rest, whole. */
const LATEST_COMMENTS = 3;
const COMMENT_PREVIEW_CHARS = 300;

function assigneeId(store: Store, projectId: string, value: string | undefined): string | undefined {
    if (value === undefined) return undefined;
    const members = localTaskAssignees(requireProject(store, projectId).settings);
    const byId = members.find(member => member.id === value);
    if (byId) return byId.id;
    const named = members.filter(member => member.name.toLowerCase() === value.trim().toLowerCase());
    if (named.length === 1) return named[0].id;
    throw invalid('Choose a unique member from task_assignees');
}

const statusField = z
    .string()
    .optional()
    .describe(
        `A status: its id, its name ("In progress") or its category (${CATEGORIES}). task_list shows the space's statuses`
    );

/** Looks a status up by id, then by name, then by category (case-insensitive); the error lists what exists. */
export function resolveStatus(store: Store, projectId: string, value: string): TaskStatus {
    const statuses = listStatuses(store.db, projectId);
    const wanted = value.trim().toLowerCase();
    const found =
        statuses.find(candidate => candidate.id === value) ??
        statuses.find(candidate => candidate.name.toLowerCase() === wanted) ??
        statuses.find(candidate => candidate.category === wanted);

    if (!found) {
        throw new Error(
            `Unknown status "${value}". Use the id of one of: ${statuses.map(candidate => `${candidate.id} (${candidate.name}, ${candidate.category})`).join('; ')}`
        );
    }

    return found;
}

/** The statuses a filter value names: one by its id or name, every status of the category when it names a category. */
function statusesNamed(store: Store, projectId: string, value: string): TaskStatus[] {
    const found = resolveStatus(store, projectId, value);
    const exact = found.id === value || found.name.toLowerCase() === value.trim().toLowerCase();

    return exact
        ? [found]
        : listStatuses(store.db, projectId).filter(candidate => candidate.category === found.category);
}

/** The ids of the labels a filter names, each by its name in any case; the error lists the names that exist. */
function labelsFiltered(labels: readonly TaskLabel[], names: readonly string[]): string[] {
    return names.map(name => {
        const found = labels.find(label => labelKey(label.name) === labelKey(name));

        if (!found) {
            throw invalid(`Unknown label "${name}". The space's labels: ${labels.map(label => label.name).join(', ')}`);
        }

        return found.id;
    });
}

/** How a model spells a file or folder of the space, or a URL, in a reference. */
const REFERENCE_SPELLING =
    'a path from the main folder such as .briefback/feature/plan.md, or a full path, which may be in another folder of the space or in a worktree; a trailing / marks a folder; or an http(s) URL such as a pull request, written [Title](https://...) to give it a title';

const labelsField = z
    .array(z.string())
    .optional()
    .describe(
        `Labels by name, in any case; a name no label has yet makes one with a color of its own. ${BLOCKED_LABEL} is the label for a task that is not finished and waits for a decision or input only the user can give`
    );

const referencesField = z
    .array(z.string())
    .optional()
    .describe(
        `The task's outputs: files, folders and URLs it points at, which the user opens from the task and a run started on it is told about, such as the research, plan or spec it works from, a pull request or a link, not a path in the description (${REFERENCE_SPELLING})`
    );

const attachField = z
    .array(z.string())
    .optional()
    .describe(
        'Files to upload to the task, by absolute path (the CLI resolves a relative one): images, documents, logs, at most 25 MB each. A file the user sent in this chat (its path under the attachments folder) is linked without a second copy'
    );

/** A task's file as the models read it: `path` is where the bytes are, for a tool that reads files. */
function describeAttachment(
    attachments: Pick<AttachmentsService, 'pathOf'>,
    file: Pick<TaskAttachment, 'id' | 'name' | 'mediaType' | 'size' | 'fromChat'>
) {
    return {
        id: file.id,
        name: file.name,
        mediaType: file.mediaType,
        size: file.size,
        path: attachments.pathOf(file),
        fromChat: file.fromChat ?? false,
    };
}

const authorOf = (actor: Actor) => (actor.kind === 'user' ? 'user' : actor.kind === 'run' ? 'agent' : actor.provider);

/** A comment as the models read it; `preview` cuts a long body short, for the few `task_get` shows beside the task. */
function describeComment(comment: TaskComment, preview = false) {
    return {
        id: comment.id,
        author: authorOf(comment.author),
        createdAt: isoTime(comment.createdAt),
        ...(comment.editedAt !== undefined && { editedAt: isoTime(comment.editedAt) }),
        body: preview ? clip(comment.body, COMMENT_PREVIEW_CHARS) : comment.body,
    };
}

/** How many comments the task has and the latest ones, cut short; nothing for a task with none, so it reads as before. */
function commentsOf(store: Store, task: Task) {
    const total = countTaskComments(store.db, task.id);

    return total === 0
        ? {}
        : {
              commentCount: total,
              latestComments: latestTaskComments(store.db, task.id, LATEST_COMMENTS).map(comment =>
                  describeComment(comment, true)
              ),
          };
}

/** The names of the labels the task carries, in the order they were put on. */
function labelNamesOf(store: Store, task: Task): string[] {
    const names = new Map(listLabels(store.db, task.projectId).map(label => [label.id, label.name]));

    return (task.labelIds ?? []).flatMap(id => names.get(id) ?? []);
}

/** The references of a task as a model writes them (`spellReference`), in order. */
function spelledReferences(store: Store, task: Task, references: readonly TaskReference[]): string[] {
    const { folders } = requireProject(store, task.projectId);

    return references.map(reference => spellReference(folders, reference));
}

/**
 * What a task holds, as `describeTask` tells it: the tasks directly inside it as key, title and status (at most `MAX_CHILDREN`, with their total), and
 * every task below it counted by category. Nothing for a task with no children, so a leaf reads as before. Archived tasks are not counted for a task on
 * the board, and an archived task holds the archived tasks inside it.
 */
function contents(store: Store, task: Task, statuses: readonly TaskStatus[]) {
    if (childIdsOf(store.db, task.id).length === 0) {
        return {};
    }

    const tree = new TaskTree(listAllTasks(store.db, task.projectId));
    const children = tree.childrenOf(task.id).filter(child => sameArchiveSide(child, task));
    const statusOf = (of: Task) => statuses.find(candidate => candidate.id === of.statusId);

    if (children.length === 0) {
        return {};
    }

    return {
        children: children
            .slice(0, MAX_CHILDREN)
            .map(child => ({ key: child.key, title: child.title, status: statusOf(child)?.name })),
        childrenTotal: children.length,
        descendants: countByCategory(
            tree
                .descendantsOf(task.id)
                .filter(({ task: below }) => sameArchiveSide(below, task))
                .map(({ task: below }) => statusOf(below)?.category ?? 'todo')
        ),
    };
}

/**
 * A task as the models read it: keys everywhere, the status spelled out, its dependencies and dependents (each as key, title and status), the task
 * it is inside and the tasks inside it, whether it is archived, and who is working on it. The description is whole; a listing leaves it out (`TaskRow`).
 */
export function describeTask({ store, runs }: ToolDeps, task: Task) {
    const files = listTaskAttachments(store.db, task.id);
    const statuses = listStatuses(store.db, task.projectId);
    const statusName = (of: Task) => statuses.find(candidate => candidate.id === of.statusId)?.name;
    const summaries = (ids: string[]) =>
        ids
            .flatMap(id => getTask(store.db, id) ?? [])
            .map(related => ({ key: related.key, title: related.title, status: statusName(related) }));
    const parent = task.parentId === undefined ? undefined : getTask(store.db, task.parentId);
    const checklist = parseChecklist(task.description);
    const labels = labelNamesOf(store, task);

    return {
        id: task.id,
        key: task.key,
        title: task.title,
        priority: task.priority,
        estimate: task.estimate,
        description: task.description,
        ...(checklist && { checklist }),
        status: statusName(task),
        category: categoryOf(store, task),
        ...(task.assigneeUserId && {
            assignee: localTaskAssignees(requireProject(store, task.projectId).settings).find(
                member => member.id === task.assigneeUserId
            ),
        }),
        ...(task.archivedAt !== undefined && { archived: true as const, archivedAt: isoTime(task.archivedAt) }),
        ...(parent && { parent: { key: parent.key, title: parent.title } }),
        ...(task.locations && { locations: task.locations }),
        ...(task.references && { references: spelledReferences(store, task, task.references) }),
        ...(files.length > 0 && {
            attachments: files.map(record =>
                describeAttachment(runs.attachments, { ...record, fromChat: record.chatId !== undefined })
            ),
        }),
        ...(labels.length > 0 && { labels }),
        dependsOn: summaries(task.dependsOn),
        blocks: summaries(dependentsOf(store.db, task.id)),
        ...contents(store, task, statuses),
        activeRuns: runs
            .activeRunsOfTask(task.id)
            .map(run => ({ runId: run.id, name: run.name, role: run.role, status: shownRunStatus(run) })),
        createdBy: authorOf(task.createdBy),
        createdAt: isoTime(task.createdAt),
        updatedAt: isoTime(task.updatedAt),
    };
}

/** The tools that read tasks. */
function readTaskTools(deps: ToolDeps, run: Run): ToolDefinition[] {
    const { store, runs } = deps;

    return [
        defineTool(
            'task_assignees',
            'Lists the human and AI members of this Space',
            z.strictObject({}),
            () => ({ users: localTaskAssignees(requireProject(store, run.projectId).settings) }),
            { cli: {} }
        ),
        defineTool(
            'task_get',
            'Reads one task, an archived one too (it says archived: true and when): key, title, full description (with its checklist count), status, the task it is inside, the labels it carries (names), the files, folders and URLs it points at (references, shown to the user as Outputs), the files uploaded to it (attachments: id, name, type, size and a local path to read), its declared work locations, the tasks inside it (key, title, status; at most 50, with the total, and the tasks below it counted by category), the tasks it depends on and the tasks that depend on it (key, title, status), the runs working on it now, who created it and when it last changed, and its comments (how many, and the last three cut short: task_comments reads them whole).',
            z.strictObject({ taskId: taskRef }),
            input => {
                const task = resolveTask(store, run.projectId, input.taskId);

                return { task: { ...describeTask(deps, task), ...commentsOf(store, task) } };
            },
            { cli: { positional: ['taskId'] } }
        ),

        defineTool(
            'task_list',
            `Lists the space's tasks, one short row each (key, title, status, the task it is inside, dependencies, unfinished dependencies, its labels, how many tasks are inside it by category, its checklist count, whether a run works on it); task_get has the description. parent, under and roots each list one part of the tree (give only one of them), and the counts then describe that part. By default it shows the work in flight (todo, active and review), not the backlog and not closed (done, canceled) work: the counts of every category come with the answer, so ask for the rest when you need it. A text query searches every task, closed ones too: use it to find tasks about one thing before you create duplicates. Archived tasks are in none of these: archived lists only them, whatever their status (query, status and the tree filters narrow that listing), and the answer's archived is how many the space has in its archive. Pages hold ${DEFAULT_LIMIT} rows unless limit says otherwise (at most ${MAX_LIMIT}); the answer carries nextCursor while more are left. Newest change first. The first page also lists the space's statuses with their ids and the names of its labels.`,
            z.strictObject({
                query: z
                    .string()
                    .optional()
                    .describe(
                        'Only tasks whose key, title or description contain this text; searches closed tasks too'
                    ),
                parent: taskRef.optional().describe('Only the tasks directly inside this task'),
                under: taskRef
                    .optional()
                    .describe('Only the tasks anywhere below this task: its children, theirs, and so on'),
                roots: z
                    .boolean()
                    .optional()
                    .describe(
                        'Only the top-level tasks, the ones inside no task (with archived: the tops of the archived pieces, also a task archived alone out of a task that stayed)'
                    ),
                archived: z
                    .boolean()
                    .optional()
                    .describe(
                        'Only the archived tasks, instead of the tasks on the board: closed work that was put away, found by key and restored with task_unarchive'
                    ),
                status: z
                    .array(z.string())
                    .optional()
                    .describe(
                        `Only tasks in these statuses; each is an id, a status name or a category (${CATEGORIES})`
                    ),
                all: z
                    .boolean()
                    .optional()
                    .describe('Every task: backlog and closed ones as well (a status filter wins over it)'),
                ready: z
                    .boolean()
                    .optional()
                    .describe(
                        'Only open tasks whose dependencies are all closed (done or canceled); other tasks can also be started'
                    ),
                blocked: z
                    .boolean()
                    .optional()
                    .describe(
                        `Only open tasks with an unfinished dependency; the dependency does not block startup (a task waiting for the user carries the ${BLOCKED_LABEL} label: use label)`
                    ),
                running: z.boolean().optional().describe('Only tasks a run is working on now'),
                priority: z.array(z.enum([...taskPriority.options, 'none'])).optional(),
                assignee: z.string().optional().describe('Only tasks assigned to this member, by name or id'),
                label: z
                    .array(z.string())
                    .optional()
                    .describe(
                        `Only tasks that carry one of these labels, each a label's name in any case (${BLOCKED_LABEL} marks a task that waits for the user); the list is narrowed like the other filters, so closed tasks need all or a status`
                    ),
                mine: z
                    .boolean()
                    .optional()
                    .describe('Only tasks linked to this chat: the ones it created and the one it was started from'),
                updatedSince: z
                    .string()
                    .optional()
                    .describe(
                        'Only tasks changed since an ISO date or time (2026-11-01) or a duration back from now (90m, 12h, 7d, 2w)'
                    ),
                sort: z
                    .enum(['updated', 'created', 'number'])
                    .optional()
                    .describe('updated (default) and created put the newest first; number goes up from the first task'),
                reverse: z.boolean().optional().describe('Turn the order round'),
                limit: z
                    .number()
                    .int()
                    .min(1)
                    .max(MAX_LIMIT)
                    .optional()
                    .describe(`How many rows, 1 to ${MAX_LIMIT}; default ${DEFAULT_LIMIT}`),
                cursor: z.string().optional().describe('The nextCursor of the previous page, to get the next one'),
            }),
            input => {
                const statuses = listStatuses(store.db, run.projectId);
                const labels = listLabels(store.db, run.projectId);
                const mine = new Set(run.chatId ? taskIdsOfChat(store.db, run.chatId) : []);
                const page = queryTasks(
                    {
                        tasks: listAllTasks(store.db, run.projectId),
                        statuses,
                        labels,
                        assignees: localTaskAssignees(requireProject(store, run.projectId).settings),
                        isRunning: taskId => runs.activeRunsOfTask(taskId).length > 0,
                        linkedToChat: taskId => mine.has(taskId),
                    },
                    {
                        ...input,
                        parentId:
                            input.parent === undefined ? undefined : resolveTask(store, run.projectId, input.parent).id,
                        underId:
                            input.under === undefined ? undefined : resolveTask(store, run.projectId, input.under).id,
                        statusIds: input.status?.length
                            ? new Set(
                                  input.status.flatMap(value =>
                                      statusesNamed(store, run.projectId, value).map(status => status.id)
                                  )
                              )
                            : undefined,
                        labelIds: input.label?.length ? new Set(labelsFiltered(labels, input.label)) : undefined,
                        priority: input.priority === undefined ? undefined : new Set(input.priority),
                        assigneeUserId: assigneeId(store, run.projectId, input.assignee),
                        updatedSince: input.updatedSince === undefined ? undefined : parseSince(input.updatedSince),
                    }
                );

                return {
                    ...page,
                    ...(input.cursor === undefined && { statuses, labels: labels.map(label => label.name) }),
                };
            },
            { cli: {} }
        ),

        defineTool(
            'task_comments',
            `Lists the comments on a task, oldest first: each has its id, who wrote it, when it was written (and edited), and its full text. task_get shows only the last three, cut short. Pages hold ${DEFAULT_LIMIT} comments unless limit says otherwise (at most ${MAX_LIMIT}); the answer carries total, and nextCursor while more are left.`,
            z.strictObject({
                taskId: taskRef,
                limit: z
                    .number()
                    .int()
                    .min(1)
                    .max(MAX_LIMIT)
                    .optional()
                    .describe(`How many comments, 1 to ${MAX_LIMIT}; default ${DEFAULT_LIMIT}`),
                cursor: z.string().optional().describe('The nextCursor of the previous page, to get the next one'),
            }),
            input => {
                const page = taskCommentsPage(store, resolveTask(store, run.projectId, input.taskId).id, input);

                return {
                    comments: page.comments.map(comment => describeComment(comment)),
                    total: page.total,
                    shown: page.shown,
                    ...(page.nextCursor !== undefined && { nextCursor: page.nextCursor }),
                };
            },
            { cli: { positional: ['taskId'] } }
        ),
    ];
}

/**
 * Uploads the files of `attach` once the task is written (`task_create`, `task_update`). The write stands when a file then fails, so the error says that
 * it did and which files did not land.
 */
async function attachAfterWrite(deps: ToolDeps, run: Run, task: Task, paths: string[], done: 'created' | 'updated') {
    try {
        await attachFromPath(deps.store, deps.runs.attachments, task, paths, { kind: 'run', runId: run.id });
    } catch (error) {
        throw invalid(
            `${task.key} was ${done}, but attaching the files failed: ${error instanceof Error ? error.message : String(error)}. task_get shows what it holds; task_attach adds the rest`
        );
    }
}

/** The file of the task that `named` names: its id, or its exact name when one file has it. */
function attachmentNamed(store: Store, task: Task, named: string) {
    const files = listTaskAttachments(store.db, task.id);
    const byId = files.find(file => file.id === named);

    if (byId) {
        return byId;
    }

    const byName = files.filter(file => file.name === named);

    if (byName.length > 1) {
        throw invalid(
            `${task.key} holds ${byName.length} files named ${named}: name one by its id (${byName.map(file => file.id).join(', ')})`
        );
    }

    if (byName.length === 0) {
        throw notFound('Attachment', named);
    }

    return byName[0];
}

/** The ids of the tasks `references` name, in the project of `run`. */
const idsOf = (store: Store, run: Run, references: string[] | undefined) =>
    (references ?? []).map(reference => resolveTask(store, run.projectId, reference).id);

/** The dependency list a `task_update` asks for: the whole new one, or the old one with some taken off and some put on; `undefined` when the call leaves it alone. */
function dependenciesAfter(
    store: Store,
    run: Run,
    task: Task,
    input: { dependsOn?: string[]; addDependsOn?: string[]; removeDependsOn?: string[] }
): string[] | undefined {
    if (input.dependsOn !== undefined) {
        return idsOf(store, run, input.dependsOn);
    }

    if (input.addDependsOn === undefined && input.removeDependsOn === undefined) {
        return undefined;
    }

    const removed = new Set(idsOf(store, run, input.removeDependsOn));

    return [...task.dependsOn.filter(id => !removed.has(id)), ...idsOf(store, run, input.addDependsOn)];
}

/** The references a model wrote, as the task keeps them (`referenceFromText`). */
const referencesOf = (store: Store, run: Run, written: string[] | undefined): TaskReference[] => {
    const project = requireProject(store, run.projectId);

    return (written ?? []).map(text => referenceFromText(store, project, text));
};

/**
 * The reference list a `task_update` asks for: the whole new one, or the old one with some taken off and some put on; `undefined` when the call leaves it alone. A
 * reference to take off is found by what it names, not by how it was spelled.
 */
function referencesAfter(
    store: Store,
    run: Run,
    task: Task,
    input: { references?: string[]; addReferences?: string[]; removeReferences?: string[] }
): TaskReference[] | undefined {
    if (input.references !== undefined) {
        return referencesOf(store, run, input.references);
    }

    if (input.addReferences === undefined && input.removeReferences === undefined) {
        return undefined;
    }

    const held = task.references ?? [];
    const removed = new Set(
        input.removeReferences === undefined
            ? []
            : referencesNamed(store, requireProject(store, run.projectId), held, input.removeReferences)
    );

    return [...held.filter(reference => !removed.has(reference)), ...referencesOf(store, run, input.addReferences)];
}

/**
 * The label ids a `task_update` leaves on the task: those it carries, less the ones `removeLabels` names (a name no label has is skipped), plus the ones
 * `addLabels` names (made when they do not exist yet); `undefined` when the call leaves the labels alone.
 */
function labelsAfter(
    store: Store,
    run: Run,
    task: Task,
    input: { addLabels?: string[]; removeLabels?: string[] }
): string[] | undefined {
    if (input.addLabels === undefined && input.removeLabels === undefined) {
        return undefined;
    }

    const removed = new Set(
        (input.removeLabels ?? []).flatMap(name => labelNamed(store, run.projectId, name)?.id ?? [])
    );
    const added = labelsNamed(store, run.projectId, input.addLabels ?? []).map(label => label.id);

    return [...new Set([...(task.labelIds ?? []).filter(id => !removed.has(id)), ...added])];
}

/** The tasks `references` name, each once, those nearest the root first: a task given with one inside it then takes it into its own archive batch, whatever the order of the words. */
function shallowFirst(store: Store, run: Run, references: string[]): Task[] {
    const tasks = [
        ...new Map(
            references.map(reference => resolveTask(store, run.projectId, reference)).map(task => [task.id, task])
        ).values(),
    ];
    const tree = new TaskTree(listAllTasks(store.db, run.projectId));

    return tasks.toSorted((left, right) => tree.depthOf(left.id) - tree.depthOf(right.id));
}

/** What an orchestrator may do with tasks: create them, change anything about them. */
export function orchestratorTaskTools(deps: ToolDeps, run: Run): ToolDefinition[] {
    const { store } = deps;

    return [
        ...readTaskTools(deps, run),

        defineTool(
            'task_location_add',
            'Declare a current place for task work. Supply the working chat and absolute checkout path; optionally supply an HTTPS pull request URL, which is also added to the references of the task.',
            z.strictObject({ taskId: taskRef, chatId: z.string(), path: z.string(), prUrl: z.string().optional() }),
            input =>
                addLocation(store, resolveTask(store, run.projectId, input.taskId).id, input, {
                    kind: 'run',
                    runId: run.id,
                }),
            { cli: { positional: ['taskId'] } }
        ),
        defineTool(
            'task_location_update',
            'Update one declared place by its ID. A prUrl is also added to the references of the task. Set clearPr to remove its pull request association; the references keep the URL.',
            z.strictObject({
                taskId: taskRef,
                locationId: z.string(),
                chatId: z.string().optional(),
                path: z.string().optional(),
                prUrl: z.string().optional(),
                clearPr: z.boolean().optional(),
            }),
            input => {
                if (input.clearPr && input.prUrl !== undefined) throw invalid('Use prUrl or clearPr, not both');
                return changeLocation(
                    store,
                    resolveTask(store, run.projectId, input.taskId).id,
                    input.locationId,
                    { ...input, prUrl: input.clearPr ? null : input.prUrl },
                    { kind: 'run', runId: run.id }
                );
            },
            { cli: { positional: ['taskId', 'locationId'] } }
        ),
        defineTool(
            'task_location_remove',
            'Remove one obsolete declared place by its ID.',
            z.strictObject({ taskId: taskRef, locationId: z.string() }),
            input => removeLocation(store, resolveTask(store, run.projectId, input.taskId).id, input.locationId),
            { cli: { positional: ['taskId', 'locationId'] } }
        ),

        defineTool(
            'task_link',
            'Links an existing task to this chat so it appears in the chat task list. Archived and canceled tasks cannot be linked. Does not change its status or assign a run. Repeating the call is safe.',
            z.strictObject({ taskId: taskRef }),
            input =>
                store.tx(() => {
                    if (!run.chatId) throw invalid('This run has no chat');
                    const task = resolveTask(store, run.projectId, input.taskId);
                    requireNotArchived(task);
                    if (categoryOf(store, task) === 'canceled') {
                        throw invalid(`Task ${task.key} is canceled: reopen it first`);
                    }
                    linkChatTask(store, run.projectId, { chatId: run.chatId, taskId: task.id });
                    return { task: describeTask(deps, task) };
                }),
            { cli: { positional: ['taskId'] } }
        ),

        defineTool(
            'task_create',
            'Creates a task in the space, linked to this chat. Create the tasks it depends on first. It can also make existing tasks depend on the new one, put the new task inside another one, point it at files, folders and URLs, and label it. Without a status the task starts in To do.',
            z.strictObject({
                title: z.string().min(1).describe('The outcome in a few words'),
                description: z.string().optional().describe('Outcome, Owns, Needs, Check, Out of scope'),
                dependsOn: z
                    .array(taskRef)
                    .optional()
                    .describe('Tasks that must be closed (Done or Canceled) before this one can start'),
                blocks: z
                    .array(taskRef)
                    .optional()
                    .describe('Existing tasks that depend on the new one; the relation does not block startup'),
                parent: taskRef
                    .optional()
                    .describe(
                        `The task the new one is part of, such as the epic a stage belongs to; tasks nest up to ${MAX_TASK_DEPTH} levels`
                    ),
                references: referencesField,
                labels: labelsField,
                status: statusField,
                priority: z.enum([...taskPriority.options, 'none']).optional(),
                estimate: z.enum([...taskEstimate.options, 'none']).optional(),
                assignee: z.string().optional().describe('A human or AI member by name or id'),
                attach: attachField,
            }),
            async input => {
                if (input.attach) {
                    checkTaskFilePaths(deps.runs.attachments, store, { projectId: run.projectId }, input.attach);
                }

                const created = store.tx(() => {
                    const task = createTask(store, {
                        projectId: run.projectId,
                        title: input.title,
                        description: input.description,
                        statusId:
                            input.status === undefined
                                ? undefined
                                : resolveStatus(store, run.projectId, input.status).id,
                        dependsOn: idsOf(store, run, input.dependsOn),
                        references: referencesOf(store, run, input.references),
                        labelIds: labelsNamed(store, run.projectId, input.labels ?? []).map(label => label.id),
                        priority: input.priority === 'none' ? undefined : input.priority,
                        estimate: input.estimate === 'none' ? undefined : input.estimate,
                        assigneeUserId: assigneeId(store, run.projectId, input.assignee),
                        parentId:
                            input.parent === undefined ? undefined : resolveTask(store, run.projectId, input.parent).id,
                        createdBy: { kind: 'run', runId: run.id },
                        chatId: run.chatId,
                    });

                    linkRunTask(store, run.projectId, { runId: run.id, taskId: task.id, relation: 'created' });

                    for (const reference of input.blocks ?? []) {
                        const waiting = resolveTask(store, run.projectId, reference);

                        updateTask(
                            store,
                            waiting.id,
                            { dependsOn: [...waiting.dependsOn, task.id] },
                            { kind: 'run', runId: run.id }
                        );
                    }

                    return task;
                });

                if (input.attach) {
                    await attachAfterWrite(deps, run, created, input.attach, 'created');
                }

                return { task: describeTask(deps, created) };
            },
            { cli: { positional: ['title'] } }
        ),

        defineTool(
            'task_update',
            'Changes a task: its title, its description (replaced whole), the tasks it depends on (replaced, or added to and taken from), the files, folders and URLs it points at (replaced, or added to and taken from), its labels (added to and taken from), its status, or the task it is inside. A note goes in a comment (task_comment), not in the description. Set Done only after the work is verified. Dependencies provide context and do not prevent a run from starting.',
            z.strictObject({
                taskId: taskRef,
                title: z.string().min(1).optional(),
                description: z
                    .string()
                    .optional()
                    .describe('The whole new text; read the task first to keep what is there'),
                dependsOn: z.array(taskRef).optional().describe('The complete list of tasks this one depends on'),
                addDependsOn: z.array(taskRef).optional().describe('Tasks to add to the ones this task depends on'),
                removeDependsOn: z
                    .array(taskRef)
                    .optional()
                    .describe('Tasks to take off the ones this task depends on'),
                parent: taskRef
                    .optional()
                    .describe(
                        `Move the task, with the tasks inside it, under this task; tasks nest up to ${MAX_TASK_DEPTH} levels`
                    ),
                clearParent: z
                    .boolean()
                    .optional()
                    .describe('Make the task a top-level task again, inside no task (not together with parent)'),
                references: referencesField.describe(
                    `The complete list of files, folders and URLs the task points at (${REFERENCE_SPELLING}); [] takes them all off`
                ),
                addReferences: z
                    .array(z.string())
                    .optional()
                    .describe(
                        `Files, folders or URLs to add to the task's references (${REFERENCE_SPELLING}); a URL it already has takes a new title`
                    ),
                removeReferences: z
                    .array(z.string())
                    .optional()
                    .describe(
                        "Files, folders or URLs to take off the task's references, spelled as task_get shows them; a URL also without its title"
                    ),
                addLabels: z
                    .array(z.string())
                    .optional()
                    .describe(
                        `Labels to put on the task, by name in any case; a name no label has yet makes one with a color of its own. ${BLOCKED_LABEL} marks a task that is not finished and waits for a decision or input only the user can give`
                    ),
                removeLabels: z
                    .array(z.string())
                    .optional()
                    .describe('Labels to take off the task, by name in any case; one it does not carry is skipped'),
                status: statusField,
                priority: z.enum([...taskPriority.options, 'none']).optional(),
                estimate: z.enum([...taskEstimate.options, 'none']).optional(),
                assignee: z.string().optional().describe('A human or AI member by name or id'),
                unassign: z.boolean().optional().describe('Remove the assignee'),
                attach: attachField,
            }),
            async input => {
                if (input.attach) {
                    const target = resolveTask(store, run.projectId, input.taskId);

                    checkTaskFilePaths(
                        deps.runs.attachments,
                        store,
                        { projectId: target.projectId, taskId: target.id },
                        input.attach
                    );
                }

                const updated = store.tx(() => {
                    if (input.assignee !== undefined && input.unassign)
                        throw invalid('Give assignee or unassign, not both');
                    if (
                        input.dependsOn !== undefined &&
                        (input.addDependsOn !== undefined || input.removeDependsOn !== undefined)
                    ) {
                        throw invalid(
                            'dependsOn is the whole list; do not combine it with addDependsOn or removeDependsOn'
                        );
                    }

                    if (
                        input.references !== undefined &&
                        (input.addReferences !== undefined || input.removeReferences !== undefined)
                    ) {
                        throw invalid(
                            'references is the whole list; do not combine it with addReferences or removeReferences'
                        );
                    }

                    const clash = (input.addLabels ?? []).find(name =>
                        (input.removeLabels ?? []).some(other => labelKey(other) === labelKey(name))
                    );

                    if (clash !== undefined) {
                        throw invalid(
                            `The label ${clash} is in both addLabels and removeLabels: give it to one of them`
                        );
                    }

                    if (input.parent !== undefined && input.clearParent) {
                        throw invalid(
                            'parent moves the task under another task and clearParent makes it a top-level task: give one of them'
                        );
                    }

                    const task = resolveTask(store, run.projectId, input.taskId);
                    return updateTask(
                        store,
                        task.id,
                        {
                            priority: input.priority === 'none' ? null : input.priority,
                            estimate: input.estimate === 'none' ? null : input.estimate,
                            title: input.title,
                            description: input.description,
                            statusId:
                                input.status === undefined
                                    ? undefined
                                    : resolveStatus(store, run.projectId, input.status).id,
                            dependsOn: dependenciesAfter(store, run, task, input),
                            references: referencesAfter(store, run, task, input),
                            labelIds: labelsAfter(store, run, task, input),
                            assigneeUserId: input.unassign ? null : assigneeId(store, run.projectId, input.assignee),
                            parentId: input.clearParent
                                ? null
                                : input.parent === undefined
                                  ? undefined
                                  : resolveTask(store, run.projectId, input.parent).id,
                        },
                        { kind: 'run', runId: run.id }
                    );
                });

                if (input.attach) {
                    await attachAfterWrite(deps, run, updated, input.attach, 'updated');
                }

                return { task: describeTask(deps, updated) };
            },
            { cli: { positional: ['taskId'] } }
        ),

        defineTool(
            'task_attach',
            'Uploads files to a task, by absolute path: screenshots, documents, logs, at most 25 MB each and 50 per task. A file the user sent in this chat (its path under the attachments folder) is linked to the task without a second copy. Returns each file with its id, name, type, size and the local path where the task keeps it.',
            z.strictObject({
                taskId: taskRef,
                paths: z
                    .array(z.string())
                    .min(1)
                    .describe('Absolute paths of the files (the CLI resolves a relative one from its working folder)'),
            }),
            async input => {
                const task = resolveTask(store, run.projectId, input.taskId);
                const attached = await attachFromPath(store, deps.runs.attachments, task, input.paths, {
                    kind: 'run',
                    runId: run.id,
                });

                return { attachments: attached.map(file => describeAttachment(deps.runs.attachments, file)) };
            },
            { cli: { positional: ['taskId', 'paths'] } }
        ),

        defineTool(
            'task_detach',
            'Removes a file from a task, named by its id or its exact name (task_get lists them). A file the user sent in a chat stays in that chat; another is kept a day so the user can undo, then deleted.',
            z.strictObject({
                taskId: taskRef,
                attachment: z.string().min(1).describe('The id (att_…) or the exact name of the file'),
            }),
            input => {
                const task = resolveTask(store, run.projectId, input.taskId);
                const file = attachmentNamed(store, task, input.attachment);

                removeTaskAttachment(store, deps.runs.attachments, task.id, file.id);

                return { detached: { id: file.id, name: file.name }, task: task.key };
            },
            { cli: { positional: ['taskId', 'attachment'] } }
        ),

        defineTool(
            'task_comment',
            'Adds a comment to a task: a note for whoever reads the task next, the user included, such as what you found, what you decided or how a check went. Markdown. A comment keeps its place and its author; the description is not touched. task_comments reads them back. Returns the comment and how many the task has now.',
            z.strictObject({
                taskId: taskRef,
                body: z.string().describe('The comment, in Markdown'),
            }),
            input => {
                const task = resolveTask(store, run.projectId, input.taskId);
                const comment = addTaskComment(store, {
                    taskId: task.id,
                    author: { kind: 'run', runId: run.id },
                    body: input.body,
                });

                return { comment: describeComment(comment), total: countTaskComments(store.db, task.id) };
            },
            { cli: { positional: ['taskId', 'body'], stdin: 'body' } }
        ),

        defineTool(
            'task_archive',
            'Archives closed tasks, each with every task inside it: the batch leaves the board and every listing (task_list archived lists it, task_get still reads it by key) and task_unarchive brings it back. Only closed tasks (Done, Canceled) are archived: a task that is open, or has an open task inside it, is refused, unless cancel is set, which first moves the open ones to Canceled (their dependent tasks keep the links) and archives them with the rest. A task a run is working on, or one inside it, is refused whatever cancel says: stop that run first (your own run does not count). Several tasks go in one call, all of them or none. Returns the keys archived (the tasks inside included) and, when cancel closed some, the keys it canceled.',
            z.strictObject({
                taskId: z
                    .array(taskRef)
                    .min(1)
                    .describe('The tasks to archive, each by key; the tasks inside each one go with it'),
                cancel: z
                    .boolean()
                    .optional()
                    .describe(
                        'Cancel the open tasks among them first, then archive; without it an open task refuses the archive'
                    ),
            }),
            input =>
                store.tx(() => {
                    const archived: Task[] = [];
                    const canceled: Task[] = [];

                    for (const task of shallowFirst(store, run, input.taskId)) {
                        const result = archiveTask(store, deps.runs, task.id, {
                            cancel: input.cancel,
                            exceptRunId: run.id,
                            actor: { kind: 'run', runId: run.id },
                        });

                        archived.push(...result.archived);
                        canceled.push(...result.canceled);
                    }

                    return {
                        archived: archived.map(task => task.key),
                        ...(canceled.length > 0 && { canceled: canceled.map(task => task.key) }),
                    };
                }),
            { cli: { positional: ['taskId'] } }
        ),

        defineTool(
            'task_unarchive',
            'Brings archived tasks back to the board, each with the tasks inside it that were archived together with it (one archived on its own earlier stays archived). A task whose parent is archived is refused: restore the parent first. Several tasks go in one call, all of them or none. Returns the keys restored; a task that is not archived changes nothing.',
            z.strictObject({
                taskId: z
                    .array(taskRef)
                    .min(1)
                    .describe(
                        'The archived tasks to bring back, each by key; the tasks archived with each one come with it'
                    ),
            }),
            input =>
                store.tx(() => {
                    const restored: Task[] = [];

                    for (const task of shallowFirst(store, run, input.taskId)) {
                        restored.push(...unarchiveTask(store, task.id, { kind: 'run', runId: run.id }).restored);
                    }

                    return { restored: restored.map(task => task.key) };
                }),
            { cli: { positional: ['taskId'] } }
        ),
    ];
}
