import {
    isSafeTaskOutputUrl,
    MAX_TASK_ASSIGNEES,
    MAX_TASK_OUTPUT_TITLE,
    MAX_TASK_OUTPUT_URL,
    TASK_RETENTION_DAYS,
    taskEstimate,
    taskPriority,
} from '@clowdy/protocol';
import { z } from 'zod';

import { BackendError } from '../../errors';
import { idempotencyKeySchema } from '../../idempotency';
import { preserveImportedTaskArchive } from '../../taskRetention';
import { assertChatOwner } from '../../tasks';
import { emptyBodySchema, parseJson, safeNonNegativeInt } from '../validation';

import type { BackendPrincipal, BackendSpaceImport, BackendTaskInput } from '@clowdy/protocol';
import type { BackendTransaction } from '../../database';
import type { BackendMachines } from '../../machines';
import type { BackendExecution } from '../../tasks';
import type { BackendRouteServices, RouteEntry } from './types';

const retentionDaysSchema = z.union([
    z.literal('never'),
    z.number().refine(value => TASK_RETENTION_DAYS.some(days => days === value)),
]);

const taskRetentionPutSchema = z.strictObject({
    archiveAfterDays: retentionDaysSchema,
    deleteAfterDays: retentionDaysSchema,
    revision: safeNonNegativeInt,
});

const taskRetentionPreviewSchema = z.strictObject({
    deleteAfterDays: retentionDaysSchema,
});

const createFolderSchema = z.strictObject({
    name: z.string(),
    gitUrl: z.string().optional(),
});

const updateFolderSchema = z.strictObject({
    name: z.string().optional(),
    gitUrl: z.string().nullable().optional(),
    replacesGitUrl: z.string().nullable().optional(),
});

const taskReferenceSchema = z.union([
    z.strictObject({ kind: z.literal('file').optional(), folderId: z.string(), path: z.string() }),
    z.strictObject({
        kind: z.literal('url'),
        url: z
            .string()
            .trim()
            .min(1)
            .max(MAX_TASK_OUTPUT_URL)
            .refine(isSafeTaskOutputUrl, 'The output URL must use HTTP or HTTPS without credentials'),
        title: z.string().trim().min(1).max(MAX_TASK_OUTPUT_TITLE).optional(),
    }),
]);

const assigneeRef = z.strictObject({
    kind: z.enum(['user', 'role']),
    id: z.string().max(200),
    name: z.string().max(1000).optional(),
});
const assigneeRefs = z.array(assigneeRef).max(MAX_TASK_ASSIGNEES);

const taskBaseFields = {
    priority: taskPriority.nullable().optional(),
    estimate: taskEstimate.nullable().optional(),
    description: z.string().optional(),
    status: z.string().optional(),
    parent: z.string().nullable().optional(),
    dependsOn: z.array(z.string()).optional(),
    labels: z.array(z.string()).optional(),
    references: z.array(taskReferenceSchema).optional(),
    assignees: assigneeRefs.optional(),
    addAssignees: assigneeRefs.optional(),
    removeAssignees: assigneeRefs.optional(),
    // From an app that is older than the list.
    assigneeUserId: z.string().nullable().optional(),
};

const optionalIdempotencyBodySchema = z.strictObject({
    idempotencyKey: idempotencyKeySchema.optional(),
});

const createTaskSchema = z.strictObject({
    title: z.unknown().optional(),
    idempotencyKey: idempotencyKeySchema.optional(),
    ...taskBaseFields,
});

const updateTaskSchema = z.strictObject({
    title: z.string().optional(),
    expectedRevision: z.number().int().safe().optional(),
    idempotencyKey: idempotencyKeySchema.optional(),
    ...taskBaseFields,
});

const commentBodySchema = z.strictObject({
    body: z.string(),
    idempotencyKey: idempotencyKeySchema.optional(),
});

const settleClaimSchema = z.strictObject({
    state: z.enum(['accepted', 'failed', 'released']),
    reason: z.string().optional(),
});

const addLocationSchema = z.strictObject({
    path: z.string(),
    prUrl: z.string().optional(),
    idempotencyKey: idempotencyKeySchema.optional(),
});

const updateLocationSchema = z.strictObject({
    path: z.string().optional(),
    prUrl: z.string().nullable().optional(),
    idempotencyKey: idempotencyKeySchema.optional(),
});

const createLabelSchema = z.strictObject({
    name: z.string(),
    color: z.string().optional(),
    idempotencyKey: idempotencyKeySchema.optional(),
});

