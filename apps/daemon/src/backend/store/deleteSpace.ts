import { stopRunsOfSpace } from '../automations/stops';
import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { recordAuditEvent } from './audit';
import { assertTeamAdminPrincipal } from './credentials';
import { readSpace } from './spaces';

import type { BackendPrincipal } from '@clowdy/protocol';
import type { BackendAccess } from '../access';
import type { BackendAttachmentQuota } from '../attachmentQuota';
import type { BackendTransaction } from '../database';
import type { BackendResourceAccess } from '../resourceAccess';

const TASKS = 'SELECT id FROM tasks WHERE "spaceId"=$1';

/** What hangs on a task of the Space, then what hangs on the Space: each table after the ones that point at it. */
const ROWS = [
    `task_comment_edits WHERE "commentId" IN (SELECT id FROM task_comments WHERE "taskId" IN (${TASKS}))`,
    ...[
        'task_attachments',
        'task_comments',
        'task_events',
        'task_label_links',
        'task_assignees',
        'task_references',
        'task_locations',
        'task_claims',
        'task_archive',
        'machine_chat_tasks',
        'task_local_chats',
        'task_deps',
    ].map(table => `${table} WHERE "taskId" IN (${TASKS})`),
    `scoped_settings WHERE "subjectId" IN (${TASKS})`,
    ...['automation_answers', 'automation_calls', 'automation_chats', 'automation_run_links'].map(
        table => `${table} WHERE "runId" IN (SELECT id FROM automation_runs WHERE "spaceId"=$1)`
    ),
    'automation_runs WHERE "spaceId"=$1',
    ...['automation_schedules', 'automation_task_triggers', 'automation_event_triggers', 'automation_versions'].map(
        table => `${table} WHERE "automationId" IN (SELECT id FROM automations WHERE "spaceId"=$1)`
    ),
    'space_folder_addresses WHERE "folderId" IN (SELECT id FROM space_folders WHERE "spaceId"=$1)',
    ...[
        'tasks',
        'task_statuses',
        'task_labels',
        'task_spaces',
        'machine_chats',
        'machine_requests',
        'machine_grants',
        'space_folders',
        'space_icons',
        'github_grants',
        'membership_spaces',
        'organization_mcp_servers',
        'automation_device_checks',
        'automations',
        'automation_spaces',
    ].map(table => `${table} WHERE "spaceId"=$1`),
    `scoped_settings WHERE "subjectId"=$1 OR (scope='space-transfer' AND value=$1)`,
    `memory_notes WHERE scope='space' AND "subjectId"=$1`,
    'spaces WHERE id=$1',
];

/**
 * Erases a Space with everything the backend keeps for it. What is on the machines (chats, folders, files) is not touched: each of them finds out that the Space is
 * gone and keeps its own as a local Space. The files of the attachments are queued in the same write; `attachmentIds` are theirs, to remove once it committed.
 */
export async function deleteSpaceRecord(
    tx: BackendTransaction,
    access: BackendAccess,
    attachmentQuota: BackendAttachmentQuota,
    backendId: string,
    actor: BackendPrincipal,
    spaceId: string,
    resourceAccess?: BackendResourceAccess
): Promise<{ attachmentIds: string[] }> {
    const space = await readSpace(tx, access, backendId, actor, spaceId);
    await assertTeamAdminPrincipal(tx, access, backendId, actor, space.teamId);
    if (await queryOne(tx, 'SELECT 1 FROM personal_spaces WHERE "spaceId"=$1', [spaceId]))
        throw new BackendError('conflict', 'The Personal Space cannot be deleted');

    const attachments = await queryAll<{ id: string }>(
        tx,
        `SELECT id FROM task_attachments WHERE "taskId" IN (${TASKS})`,
        [spaceId]
    );
    await attachmentQuota.enqueueSpaceDeletion(tx, spaceId);
    await tx.execute(
        `DELETE FROM github_authorizations WHERE ${tx.dialect === 'postgres' ? "value::jsonb->>'spaceId'" : "json_extract(value,'$.spaceId')"}=$1`,
        [spaceId]
    );
    await tx.execute('DELETE FROM idempotency_keys WHERE scope=$1', [`space:${spaceId}`]);
    await forgetInInvitations(tx, space.teamId, spaceId);
    const spaceMcpServers = await queryAll<{ id: string }>(
        tx,
        'SELECT id FROM organization_mcp_servers WHERE "spaceId"=$1',
        [spaceId]
    );
    for (const server of spaceMcpServers) {
        if (resourceAccess) {
            await resourceAccess.removeResourceEverywhere(tx, 'mcp', server.id);
        } else {
            await tx.execute(
                'DELETE FROM organization_resource_access WHERE "resourceType"=\'mcp\' AND "resourceId"=$1',
                [server.id]
            );
        }
    }
    await stopRunsOfSpace(tx, spaceId, Date.now());
    for (const rows of ROWS) await tx.execute(`DELETE FROM ${rows}`, [spaceId]);

    await recordAuditEvent(tx, actor, 'space.deleted', space.teamId, null, { spaceId, name: space.name });
    return { attachmentIds: attachments.map(({ id }) => id) };
}

/** An invitation to chosen Spaces goes on without this one: accepting it would fail on a Space that is not there. */
async function forgetInInvitations(tx: BackendTransaction, teamId: string, spaceId: string): Promise<void> {
    const invitations = await queryAll<{ id: string; spaceIds: string }>(
        tx,
        'SELECT id, "spaceIds" FROM invitations WHERE "teamId"=$1',
        [teamId]
    );
    for (const { id, spaceIds } of invitations) {
        const ids = JSON.parse(spaceIds) as string[];
        if (!ids.includes(spaceId)) continue;
        await tx.execute('UPDATE invitations SET "spaceIds"=$1 WHERE id=$2', [
            JSON.stringify(ids.filter(other => other !== spaceId)),
            id,
        ]);
    }
}
