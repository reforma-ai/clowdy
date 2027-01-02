import { readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import {
    ASSIGNEES_WITH_ROLES,
    assigneeKey,
    assigneesOf,
    changedAssignees,
    DEFAULT_TASK_REFERENCE_FOLDER_ID,
    MAX_ATTACHMENT_BYTES,
    MAX_TASK_DEPTH,
    taskEstimate,
    taskPriority,
} from '@clowdy/protocol';
import { z } from 'zod';

import { mediaTypeOf, safeFileName } from '../attachments/names';
import { parseReferences } from '../backend/tasks/references';
import { urlReferenceFromText } from '../domain/taskReferences';
import { invalid, notFound } from '../errors';
import { defineTool, taskRef } from './tool-kit';

import type {
    BackendTask,
    BackendTaskAttachment,
    BackendTaskBoard,
    BackendTaskClaim,
    BackendTaskComment,
    BackendTaskDetail,
    BackendTaskInput,
    BackendTaskLocation,
    BackendTaskReference,
    BackendTaskUpdate,
    Run,
    TaskAssignee,
    TaskAssigneeRef,
} from '@clowdy/protocol';
import type { BackendTaskClient } from '../backend/client';
import type { ToolDefinition } from '../engine/types';

const REFERENCE = `A path relative to a Space folder, written as <folderId>:<path>; a bare path uses the folder "${DEFAULT_TASK_REFERENCE_FOLDER_ID}"`;
const statusField = z
    .string()
    .optional()
    .describe('A status by id, name ("In progress") or category (backlog, todo, active, ...)');
const outputField = z.union([
    z.string(),
    z.strictObject({ kind: z.literal('file').optional(), folderId: z.string(), path: z.string() }),
    z.strictObject({ kind: z.literal('url'), url: z.string(), title: z.string().optional() }),
]);
const referencesField = z
    .array(outputField)
    .optional()
    .describe(
        `File/folder or HTTP(S) URL outputs. ${REFERENCE}. Links may be HTTP(S) URLs, [Title](https://...), or { kind: "url", url, title? }`
    );
const attachField = z
    .array(z.string())
    .optional()
    .describe('Absolute file paths to upload to the task, at most 25 MB each');

/** An ordinary local chat of a linked project (not a routed backend chat), as its task tools need it. */
export interface LocalTaskChat {
    /** Remembers on this machine that the chat recorded its work on the task. */
    record: (taskId: string) => void;
    /** The tasks the chat recorded its work on. */
    taskIds: () => string[];
}

const OLDER_SERVER =
    'The server of this Space has to be updated before a task can have several assignees or an AI role';

function reference(text: string | BackendTaskReference): BackendTaskReference {
    try {
        let value = text;
        if (typeof text === 'string') {
            const url = urlReferenceFromText(text);
            const match = /^([^:/\\]+):(.+)$/.exec(text.trim());
            value = url ?? {
                folderId: match?.[1] ?? DEFAULT_TASK_REFERENCE_FOLDER_ID,
                path: match?.[2] ?? text.trim(),
            };
        }
        return parseReferences([value])[0];
    } catch (error) {
        throw invalid(error instanceof Error ? error.message : 'Invalid task output');
    }
}

const spell = (item: BackendTaskReference) =>
    item.kind === 'url' ? (item.title ? `[${item.title}](${item.url})` : item.url) : `${item.folderId}:${item.path}`;
const referenceKey = (item: BackendTaskReference) =>
    item.kind === 'url'
        ? JSON.stringify(['url', new URL(item.url.trim()).href])
        : JSON.stringify(['file', item.folderId, item.path]);

/**
 * The task tools of a run whose project is linked to a collaboration backend Space. They carry the same names, so `clowdy task ...`
 * and MCP calls keep working, but every read and write goes to the backend with this machine's worker credential and the run's chat
 * and run IDs: agents and members read and write the same rows. The chat task list is the backend chat's. An ordinary local chat
 * (`local`) records its work on a task and claims tasks natively in the Space's lightweight chat registry (`machine_chats`):
 * teammates see who is working on a task and run status, while titles, prompts, and transcripts stay on its machine.
 */
export function backendTaskTools(
    client: BackendTaskClient,
    run: Run,
    local?: LocalTaskChat,
    onLocationPr?: (prUrl: string, path: string) => void,
    onTaskUpdate?: (operationId: string, update: BackendTaskUpdate) => void
): ToolDefinition[] {
    const board = () => client.request<BackendTaskBoard>('GET', '/tasks');
    const detail = (taskId: string) => client.request<BackendTaskDetail>('GET', `/tasks/${encodeURIComponent(taskId)}`);
    /** A server older than AI roles on tasks lists people only, without saying so. */
    const assignable = async (): Promise<{ all: TaskAssignee[]; isOlder: boolean }> => {
        const listed = await client.request<(Omit<TaskAssignee, 'kind'> & Partial<TaskAssignee>)[]>(
            'GET',
            ASSIGNEES_WITH_ROLES
        );
        return {
            all: listed.map(item => ({ ...item, kind: item.kind ?? 'user' })),
            isOlder: listed.some(({ kind }) => kind === undefined),
        };
    };
    const assignees = async () => (await assignable()).all;
    const chatPath = () => {
        if (!run.chatId) throw invalid('This run has no chat');
        return `/chats/${encodeURIComponent(run.chatId)}/tasks`;
    };
    const chatTasks = () => client.request<BackendTask[]>('GET', chatPath());
    /** Records this local chat's work on the task, metadata only, and remembers it on this machine for the status that follows. */
    const recordLocal = async (taskId: string, chat?: LocalTaskChat) => {
        const recorded = await client.request<{ taskId: string }>(
            'POST',
            `/tasks/${encodeURIComponent(taskId)}/local-chats`,
            { runStatus: 'running' }
        );
        chat?.record(recorded.taskId);
    };

    /** Finds each value by id or name among the people and roles given. */
    function named(values: readonly string[], among: readonly TaskAssignee[], isOlder = false): TaskAssigneeRef[] {
        const all = [...new Map(among.map(item => [assigneeKey(item), item] as const)).values()];
        const spell = (items: readonly TaskAssignee[]) =>
            items.map(item => `${item.name} (${item.kind === 'role' ? 'role ' : ''}${item.id})`).join(', ');
        return values.map(value => {
            const byId = all.filter(item => item.id === value);
            const name = value.trim().toLowerCase();
            const found = byId.length ? byId : all.filter(item => item.name.toLowerCase() === name);
            if (found.length !== 1)
                throw invalid(
                    `${found.length ? 'Several people or roles are' : 'No person or assignable role is'} named ${value}; choose from: ${spell(all)}${isOlder ? `. ${OLDER_SERVER}` : ''}`
                );
            return { kind: found[0].kind, id: found[0].id };
        });
    }

    /** What a write says of the assignees. A server older than the list gets its one person, and never one in the place of another unasked. */
    async function assigneeFields(
        input: {
            assignees?: readonly string[];
            addAssignees?: readonly string[];
            removeAssignees?: readonly string[];
            unassign?: boolean;
        },
        onTask: () => Promise<readonly TaskAssignee[]>
    ): Promise<BackendTaskInput> {
        const { addAssignees, removeAssignees } = input;
        const whole = input.unassign ? [] : input.assignees;
        if (!whole && !addAssignees && !removeAssignees) return {};
        const { all, isOlder } = await assignable();
        const current = isOlder || whole?.length || removeAssignees ? await onTask() : [];
        // Who is on the task can stay and be taken off, also when they can no longer be added.
        const assignees = whole && named(whole, [...current, ...all], isOlder);
        const add = addAssignees && named(addAssignees, all, isOlder);
        const remove = removeAssignees && named(removeAssignees, [...current, ...all], isOlder);
        if (!isOlder) return { assignees, addAssignees: add, removeAssignees: remove };
        const next = changedAssignees<TaskAssigneeRef>(assignees ? [] : current, { add: assignees ?? add, remove });
        if (next.length > 1) throw invalid(OLDER_SERVER);
        return { assigneeUserId: next[0]?.id ?? null };
    }

    function describe(
        task: BackendTask,
        context: Pick<BackendTaskBoard, 'statuses' | 'labels' | 'tasks'>,
        users: TaskAssignee[]
    ) {
        const keyOf = (id: string) => context.tasks.find(item => item.id === id)?.key ?? id;
        return {
            id: task.id,
            key: task.key,
            title: task.title,
            priority: task.priority,
            estimate: task.estimate,
            status: context.statuses.find(status => status.id === task.statusId)?.name ?? task.statusId,
            ...(task.description && { description: task.description }),
            ...(task.parentId && { parent: keyOf(task.parentId) }),
            ...(task.dependsOn.length > 0 && { dependsOn: task.dependsOn.map(keyOf) }),
            ...(task.labelIds.length > 0 && {
                labels: task.labelIds.map(id => context.labels.find(label => label.id === id)?.name ?? id),
            }),
            ...(task.references.length > 0 && { references: task.references.map(spell) }),
            assignees: assigneesOf(task).map(item => ({
                ...item,
                name: item.name || users.find(user => assigneeKey(user) === assigneeKey(item))?.name || item.id,
            })),
            claim: task.claim,
            ...(task.locations.length > 0 && { locations: task.locations }),
            ...(task.archivedAt !== null && { archivedAt: task.archivedAt }),
            revision: task.revision,
            backendId: task.backendId,
            spaceId: task.spaceId,
        };
    }

    /** Keys of task IDs, archived ones included (the board lists only tasks on it). */
    async function keys(ids: string[]): Promise<string[]> {
        return Promise.all(ids.map(async id => (await detail(id)).task.key));
    }

    async function described(task: BackendTask) {
        const [context, users] = await Promise.all([board(), assignees()]);
        return describe(task, context, users);
    }

    async function uploadPaths(taskId: string, paths: string[]): Promise<BackendTaskAttachment[]> {
        const files = paths.map(filePath => {
            if (!filePath || !isAbsolute(filePath) || filePath.includes('\0'))
                throw invalid(`Attachment path must be absolute: ${filePath}`);
            let info: ReturnType<typeof statSync>;
            try {
                info = statSync(filePath);
            } catch {
                throw notFound('File', filePath);
            }
            if (!info.isFile()) throw invalid(`Not a file: ${filePath}`);
            if (info.size > MAX_ATTACHMENT_BYTES) throw invalid(`File is larger than ${MAX_ATTACHMENT_BYTES} bytes`);
            const name = safeFileName(basename(filePath));
            return { name, mediaType: mediaTypeOf(null, name), bytes: readFileSync(filePath) };
        });
        const uploaded: BackendTaskAttachment[] = [];
        for (const file of files) {
            uploaded.push(await client.uploadAttachment(taskId, file));
        }
        return uploaded;
    }

    async function attachAfterWrite(task: BackendTask, paths: string[], done: 'created' | 'updated') {
        try {
            return await uploadPaths(task.id, paths);
        } catch (error) {
            throw invalid(
                `${task.key} was ${done}, but attaching the files failed: ${error instanceof Error ? error.message : String(error)}. task_get shows what it holds; task_attach adds the rest`
            );
        }
    }

    async function attachmentNamed(taskId: string, named: string): Promise<BackendTaskAttachment> {
        const result = await detail(taskId);
        const files = result.attachments ?? [];
        const byId = files.find(file => file.id === named);
        if (byId) return byId;
        const byName = files.filter(file => file.name === named);
        if (byName.length > 1) {
            throw invalid(
                `${result.task.key} holds ${byName.length} files named ${named}: name one by its id (${byName.map(file => file.id).join(', ')})`
            );
        }
        if (byName.length === 0) throw notFound('Attachment', named);
        return byName[0];
    }

    return [
        defineTool(
            'task_list',
            "Lists the Space's tasks from its collaboration backend: open ones unless all is set. Shows statuses, each task's status, assignees and claim.",
            z.strictObject({
                query: z.string().optional().describe('Words in the title or key'),
                parent: taskRef.optional(),
                under: taskRef.optional(),
                roots: z.boolean().optional(),
                ready: z.boolean().optional(),
                blocked: z.boolean().optional(),
                running: z.boolean().optional(),
                label: z.array(z.string()).optional(),
                updatedSince: z.string().optional(),
                sort: z.enum(['updated', 'created', 'number']).optional(),
                reverse: z.boolean().optional(),
                cursor: z.string().optional(),
                priority: z.array(z.enum([...taskPriority.options, 'none'])).optional(),
                status: statusField,
                all: z.boolean().optional().describe('Include Backlog, Done, and Canceled tasks'),
                assignees: z
                    .array(z.string())
                    .optional()
                    .describe('Only tasks assigned to any of these people or AI roles, by id or name'),
                mine: z.boolean().optional().describe("Only tasks in this chat's task list"),
                archived: z
                    .boolean()
                    .optional()
                    .describe('List the archive instead, latest batch first; pass the returned cursor as after'),
                after: z.string().optional().describe('The cursor of the previous archive page'),
                limit: z.number().int().min(1).max(100).optional(),
            }),
            async input => {
                if (input.archived) {
                    const query = new URLSearchParams({
                        ...(input.limit && { limit: String(input.limit) }),
                        ...(input.after && { after: input.after }),
                    });
                    const page = await client.request<{ tasks: BackendTask[]; nextCursor: string | null }>(
                        'GET',
                        `/archive${query.size ? `?${query}` : ''}`
                    );
                    return {
                        tasks: page.tasks
                            .filter(task => !input.priority || input.priority.includes(task.priority ?? 'none'))
                            .map(task => ({
                                key: task.key,
                                title: task.title,
                                priority: task.priority,
                                estimate: task.estimate,
                                archivedAt: task.archivedAt,
                            })),
                        nextCursor: page.nextCursor,
                    };
                }
                if (
                    [input.parent !== undefined, input.under !== undefined, input.roots === true].filter(Boolean)
                        .length > 1
                )
                    throw invalid('Give only one of parent, under or roots');
                const [context, users] = await Promise.all([board(), assignees()]);
                const root = input.parent ?? input.under;
                const rootId = root ? (await detail(root)).task.id : undefined;
                const descendants = new Set<string>();
                if (input.under && rootId) {
                    const pending = [rootId];
                    for (let index = 0; index < pending.length; index++) {
                        for (const task of context.tasks) {
                            if (task.parentId !== pending[index] || descendants.has(task.id)) continue;
                            descendants.add(task.id);
                            pending.push(task.id);
                        }
                    }
                }
                let since: number | undefined;
                if (input.updatedSince) {
                    const duration = /^(\d+)(m|h|d|w)$/.exec(input.updatedSince);
                    since = duration
                        ? Date.now() -
                          Number(duration[1]) *
                              ({ m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[duration[2]] ?? 0)
                        : Date.parse(input.updatedSince);
                    if (!Number.isFinite(since))
                        throw invalid('updatedSince must be an ISO date or duration such as 90m, 12h, 7d or 2w');
                }
                const linked = input.mine
                    ? new Set(local ? local.taskIds() : (await chatTasks()).map(task => task.id))
                    : undefined;
                const status = input.status?.trim().toLowerCase();
                const closed = new Set(
                    context.statuses.filter(item => ['done', 'canceled'].includes(item.category)).map(item => item.id)
                );
                const wanted =
                    input.assignees &&
                    named(input.assignees, [...context.tasks.flatMap(task => assigneesOf(task)), ...users]).map(
                        assigneeKey
                    );
                const closedDependencies = new Set(
                    context.tasks.filter(task => closed.has(task.statusId)).map(task => task.id)
                );
                if (input.ready || input.blocked) {
                    const missing = [
                        ...new Set(
                            context.tasks
                                .flatMap(task => task.dependsOn)
                                .filter(id => !context.tasks.some(task => task.id === id))
                        ),
                    ];
                    await Promise.all(
                        missing.map(async id => {
                            const dependency = await detail(id);
                            if (
                                closed.has(dependency.task.statusId) ||
                                ['done', 'canceled'].includes(dependency.statusCategory ?? '')
                            )
                                closedDependencies.add(id);
                        })
                    );
                }
                const scoped = context.tasks.filter(
                    task =>
                        task.archivedAt === null &&
                        (!input.parent || task.parentId === rootId) &&
                        (!input.under || descendants.has(task.id)) &&
                        (!input.roots || task.parentId === null)
                );
                const counts: Record<string, number> = {};
                for (const task of scoped) {
                    const category = context.statuses.find(status => status.id === task.statusId)?.category;
                    if (category) counts[category] = (counts[category] ?? 0) + 1;
                }
                const tasks = scoped.filter(task => {
                    const taskStatus = context.statuses.find(item => item.id === task.statusId);
                    if (task.archivedAt !== null) return false;
                    if (
                        !input.all &&
                        !status &&
                        !input.query &&
                        !['todo', 'active', 'review'].includes(taskStatus?.category ?? '')
                    )
                        return false;
                    const openDependencies = task.dependsOn.some(id => !closedDependencies.has(id));
                    if (input.ready && (closed.has(task.statusId) || openDependencies)) return false;
                    if (input.blocked && (closed.has(task.statusId) || !openDependencies)) return false;
                    if (input.running && !task.claim) return false;
                    if (since !== undefined && task.updatedAt < since) return false;
                    if (
                        input.label &&
                        !input.label.some(name =>
                            task.labelIds.some(id => {
                                const label = context.labels.find(item => item.id === id);
                                return label?.id === name || label?.name.toLowerCase() === name.toLowerCase();
                            })
                        )
                    )
                        return false;
                    if (
                        status &&
                        taskStatus?.id !== input.status &&
                        taskStatus?.name.toLowerCase() !== status &&
                        taskStatus?.category !== status
                    )
                        return false;
                    if (input.priority && !input.priority.includes(task.priority ?? 'none')) return false;
                    if (wanted && !assigneesOf(task).some(item => wanted.includes(assigneeKey(item)))) return false;
                    if (linked && !linked.has(task.id)) return false;
                    const words = input.query?.trim().toLowerCase();
                    return !words || `${task.key} ${task.title} ${task.description}`.toLowerCase().includes(words);
                });
                const order = input.sort ?? 'updated';
                if (input.sort !== undefined || !input.mine)
                    tasks.sort((left, right) =>
                        order === 'number'
                            ? left.number - right.number
                            : (order === 'created'
                                  ? right.createdAt - left.createdAt
                                  : right.updatedAt - left.updatedAt) || right.number - left.number
                    );
                if (input.reverse) tasks.reverse();
                const offset = input.cursor === undefined ? 0 : Number(input.cursor);
                if (!Number.isSafeInteger(offset) || offset < 0) throw invalid('Invalid task list cursor');
                const limit = input.limit ?? 25;
                const page = tasks.slice(offset, offset + limit);
                return {
                    total: tasks.length,
                    counts,
                    ...(offset + limit < tasks.length && { nextCursor: String(offset + limit) }),
                    spaceId: context.space.id,
                    revision: context.revision,
                    statuses: context.statuses.map(item => `${item.name} (${item.category})`),
                    tasks: page.map(task => {
                        const item = describe(task, context, users);
                        return {
                            key: item.key,
                            title: item.title,
                            status: item.status,
                            priority: item.priority,
                            estimate: item.estimate,
                            assignees: item.assignees.map(({ kind, name }) =>
                                kind === 'role' ? { kind, name } : name
                            ),
                            ...(item.parent && { parent: item.parent }),
                            ...(task.claim && { claimedBy: { chatId: task.claim.chatId, state: task.claim.state } }),
                        };
                    }),
                };
            },
            { cli: {} }
        ),
        defineTool(
            'task_get',
            'Reads one task from the collaboration backend: description, status, assignees, labels, references, claim, machine-qualified locations, children, dependents and comments.',
            z.strictObject({ taskId: taskRef }),
            async input => {
                const [result, context, users] = await Promise.all([detail(input.taskId), board(), assignees()]);
                const keyOf = (id: string) => context.tasks.find(item => item.id === id)?.key ?? id;
                return {
                    task: {
                        ...describe(result.task, context, users),
                        children: result.children.map(keyOf),
                        dependents: result.dependents.map(keyOf),
                        comments: result.comments,
                        attachments: result.attachments ?? [],
                    },
                };
            },
            { cli: { positional: ['taskId'] } }
        ),
        defineTool(
            'task_assignees',
            'Lists the people of the Space and the AI roles of its Organization that can be assigned to its tasks.',
            z.strictObject({}),
            async () => ({ assignees: await assignees() }),
            { cli: {} }
        ),
        defineTool(
            'task_create',
            'Creates a task in the Space on its collaboration backend. Without a status it starts in To do; use status "backlog" for deferred or future work outside the current run.',
            z.strictObject({
                title: z.string().min(1),
                description: z.string().optional(),
                dependsOn: z.array(taskRef).optional(),
                parent: taskRef.optional().describe(`The task the new one is part of; up to ${MAX_TASK_DEPTH} levels`),
                references: referencesField,
                labels: z.array(z.string()).optional().describe('Label names; a new name makes a label'),
                priority: z.enum([...taskPriority.options, 'none']).optional(),
                estimate: z.enum([...taskEstimate.options, 'none']).optional(),
                status: statusField,
                assignees: z
                    .array(z.string())
                    .optional()
                    .describe(
                        'People and AI roles by id or name (task_assignees lists them). An automation of the Space may start from it'
                    ),
                attach: attachField,
            }),
            async input => {
                const task = await client.request<BackendTask>('POST', '/tasks', {
                    priority: input.priority === 'none' ? null : input.priority,
                    estimate: input.estimate === 'none' ? null : input.estimate,
                    title: input.title,
                    description: input.description,
                    dependsOn: input.dependsOn,
                    parent: input.parent,
                    references: input.references?.map(reference),
                    labels: input.labels,
                    status: input.status,
                    ...(await assigneeFields(
                        { assignees: input.assignees?.length ? input.assignees : undefined },
                        async () => []
                    )),
                });
                const attachments = input.attach?.length
                    ? await attachAfterWrite(task, input.attach, 'created')
                    : undefined;
                let linked: true | { linked: false; reason: string } = true;
                try {
                    await recordLocal(task.id, local);
                } catch (error) {
                    linked = { linked: false, reason: error instanceof Error ? error.message : 'failed' };
                }
                const [context, users] = await Promise.all([board(), assignees()]);
                return {
                    task: {
                        ...describe(task, context, users),
                        ...(attachments && { attachments }),
                    },
                    ...(linked !== true && linked),
                };
            },
            { cli: { positional: ['title'] } }
        ),
        defineTool(
            'task_update',
            'Changes a task on the collaboration backend. Adding or removing labels or dependencies is checked against the revision read first: a concurrent change fails with a conflict instead of being overwritten.',
            z.strictObject({
                taskId: taskRef,
                title: z.string().min(1).optional(),
                description: z.string().optional().describe('The whole new text'),
                priority: z.enum([...taskPriority.options, 'none']).optional(),
                estimate: z.enum([...taskEstimate.options, 'none']).optional(),
                status: statusField,
                dependsOn: z.array(taskRef).optional().describe('The complete list'),
                addDependsOn: z.array(taskRef).optional(),
                removeDependsOn: z.array(taskRef).optional(),
                parent: taskRef.optional(),
                clearParent: z.boolean().optional(),
                references: referencesField,
                addReferences: referencesField,
                removeReferences: referencesField,
                addLabels: z.array(z.string()).optional(),
                removeLabels: z.array(z.string()).optional(),
                assignees: z.array(z.string()).optional().describe('The complete list of people and AI roles'),
                addAssignees: z.array(z.string()).optional().describe('People and AI roles by id or name'),
                removeAssignees: z.array(z.string()).optional(),
                unassign: z.boolean().optional().describe('Take everybody off'),
                attach: attachField,
                expectedRevision: z
                    .number()
                    .int()
                    .optional()
                    .describe('Fail with a conflict unless the task is at this revision'),
            }),
            async input => {
                if (input.dependsOn && (input.addDependsOn || input.removeDependsOn))
                    throw invalid(
                        'dependsOn is the whole list; do not combine it with addDependsOn or removeDependsOn'
                    );
                if (input.references && (input.addReferences || input.removeReferences))
                    throw invalid(
                        'references is the whole list; do not combine it with addReferences or removeReferences'
                    );
                if (input.parent !== undefined && input.clearParent)
                    throw invalid('Give parent or clearParent, not both');
                if (
                    [input.assignees, input.addAssignees ?? input.removeAssignees, input.unassign || undefined].filter(
                        way => way !== undefined
                    ).length > 1
                )
                    throw invalid('Give assignees, addAssignees with removeAssignees, or unassign');
                const relative =
                    input.addDependsOn ||
                    input.removeDependsOn ||
                    input.addLabels ||
                    input.removeLabels ||
                    input.addReferences ||
                    input.removeReferences;
                let expectedRevision = input.expectedRevision;
                let dependsOn = input.dependsOn;
                let labels: string[] | undefined;
                let references = input.references?.map(reference);
                if (relative) {
                    const [current, context] = await Promise.all([detail(input.taskId), board()]);
                    expectedRevision ??= current.task.revision;
                    const keyOf = (id: string) => context.tasks.find(item => item.id === id)?.key ?? id;
                    if (input.addReferences || input.removeReferences) {
                        const removed = new Set((input.removeReferences ?? []).map(item => spell(reference(item))));
                        const kept = current.task.references.filter(item => !removed.has(spell(item)));
                        const unique = new Map(kept.map(item => [spell(item), item]));
                        for (const item of input.addReferences ?? []) {
                            const parsed = reference(item);
                            unique.set(spell(parsed), parsed);
                        }
                        references = [...unique.values()];
                    }
                    const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
                    if (input.addDependsOn || input.removeDependsOn) {
                        const removed = await Promise.all(
                            (input.removeDependsOn ?? []).map(async ref => (await detail(ref)).task.id)
                        );
                        dependsOn = [
                            ...current.task.dependsOn.filter(id => !removed.includes(id)).map(keyOf),
                            ...(input.addDependsOn ?? []),
                        ];
                    }
                    if (input.addReferences || input.removeReferences) {
                        const removed = new Set(
                            (input.removeReferences ?? []).map(item => referenceKey(reference(item)))
                        );
                        references = current.task.references
                            .map(reference)
                            .filter(item => !removed.has(referenceKey(item)));
                        const existing = new Set(references.map(referenceKey));
                        for (const item of (input.addReferences ?? []).map(reference)) {
                            const key = referenceKey(item);
                            const index = references.findIndex(held => referenceKey(held) === key);
                            if (index >= 0 && item.kind === 'url' && item.title) references[index] = item;
                            if (!existing.has(key)) {
                                references.push(item);
                                existing.add(key);
                            }
                        }
                    }
                    if (input.addLabels || input.removeLabels) {
                        const names = current.task.labelIds.map(
                            id => context.labels.find(label => label.id === id)?.name ?? id
                        );
                        labels = [
                            ...names.filter(name => !(input.removeLabels ?? []).some(other => same(other, name))),
                            ...(input.addLabels ?? []).filter(name => !names.some(other => same(other, name))),
                        ];
                    }
                }
                const patch = {
                    priority: input.priority === 'none' ? null : input.priority,
                    estimate: input.estimate === 'none' ? null : input.estimate,
                    title: input.title,
                    description: input.description,
                    status: input.status,
                    dependsOn,
                    parent: input.clearParent ? null : input.parent,
                    references,
                    labels,
                    ...(await assigneeFields(input, async () => assigneesOf((await detail(input.taskId)).task))),
                    expectedRevision,
                };
                const operationId = crypto.randomUUID();
                if (input.status !== undefined) {
                    onTaskUpdate?.(operationId, { phase: 'pending', taskRef: input.taskId, status: input.status });
                }
                let task: BackendTask;
                try {
                    task = await client.request<BackendTask>(
                        'PATCH',
                        `/tasks/${encodeURIComponent(input.taskId)}`,
                        patch
                    );
                } catch (error) {
                    if (input.status !== undefined) onTaskUpdate?.(operationId, { phase: 'failed' });
                    throw error;
                }
                onTaskUpdate?.(operationId, { phase: 'committed', task });
                const attachments = input.attach?.length
                    ? await attachAfterWrite(task, input.attach, 'updated')
                    : undefined;
                const [context, users] = await Promise.all([board(), assignees()]);
                return {
                    task: {
                        ...describe(task, context, users),
                        ...(attachments && { attachments }),
                    },
                };
            },
            { cli: { positional: ['taskId'] } }
        ),
        defineTool(
            'task_attach',
            'Uploads files to a task by absolute path: screenshots, documents, logs, at most 25 MB each and 50 per task.',
            z.strictObject({ taskId: taskRef, paths: z.array(z.string()).min(1) }),
            async input => ({ attachments: await uploadPaths(input.taskId, input.paths) }),
            { cli: { positional: ['taskId', 'paths'] } }
        ),
        defineTool(
            'task_detach',
            'Removes a file from a task by its attachment id or exact filename.',
            z.strictObject({ taskId: taskRef, attachment: z.string().min(1) }),
            async input => {
                const target = await attachmentNamed(input.taskId, input.attachment);
                return client.request<{ attachmentId: string }>(
                    'DELETE',
                    `/tasks/${encodeURIComponent(input.taskId)}/attachments/${encodeURIComponent(target.id)}`
                );
            },
            { cli: { positional: ['taskId', 'attachment'] } }
        ),
        defineTool(
            'task_comment',
            'Adds a Markdown comment to a task on the collaboration backend, authored by this run.',
            z.strictObject({ taskId: taskRef, body: z.string() }),
            async input => ({
                comment: await client.request<BackendTaskComment>(
                    'POST',
                    `/tasks/${encodeURIComponent(input.taskId)}/comments`,
                    { body: input.body }
                ),
            }),
            { cli: { positional: ['taskId', 'body'], stdin: 'body' } }
        ),
        defineTool(
            'task_comments',
            'Reads comments of a task on the collaboration backend, oldest first; pass nextCursor as cursor for another page.',
            z.strictObject({
                taskId: taskRef,
                limit: z.number().int().min(1).max(100).optional(),
                cursor: z.string().optional(),
            }),
            async input => {
                const all = (await detail(input.taskId)).comments;
                const offset = input.cursor === undefined ? 0 : Number(input.cursor);
                if (!Number.isSafeInteger(offset) || offset < 0) throw invalid('Invalid comment cursor');
                const limit = input.limit ?? 100;
                const comments = all.slice(offset, offset + limit);
                return {
                    comments,
                    total: all.length,
                    shown: comments.length,
                    ...(offset + limit < all.length && { nextCursor: String(offset + limit) }),
                };
            },
            { cli: { positional: ['taskId'] } }
        ),
        defineTool(
            'task_claim',
            'Claims a task for this chat on this machine. One chat holds a task at a time: a claim held by another chat fails with a conflict. The claim is recorded as pending, then accepted.',
            z.strictObject({ taskId: taskRef }),
            async input => {
                if (!run.chatId) throw invalid('This run has no chat');
                await client.request('PUT', `/machine-chats/${encodeURIComponent(client.chatId ?? run.chatId)}`, {
                    projectId: run.projectId,
                    runStatus: run.status,
                });
                const pending = await client.request<BackendTaskClaim>(
                    'POST',
                    `/tasks/${encodeURIComponent(input.taskId)}/claims`
                );
                if (pending.state === 'accepted') return { claim: pending };
                try {
                    return {
                        claim: await client.request<BackendTaskClaim>('POST', `/claims/${pending.id}`, {
                            state: 'accepted',
                        }),
                    };
                } catch (error) {
                    // The claim stays pending on the backend: say so, so nobody assumes the work started.
                    throw invalid(
                        `Claim ${pending.id} was recorded but not accepted (${error instanceof Error ? error.message : 'unknown'}); task_release can drop it`
                    );
                }
            },
            { cli: { positional: ['taskId'] } }
        ),
        defineTool(
            'task_release',
            "Ends this chat's claim on a task: released when the work stops normally, failed with a reason otherwise.",
            z.strictObject({ taskId: taskRef, failed: z.string().optional().describe('Why the work failed') }),
            async input => {
                const { task } = await detail(input.taskId);
                if (!task.claim || task.claim.chatId !== client.chatId)
                    throw invalid(`This chat holds no claim on ${task.key}`);
                return {
                    claim: await client.request<BackendTaskClaim>('POST', `/claims/${task.claim.id}`, {
                        state: input.failed ? 'failed' : 'released',
                        reason: input.failed,
                    }),
                };
            },
            { cli: { positional: ['taskId'] } }
        ),
        defineTool(
            'task_location_add',
            'Declares where this task’s work lives on this machine: an absolute checkout path, optionally an HTTPS pull request URL. The backend records the machine, chat and run.',
            z.strictObject({ taskId: taskRef, path: z.string(), prUrl: z.string().optional() }),
            async input => {
                const location = await client.request<BackendTaskLocation>(
                    'POST',
                    `/tasks/${encodeURIComponent(input.taskId)}/locations`,
                    { path: input.path, prUrl: input.prUrl }
                );
                const prUrl = location.prUrl ?? input.prUrl;
                if (prUrl) onLocationPr?.(prUrl, location.path ?? input.path);
                return { location };
            },
            { cli: { positional: ['taskId'] } }
        ),
        defineTool(
            'task_link',
            "Lists an existing task in this chat's task list on the collaboration backend. Archived and canceled tasks are refused. Does not change its status or claim it. Repeating the call is safe.",
            z.strictObject({ taskId: taskRef }),
            async input => {
                await recordLocal(input.taskId, local);
                return { task: await described((await detail(input.taskId)).task) };
            },
            { cli: { positional: ['taskId'] } }
        ),
        defineTool(
            'task_archive',
            "Archives closed tasks on the collaboration backend, each with every task inside it. An open task is refused unless cancel moves it to Canceled; a task claimed by another chat is refused (this chat's own claim is released). Tasks are archived one by one in the given order: on an error the result names those already archived.",
            z.strictObject({
                taskId: z.array(taskRef).min(1).describe('The tasks to archive, each by key'),
                cancel: z.boolean().optional().describe('Cancel the open tasks among them first'),
            }),
            async input => {
                const archived: string[] = [];
                const canceled: string[] = [];
                for (const taskId of input.taskId) {
                    try {
                        const result = await client.request<{ archived: string[]; canceled: string[] }>(
                            'POST',
                            `/tasks/${encodeURIComponent(taskId)}/archive`,
                            { cancel: input.cancel ?? false }
                        );
                        archived.push(...result.archived);
                        canceled.push(...result.canceled);
                    } catch (error) {
                        throw invalid(
                            `${taskId}: ${error instanceof Error ? error.message : 'failed'}${archived.length ? `; already archived: ${(await keys(archived)).join(', ')}` : ''}`
                        );
                    }
                }
                return {
                    archived: await keys(archived),
                    ...(canceled.length > 0 && { canceled: await keys(canceled) }),
                };
            },
            { cli: { positional: ['taskId'] } }
        ),
        defineTool(
            'task_unarchive',
            'Brings archived tasks back to the board on the collaboration backend, each with the tasks archived together with it. A task whose parent is archived is refused: restore the parent first.',
            z.strictObject({
                taskId: z.array(taskRef).min(1).describe('The archived tasks to bring back, each by key'),
            }),
            async input => {
                const restored: string[] = [];
                for (const taskId of input.taskId) {
                    try {
                        const result = await client.request<{ restored: string[] }>(
                            'POST',
                            `/tasks/${encodeURIComponent(taskId)}/unarchive`
                        );
                        restored.push(...result.restored);
                    } catch (error) {
                        throw invalid(
                            `${taskId}: ${error instanceof Error ? error.message : 'failed'}${restored.length ? `; already restored: ${(await keys(restored)).join(', ')}` : ''}`
                        );
                    }
                }
                return { restored: await keys(restored) };
            },
            { cli: { positional: ['taskId'] } }
        ),
        defineTool(
            'task_location_update',
            'Updates one declared place on this machine by its ID. Set clearPr to remove its pull request.',
            z.strictObject({
                taskId: taskRef,
                locationId: z.string(),
                path: z.string().optional(),
                prUrl: z.string().optional(),
                clearPr: z.boolean().optional(),
            }),
            async input => {
                if (input.clearPr && input.prUrl !== undefined) throw invalid('Use prUrl or clearPr, not both');
                const location = await client.request<BackendTaskLocation>(
                    'PATCH',
                    `/tasks/${encodeURIComponent(input.taskId)}/locations/${encodeURIComponent(input.locationId)}`,
                    { path: input.path, prUrl: input.clearPr ? null : input.prUrl }
                );
                if (input.prUrl) onLocationPr?.(location.prUrl ?? input.prUrl, location.path ?? input.path ?? '');
                return { location };
            },
            { cli: { positional: ['taskId', 'locationId'] } }
        ),
        defineTool(
            'task_location_remove',
            'Removes one declared place on this machine by its ID.',
            z.strictObject({ taskId: taskRef, locationId: z.string() }),
            async input =>
                client.request<{ ok: true }>(
                    'DELETE',
                    `/tasks/${encodeURIComponent(input.taskId)}/locations/${encodeURIComponent(input.locationId)}`
                ),
            { cli: { positional: ['taskId', 'locationId'] } }
        ),
    ];
}