const updateLabelSchema = z.strictObject({
    name: z.string().optional(),
    color: z.string().optional(),
    idempotencyKey: idempotencyKeySchema.optional(),
});

const archiveSingleSchema = z.strictObject({
    cancel: z.boolean().optional(),
    idempotencyKey: idempotencyKeySchema.optional(),
});

const archiveBatchSchema = z.strictObject({
    taskIds: z.unknown().optional(),
    cancel: z.unknown().optional(),
    idempotencyKey: idempotencyKeySchema.optional(),
});

const localChatSchema = z.strictObject({
    runStatus: z.string().optional(),
});

const registerMachineChatSchema = z.strictObject({
    projectId: z.string().optional(),
    runStatus: z.string().nullable().optional(),
});

const statusCategorySchema = z.enum(['backlog', 'todo', 'active', 'review', 'done', 'canceled']);

/** Identifiers are not part of the text an Organization is charged for, so an import may not hide any in them. */
const importedId = z.string().max(300);

const spaceImportSchema = z.strictObject({
    mode: z.enum(['initial', 'merge']).optional(),
    includeAttachmentTaskIds: z.boolean().optional(),
    prefix: z.string(),
    nextNumber: z.number().int().optional(),
    statuses: z
        .array(
            z.strictObject({
                id: importedId,
                name: z.string().max(1000),
                category: statusCategorySchema,
                position: z.number(),
            })
        )
        .max(500)
        .optional(),
    labels: z
        .array(
            z.strictObject({
                id: importedId,
                name: z.string(),
                color: z.string().max(100),
            })
        )
        .optional(),
    tasks: z
        .array(
            z.strictObject({
                id: importedId,
                number: z.number(),
                title: z.string(),
                description: z.string(),
                statusId: importedId,
                priority: taskPriority.nullable().optional(),
                estimate: taskEstimate.nullable().optional(),
                parentId: importedId.nullable().optional(),
                createdAt: z.number(),
                updatedAt: z.number(),
                closedAt: z.number().nullable().optional(),
                archivedAt: z.number().nullable().optional(),
                labelIds: z.array(z.string()).default([]),
                dependsOn: z.array(z.string()).optional(),
                references: z.array(taskReferenceSchema).optional(),
                assignees: z.array(assigneeRef.required()).max(MAX_TASK_ASSIGNEES).optional(),
            })
        )
        .optional(),
    comments: z
        .array(
            z.strictObject({
                id: importedId,
                taskId: importedId,
                body: z.string(),
                createdAt: z.number(),
                editedAt: z.number().optional(),
            })
        )
        .optional(),
    locations: z
        .array(
            z.strictObject({
                id: importedId,
                taskId: importedId,
                machineId: importedId,
                chatId: importedId,
                runId: importedId.nullable().optional(),
                path: z.string(),
                prUrl: z.string().nullable().optional(),
            })
        )
        .optional(),
    localChats: z
        .array(
            z.strictObject({
                taskId: importedId,
                machineId: importedId,
                localChatId: importedId,
                createdAt: z.number(),
                updatedAt: z.number(),
            })
        )
        .optional(),
});

