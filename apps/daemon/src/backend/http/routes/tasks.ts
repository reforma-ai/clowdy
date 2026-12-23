import { aiMemberSchema, TASK_RETENTION_DAYS, taskEstimate, taskPriority } from '@clowdy/protocol';
import { z } from 'zod';

import { preserveImportedTaskArchive } from '../../taskRetention';
import { emptyBodySchema, parseJson, safeNonNegativeInt } from '../validation';

import type { BackendSpaceImport, BackendTaskInput } from '@clowdy/protocol';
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
});

const taskReferenceSchema = z.strictObject({
    folderId: z.string(),
    path: z.string(),
});

const taskBaseFields = {
    priority: taskPriority.nullable().optional(),
    estimate: taskEstimate.nullable().optional(),
    description: z.string().optional(),
    status: z.string().optional(),
    parent: z.string().nullable().optional(),
    dependsOn: z.array(z.string()).optional(),
    labels: z.array(z.string()).optional(),
    references: z.array(taskReferenceSchema).optional(),
    assigneeUserId: z.string().nullable().optional(),
};

const createTaskSchema = z.strictObject({
    title: z.unknown().optional(),
    ...taskBaseFields,
});

const updateTaskSchema = z.strictObject({
    title: z.string().optional(),
    expectedRevision: z.number().int().safe().optional(),
    ...taskBaseFields,
});

const commentBodySchema = z.strictObject({
    body: z.string(),
});

const settleClaimSchema = z.strictObject({
    state: z.enum(['accepted', 'failed', 'released']),
    reason: z.string().optional(),
});

const addLocationSchema = z.strictObject({
    path: z.string(),
    prUrl: z.string().optional(),
});

const updateLocationSchema = z.strictObject({
    path: z.string().optional(),
    prUrl: z.string().nullable().optional(),
});

const createLabelSchema = z.strictObject({
    name: z.string(),
    color: z.string().optional(),
});

const updateLabelSchema = z.strictObject({
    name: z.string().optional(),
    color: z.string().optional(),
});

const archiveSingleSchema = z.strictObject({
    cancel: z.boolean().optional(),
});

const archiveBatchSchema = z.strictObject({
    taskIds: z.unknown().optional(),
    cancel: z.unknown().optional(),
});

const localChatSchema = z.strictObject({
    runStatus: z.string().optional(),
});

const registerMachineChatSchema = z.strictObject({
    projectId: z.string().optional(),
    runStatus: z.string().nullable().optional(),
});

const statusCategorySchema = z.enum(['backlog', 'todo', 'active', 'review', 'done', 'canceled']);

const spaceImportSchema = z.strictObject({
    mode: z.enum(['initial', 'merge']).optional(),
    includeAttachmentTaskIds: z.boolean().optional(),
    prefix: z.string(),
    nextNumber: z.number().int().optional(),
    statuses: z
        .array(
            z.strictObject({
                id: z.string(),
                name: z.string(),
                category: statusCategorySchema,
                position: z.number(),
            })
        )
        .optional(),
    labels: z
        .array(
            z.strictObject({
                id: z.string(),
                name: z.string(),
                color: z.string(),
            })
        )
        .optional(),
    aiMembers: z.array(aiMemberSchema).optional(),
    tasks: z
        .array(
            z.strictObject({
                id: z.string(),
                number: z.number(),
                title: z.string(),
                description: z.string(),
                statusId: z.string(),
                priority: taskPriority.nullable().optional(),
                estimate: taskEstimate.nullable().optional(),
                parentId: z.string().nullable().optional(),
                aiMemberId: z.string().nullable().optional(),
                createdAt: z.number(),
                updatedAt: z.number(),
                closedAt: z.number().nullable().optional(),
                archivedAt: z.number().nullable().optional(),
                labelIds: z.array(z.string()).default([]),
                dependsOn: z.array(z.string()).optional(),
                references: z.array(taskReferenceSchema).optional(),
            })
        )
        .optional(),
    comments: z
        .array(
            z.strictObject({
                id: z.string(),
                taskId: z.string(),
                body: z.string(),
                createdAt: z.number(),
                editedAt: z.number().optional(),
            })
        )
        .optional(),
    locations: z
        .array(
            z.strictObject({
                id: z.string(),
                taskId: z.string(),
                machineId: z.string(),
                chatId: z.string(),
                runId: z.string().nullable().optional(),
                path: z.string(),
                prUrl: z.string().nullable().optional(),
            })
        )
        .optional(),
    localChats: z
        .array(
            z.strictObject({
                taskId: z.string(),
                machineId: z.string(),
                localChatId: z.string(),
                createdAt: z.number(),
                updatedAt: z.number(),
            })
        )
        .optional(),
});