export function taskRoutes(services: BackendRouteServices): RouteEntry[] {
    const { store, idempotency, tasks, retention } = services;

    async function runSpaceIdempotent<T>(options: {
        tx: BackendTransaction;
        actor: BackendPrincipal;
        machines: BackendMachines;
        space: string;
        access: 'actor' | 'member' | 'worker';
        execution?: BackendExecution;
        headerKey?: string;
        bodyKey?: unknown;
        route: string;
        payload: unknown;
        work: () => Promise<T>;
    }): Promise<T> {
        const key = idempotency.resolveKey(options.headerKey, options.bodyKey);
        if (!key) return options.work();
        const { machine } = await store.spaceFor(options.tx, options.actor, options.space);
        if (options.access === 'member' && (machine || options.actor.kind !== 'client')) {
            throw new BackendError('forbidden', 'Only a member can do this');
        }
        if (options.access === 'worker' && !machine) {
            throw new BackendError('forbidden', 'Only a worker machine acts for an execution');
        }
        if (options.actor.kind === 'worker' && options.execution?.ownerUserId !== undefined) {
            await assertChatOwner(
                store,
                options.machines,
                options.tx,
                machine!.id,
                options.execution.ownerUserId,
                options.space
            );
        }
        await store.assertSpaceExists(options.tx, options.space);
        return idempotency.run(options.tx, {
            scope: `space:${options.space}`,
            actor: options.actor,
            key,
            route: options.route,
            payload: options.payload,
            work: options.work,
        });
    }

    return [
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/task-attachment-usage$/,
            async ({ tx, actor, params: [spaceId] }) => {
                const { space } = await store.spaceFor(tx, actor, spaceId!);
                const text = await store.textQuota.usage(tx, space.teamId);
                return { ...(await store.attachmentQuota.usage(tx, space.teamId)), ...(text && { text }) };
            },
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/task-retention$/,
            ({ tx, actor, params: [space] }) => retention.get(tx, actor, space!),
        ],
        [
            'PUT',
            /^\/v1\/spaces\/([^/]+)\/task-retention$/,
            async ({ tx, actor, params: [space], body }) => {
                const current = await store.space(tx, actor, space!);
                await store.assertTeamAdmin(tx, actor, current.teamId);
                await store.assertSpaceExists(tx, space!);
                return retention.put(tx, actor, space!, parseJson(body, taskRetentionPutSchema));
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/task-retention\/preview$/,
            async ({ tx, actor, params: [space], body }) => {
                const current = await store.space(tx, actor, space!);
                await store.assertTeamAdmin(tx, actor, current.teamId);
                await store.assertSpaceExists(tx, space!);
                return retention.preview(tx, actor, space!, parseJson(body, taskRetentionPreviewSchema));
            },
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/folders$/,
            ({ tx, actor, params: [space] }) => tasks.folders(tx, actor, space!),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/folders$/,
            ({ tx, actor, params: [space], body }) =>
                tasks.createFolder(tx, actor, space!, parseJson(body, createFolderSchema)),
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)\/folders\/([^/]+)$/,
            ({ tx, actor, params: [space, folder], body }) =>
                tasks.updateFolder(tx, actor, space!, folder!, parseJson(body, updateFolderSchema)),
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/folders\/([^/]+)$/,
            ({ tx, actor, params: [space, folder] }) => tasks.deleteFolder(tx, actor, space!, folder!),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/attachments\/([^/]+)\/attach$/,
            ({ tx, actor, params: [space, task, attachment], body, execution }) => {
                parseJson(body, emptyBodySchema);
                return tasks.attachAttachment(tx, actor, space!, task!, attachment!, execution);
            },
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/attachments\/([^/]+)$/,
            ({ tx, actor, params: [space, task, attachment], execution }) =>
                tasks.detachAttachment(tx, actor, space!, task!, attachment!, execution),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/import$/,
            async ({ tx, actor, params: [space], body }) => {
                const input = parseJson(body, spaceImportSchema) as unknown as BackendSpaceImport;
                const result = await tasks.importSpace(tx, actor, space!, input);
                if (result.imported > 0) {
                    const importedIds = result.importedTaskIds && new Set(result.importedTaskIds);
                    if (
                        (input.tasks ?? []).some(
                            task => task.archivedAt != null && (!importedIds || importedIds.has(task.id))
                        )
                    )
                        await preserveImportedTaskArchive(tx, space!);
                }
                return result;
            },
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/chats\/([^/]+)\/tasks$/,
            ({ tx, actor, params: [space, chat] }) => tasks.linkedTasks(tx, actor, space!, chat!, { readOnly: true }),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/chats$/,
            ({ tx, actor, params: [space, task] }) => tasks.taskActivity(tx, actor, space!, task!, { readOnly: true }),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/local-chats$/,
            ({ tx, actor, params: [space, task], body, execution }) =>
                tasks.recordLocalChat(tx, actor, space!, task!, execution, parseJson(body, localChatSchema)),
        ],
        [
            'PUT',
            /^\/v1\/spaces\/([^/]+)\/machine-chats\/([^/]+)$/,
            ({ tx, actor, params: [space, chat], body, execution }) =>
                tasks.registerMachineChat(
                    tx,
                    actor,
                    space!,
                    chat!,
                    parseJson(body, registerMachineChatSchema),
                    execution
                ),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/archive$/,
            ({ tx, actor, params: [space], query }) =>
                tasks.archived(
                    tx,
                    actor,
                    space!,
                    { limit: query.get('limit'), after: query.get('after') },
                    { readOnly: true }
                ),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/labels$/,
            ({ tx, actor, machines, params: [space], body, idempotencyKey }) => {
                const { idempotencyKey: bodyKey, ...input } = parseJson(body, createLabelSchema);
                return runSpaceIdempotent({
                    tx,
                    actor,
                    machines,
                    space: space!,
                    access: 'member',
                    headerKey: idempotencyKey,
                    bodyKey,
                    route: `POST /v1/spaces/${space!}/labels`,
                    payload: input,
                    work: () => tasks.createLabel(tx, actor, space!, input),
                });
            },
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)\/labels\/([^/]+)$/,
            ({ tx, actor, machines, params: [space, label], body, idempotencyKey }) => {
                const { idempotencyKey: bodyKey, ...input } = parseJson(body, updateLabelSchema);
                return runSpaceIdempotent({
                    tx,
                    actor,
                    machines,
                    space: space!,
                    access: 'member',
                    headerKey: idempotencyKey,
                    bodyKey,
                    route: `PATCH /v1/spaces/${space!}/labels/${label!}`,
                    payload: input,
                    work: () => tasks.updateLabel(tx, actor, space!, label!, input),
                });
            },
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/labels\/([^/]+)$/,
            ({ tx, actor, machines, params: [space, label], idempotencyKey }) =>
                runSpaceIdempotent({
                    tx,
                    actor,
                    machines,
                    space: space!,
                    access: 'member',
                    headerKey: idempotencyKey,
                    route: `DELETE /v1/spaces/${space!}/labels/${label!}`,
                    payload: null,
                    work: () => tasks.deleteLabel(tx, actor, space!, label!),
                }),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/archive$/,
            async ({ tx, actor, machines, params: [space], body, execution, idempotencyKey }) => {
                const { idempotencyKey: bodyKey, ...input } = parseJson(body, archiveBatchSchema);
                return runSpaceIdempotent({
                    tx,
                    actor,
                    machines,
                    space: space!,
                    access: 'actor',
                    execution,
                    headerKey: idempotencyKey,
                    bodyKey,
                    route: `POST /v1/spaces/${space!}/tasks/archive`,
                    payload: input,
                    work: () => tasks.archiveBatch(tx, actor, space!, input, execution),
                });
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/archive$/,
            async ({ tx, actor, machines, params: [space, task], body, execution, idempotencyKey }) => {
                const { idempotencyKey: bodyKey, ...input } = parseJson(body, archiveSingleSchema);
                return runSpaceIdempotent({
                    tx,
                    actor,
                    machines,
                    space: space!,
                    access: 'actor',
                    execution,
                    headerKey: idempotencyKey,
                    bodyKey,
                    route: `POST /v1/spaces/${space!}/tasks/${task!}/archive`,
                    payload: input,
                    work: () => tasks.archive(tx, actor, space!, task!, input.cancel === true, execution),
                });
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/unarchive$/,
            ({ tx, actor, machines, params: [space, task], body, execution, idempotencyKey }) => {
                const { idempotencyKey: bodyKey } = parseJson(body, optionalIdempotencyBodySchema);
                return runSpaceIdempotent({
                    tx,
                    actor,
                    machines,
                    space: space!,
                    access: 'actor',
                    execution,
                    headerKey: idempotencyKey,
                    bodyKey,
                    route: `POST /v1/spaces/${space!}/tasks/${task!}/unarchive`,
                    payload: {},
                    work: () => tasks.unarchive(tx, actor, space!, task!, execution),
                });
            },
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/comments\/([^/]+)$/,
            ({ tx, actor, machines, params: [space, task, comment], body, execution, idempotencyKey }) => {
                const { idempotencyKey: bodyKey, ...input } = parseJson(body, commentBodySchema);
                return runSpaceIdempotent({
                    tx,
                    actor,
                    machines,
                    space: space!,
                    access: 'actor',
                    execution,
                    headerKey: idempotencyKey,
                    bodyKey,
                    route: `PATCH /v1/spaces/${space!}/tasks/${task!}/comments/${comment!}`,
                    payload: input,
                    work: () => tasks.editComment(tx, actor, space!, task!, comment!, input.body, execution),
                });
            },
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/comments\/([^/]+)$/,
            ({ tx, actor, machines, params: [space, task, comment], execution, idempotencyKey }) =>
                runSpaceIdempotent({
                    tx,
                    actor,
                    machines,
                    space: space!,
                    access: 'actor',
                    execution,
                    headerKey: idempotencyKey,
                    route: `DELETE /v1/spaces/${space!}/tasks/${task!}/comments/${comment!}`,
                    payload: null,
                    work: () => tasks.deleteComment(tx, actor, space!, task!, comment!, execution),
                }),
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/locations\/([^/]+)$/,
            ({ tx, actor, machines, params: [space, task, location], body, execution, idempotencyKey }) => {
                const { idempotencyKey: bodyKey, ...input } = parseJson(body, updateLocationSchema);
                return runSpaceIdempotent({
                    tx,
                    actor,
                    machines,
                    space: space!,
                    access: 'worker',
                    execution,
                    headerKey: idempotencyKey,
                    bodyKey,
                    route: `PATCH /v1/spaces/${space!}/tasks/${task!}/locations/${location!}`,
                    payload: input,
                    work: () => tasks.updateLocation(tx, actor, space!, task!, location!, input, execution),
                });
            },
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/assignees$/,
            ({ tx, actor, params: [space], query }) =>
                tasks.assignees(tx, actor, space!, { withRoles: query.get('include') === 'roles' }),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/revision$/,
            ({ tx, actor, params: [space] }) => tasks.revision(tx, actor, space!, { readOnly: true }),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/tasks$/,
            ({ tx, actor, params: [space] }) => tasks.board(tx, actor, space!, { readOnly: true }),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks$/,
            ({ tx, actor, machines, params: [space], body, execution, idempotencyKey }) => {
                const { idempotencyKey: bodyKey, ...input } = parseJson(body, createTaskSchema);
                return runSpaceIdempotent({
                    tx,
                    actor,
                    machines,
                    space: space!,
                    access: 'actor',
                    execution,
                    headerKey: idempotencyKey,
                    bodyKey,
                    route: `POST /v1/spaces/${space!}/tasks`,
                    payload: input,
                    work: () =>
                        tasks.create(tx, actor, space!, input as BackendTaskInput & { title: string }, execution),
                });
            },
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)$/,
            ({ tx, actor, params: [space, task] }) => tasks.detail(tx, actor, space!, task!, { readOnly: true }),
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)$/,
            ({ tx, actor, machines, params: [space, task], body, execution, idempotencyKey }) => {
                const { idempotencyKey: bodyKey, ...input } = parseJson(body, updateTaskSchema);
                return runSpaceIdempotent({
                    tx,
                    actor,
                    machines,
                    space: space!,
                    access: 'actor',
                    execution,
                    headerKey: idempotencyKey,
                    bodyKey,
                    route: `PATCH /v1/spaces/${space!}/tasks/${task!}`,
                    payload: input,
                    work: () => tasks.update(tx, actor, space!, task!, input, execution),
                });
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/comments$/,
            ({ tx, actor, machines, params: [space, task], body, execution, idempotencyKey }) => {
                const { idempotencyKey: bodyKey, ...input } = parseJson(body, commentBodySchema);
                return runSpaceIdempotent({
                    tx,
                    actor,
                    machines,
                    space: space!,
                    access: 'actor',
                    execution,
                    headerKey: idempotencyKey,
                    bodyKey,
                    route: `POST /v1/spaces/${space!}/tasks/${task!}/comments`,
                    payload: input,
                    work: () => tasks.comment(tx, actor, space!, task!, input.body, execution),
                });
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/claims$/,
            ({ tx, actor, params: [space, task], body, execution }) => {
                parseJson(body, emptyBodySchema);
                return tasks.claim(tx, actor, space!, task!, execution);
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/claims\/([^/]+)$/,
            ({ tx, actor, params: [space, claim], body, execution }) => {
                const parsed = parseJson(body, settleClaimSchema);
                return tasks.settleClaim(tx, actor, space!, claim!, parsed.state, parsed.reason, execution);
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/locations$/,
            ({ tx, actor, machines, params: [space, task], body, execution, idempotencyKey }) => {
                const { idempotencyKey: bodyKey, ...input } = parseJson(body, addLocationSchema);
                return runSpaceIdempotent({
                    tx,
                    actor,
                    machines,
                    space: space!,
                    access: 'worker',
                    execution,
                    headerKey: idempotencyKey,
                    bodyKey,
                    route: `POST /v1/spaces/${space!}/tasks/${task!}/locations`,
                    payload: input,
                    work: () => tasks.addLocation(tx, actor, space!, task!, input, execution),
                });
            },
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/locations\/([^/]+)$/,
            ({ tx, actor, machines, params: [space, task, location], execution, idempotencyKey }) =>
                runSpaceIdempotent({
                    tx,
                    actor,
                    machines,
                    space: space!,
                    access: 'actor',
                    execution,
                    headerKey: idempotencyKey,
                    route: `DELETE /v1/spaces/${space!}/tasks/${task!}/locations/${location!}`,
                    payload: null,
                    work: async () => {
                        await tasks.removeLocation(tx, actor, space!, task!, location!);
                        return { ok: true };
                    },
                }),
        ],
    ];
}