export function taskRoutes(services: BackendRouteServices): RouteEntry[] {
    const { store, tasks, retention } = services;

    return [
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/task-attachment-usage$/,
            async ({ tx, actor, params: [spaceId] }) => {
                const { space } = await store.spaceFor(tx, actor, spaceId!);
                return store.attachmentQuota.usage(tx, space.teamId);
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
                await store.assertSpaceWritable(tx, space!);
                return retention.put(tx, actor, space!, parseJson(body, taskRetentionPutSchema));
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/task-retention\/preview$/,
            async ({ tx, actor, params: [space], body }) => {
                const current = await store.space(tx, actor, space!);
                await store.assertTeamAdmin(tx, actor, current.teamId);
                await store.assertSpaceWritable(tx, space!);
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
            ({ tx, actor, params: [space], body }) =>
                tasks.createLabel(tx, actor, space!, parseJson(body, createLabelSchema)),
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)\/labels\/([^/]+)$/,
            ({ tx, actor, params: [space, label], body }) =>
                tasks.updateLabel(tx, actor, space!, label!, parseJson(body, updateLabelSchema)),
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/labels\/([^/]+)$/,
            ({ tx, actor, params: [space, label] }) => tasks.deleteLabel(tx, actor, space!, label!),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/archive$/,
            async ({ tx, actor, params: [space], body, execution }) =>
                tasks.archiveBatch(tx, actor, space!, parseJson(body, archiveBatchSchema), execution),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/archive$/,
            async ({ tx, actor, params: [space, task], body, execution }) => {
                const { cancel } = parseJson(body, archiveSingleSchema);
                return tasks.archive(tx, actor, space!, task!, cancel === true, execution);
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/unarchive$/,
            ({ tx, actor, params: [space, task], body }) => {
                parseJson(body, emptyBodySchema);
                return tasks.unarchive(tx, actor, space!, task!);
            },
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/comments\/([^/]+)$/,
            ({ tx, actor, params: [space, task, comment], body, execution }) => {
                const parsed = parseJson(body, commentBodySchema);
                return tasks.editComment(tx, actor, space!, task!, comment!, parsed.body, execution);
            },
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/comments\/([^/]+)$/,
            ({ tx, actor, params: [space, task, comment], execution }) =>
                tasks.deleteComment(tx, actor, space!, task!, comment!, execution),
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/locations\/([^/]+)$/,
            ({ tx, actor, params: [space, task, location], body, execution }) =>
                tasks.updateLocation(
                    tx,
                    actor,
                    space!,
                    task!,
                    location!,
                    parseJson(body, updateLocationSchema),
                    execution
                ),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/ai-members$/,
            ({ tx, actor, params: [space] }) => tasks.aiMembers(tx, actor, space!),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/ai-members$/,
            ({ tx, actor, params: [space], body }) => tasks.saveAiMember(tx, actor, space!, body),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/assignees$/,
            ({ tx, actor, params: [space] }) => tasks.assignees(tx, actor, space!),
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
            ({ tx, actor, params: [space], body, execution }) =>
                tasks.create(
                    tx,
                    actor,
                    space!,
                    parseJson(body, createTaskSchema) as BackendTaskInput & { title: string },
                    execution
                ),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)$/,
            ({ tx, actor, params: [space, task] }) => tasks.detail(tx, actor, space!, task!, { readOnly: true }),
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)$/,
            ({ tx, actor, params: [space, task], body, execution }) =>
                tasks.update(tx, actor, space!, task!, parseJson(body, updateTaskSchema), execution),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/comments$/,
            ({ tx, actor, params: [space, task], body, execution }) => {
                const parsed = parseJson(body, commentBodySchema);
                return tasks.comment(tx, actor, space!, task!, parsed.body, execution);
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
            ({ tx, actor, params: [space, task], body, execution }) =>
                tasks.addLocation(tx, actor, space!, task!, parseJson(body, addLocationSchema), execution),
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/locations\/([^/]+)$/,
            async ({ tx, actor, params: [space, task, location] }) => {
                await tasks.removeLocation(tx, actor, space!, task!, location!);
                return { ok: true };
            },
        ],
    ];
}
