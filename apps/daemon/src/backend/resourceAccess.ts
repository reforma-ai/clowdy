import { BACKEND_ORGANIZATION_RESOURCE_TYPES, BACKEND_RESOURCE_ACCESS_MODES } from '@clowdy/protocol';

import { queryAll, queryOne } from './database';
import { BackendError } from './errors';
import { recordAuditEvent } from './store/audit';
import { assertTeamAdminPrincipal } from './store/credentials';
import { findServiceUserKind } from './store/serviceUsers';
import { isActiveUser } from './store/users';

import type {
    BackendOrganizationResourceType,
    BackendPrincipal,
    BackendResourceAccessInput,
    BackendResourceAccessMode,
    BackendResourceAccess as BackendResourceAccessRecord,
} from '@clowdy/protocol';
import type { BackendAccess } from './access';
import type { BackendTransaction } from './database';

export interface ResourceAccessStoreContext {
    readonly access: BackendAccess;
    readonly backendId: string;
}

interface AccessRow {
    teamId: string;
    resourceType: BackendOrganizationResourceType;
    resourceId: string;
    mode: BackendResourceAccessMode;
    updatedAt: number;
}

export function isOrganizationResourceType(value: string): value is BackendOrganizationResourceType {
    return (BACKEND_ORGANIZATION_RESOURCE_TYPES as readonly string[]).includes(value);
}

export function isResourceAccessMode(value: unknown): value is BackendResourceAccessMode {
    return typeof value === 'string' && (BACKEND_RESOURCE_ACCESS_MODES as readonly string[]).includes(value);
}

function assertResourceType(resourceType: string): BackendOrganizationResourceType {
    if (!isOrganizationResourceType(resourceType)) throw new BackendError('invalid', 'Unsupported resource type');
    return resourceType;
}

function assertNonEmptyId(value: string, label: string): void {
    if (!value || value.length > 200) throw new BackendError('invalid', `${label} is not valid`);
}

async function isPersonalOrganization(tx: BackendTransaction, teamId: string): Promise<boolean> {
    return Boolean(await queryOne(tx, 'SELECT 1 FROM personal_organizations WHERE "teamId"=$1', [teamId]));
}

async function findActiveMachineOwner(tx: BackendTransaction, machineId: string): Promise<string | null> {
    const row = await queryOne<{ ownerUserId: string }>(
        tx,
        'SELECT "ownerUserId" FROM machines WHERE id=$1 AND "revokedAt" IS NULL',
        [machineId]
    );
    return row?.ownerUserId ?? null;
}

async function findMcpServerInTeam(tx: BackendTransaction, teamId: string, serverId: string): Promise<boolean> {
    return Boolean(
        await queryOne(tx, 'SELECT 1 FROM organization_mcp_servers WHERE id=$1 AND "teamId"=$2', [serverId, teamId])
    );
}

async function readSelectedUserIds(
    tx: BackendTransaction,
    teamId: string,
    resourceType: BackendOrganizationResourceType,
    resourceId: string
): Promise<string[]> {
    const rows = await queryAll<{ userId: string }>(
        tx,
        'SELECT "userId" FROM organization_resource_members WHERE "teamId"=$1 AND "resourceType"=$2 AND "resourceId"=$3 ORDER BY "userId"',
        [teamId, resourceType, resourceId]
    );
    return rows.map(row => row.userId);
}

/**
 * Generic organization-level resource access engine keyed by `(teamId, resourceType, resourceId)`.
 * Separates administrative management (org admins can view, configure, and detach) from day-to-day usage (`canUseResource`).
 */
export class BackendResourceAccess {
    constructor(private readonly store: ResourceAccessStoreContext) {}

    async getAccess(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: string,
        resourceType: string,
        resourceId: string
    ): Promise<BackendResourceAccessRecord> {
        const type = assertResourceType(resourceType);
        assertNonEmptyId(teamId, 'Organization ID');
        assertNonEmptyId(resourceId, 'Resource ID');
        if (actor.backendId !== this.store.backendId) throw new BackendError('forbidden');

        if (actor.kind === 'admin') {
            // Backend admin can inspect any organization resource access policy.
        } else if (actor.kind === 'client') {
            const isAdmin = await this.store.access.isAdmin(tx, teamId, actor.userId);
            if (!isAdmin) {
                let allowed = false;
                if (type === 'machine') {
                    const ownerUserId = await findActiveMachineOwner(tx, resourceId);
                    allowed =
                        ownerUserId === actor.userId &&
                        (await isActiveUser(tx, actor.userId)) &&
                        (await this.store.access.isMember(tx, teamId, actor.userId));
                }
                if (!allowed) throw new BackendError('forbidden');
            }
        } else {
            throw new BackendError('forbidden');
        }

        const row = await queryOne<AccessRow>(
            tx,
            'SELECT "teamId", "resourceType", "resourceId", mode, "updatedAt" FROM organization_resource_access WHERE "teamId"=$1 AND "resourceType"=$2 AND "resourceId"=$3',
            [teamId, type, resourceId]
        );
        if (!row) throw new BackendError('not_found', 'Resource access not found');
        if (type === 'machine' && !(await findActiveMachineOwner(tx, resourceId)))
            throw new BackendError('not_found', 'Machine not found');
        if (type === 'mcp' && !(await findMcpServerInTeam(tx, teamId, resourceId)))
            throw new BackendError('not_found', 'MCP server not found');

        const userIds = row.mode === 'selected' ? await readSelectedUserIds(tx, teamId, type, resourceId) : [];
        return {
            teamId: row.teamId,
            resourceType: row.resourceType,
            resourceId: row.resourceId,
            mode: row.mode,
            userIds,
            updatedAt: row.updatedAt,
        };
    }

    async setAccess(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: string,
        resourceType: string,
        resourceId: string,
        input: BackendResourceAccessInput
    ): Promise<BackendResourceAccessRecord> {
        await assertTeamAdminPrincipal(tx, this.store.access, this.store.backendId, actor, teamId);
        const type = assertResourceType(resourceType);
        assertNonEmptyId(teamId, 'Organization ID');
        assertNonEmptyId(resourceId, 'Resource ID');

        if (!input || typeof input !== 'object' || !isResourceAccessMode(input.mode))
            throw new BackendError('invalid', 'Unsupported access mode');
        if (type === 'mcp' && input.mode !== 'all' && input.mode !== 'selected')
            throw new BackendError('invalid', 'Unsupported access mode');
        if (
            input.userIds !== undefined &&
            (!Array.isArray(input.userIds) ||
                input.userIds.length > 1000 ||
                input.userIds.some(userId => typeof userId !== 'string' || !userId))
        )
            throw new BackendError('invalid', 'Selected users list is not valid');
        if (input.mode !== 'selected' && input.userIds && input.userIds.length > 0)
            throw new BackendError('invalid', 'Selected users are only allowed with selected access');

        if (!(await queryOne(tx, 'SELECT id FROM teams WHERE id=$1', [teamId])))
            throw new BackendError('not_found', 'Organization not found');
        if (await isPersonalOrganization(tx, teamId))
            throw new BackendError('invalid', 'Personal organizations cannot share resources');

        const existing = await queryOne<AccessRow>(
            tx,
            'SELECT "teamId", "resourceType", "resourceId", mode, "updatedAt" FROM organization_resource_access WHERE "teamId"=$1 AND "resourceType"=$2 AND "resourceId"=$3',
            [teamId, type, resourceId]
        );

        if (type === 'machine') {
            const ownerUserId = await findActiveMachineOwner(tx, resourceId);
            if (!ownerUserId) throw new BackendError('not_found', 'Machine not found');
            if (!existing) {
                if (!(await isActiveUser(tx, ownerUserId))) throw new BackendError('not_found', 'Machine not found');
                if (actor.kind === 'client' && ownerUserId !== actor.userId)
                    throw new BackendError('not_found', 'Machine not found');
            }
        } else if (type === 'mcp') {
            if (!(await findMcpServerInTeam(tx, teamId, resourceId)))
                throw new BackendError('not_found', 'MCP server not found');
        }

        const uniqueUserIds = input.mode === 'selected' ? [...new Set(input.userIds ?? [])].sort() : [];
        for (const userId of uniqueUserIds) {
            if (!(await this.store.access.isMember(tx, teamId, userId)))
                throw new BackendError('invalid', 'Every selected user must be an active organization member');
            if (type === 'mcp' && (await findServiceUserKind(tx, userId)))
                throw new BackendError('invalid', 'Service accounts cannot be selected for MCP servers');
        }

        const previousUserIds =
            existing && existing.mode === 'selected' ? await readSelectedUserIds(tx, teamId, type, resourceId) : [];

        const updatedAt = Date.now();
        await tx.execute(
            `INSERT INTO organization_resource_access ("teamId", "resourceType", "resourceId", mode, "updatedAt")
             VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT("teamId","resourceType","resourceId")
             DO UPDATE SET mode=excluded.mode, "updatedAt"=excluded."updatedAt"`,
            [teamId, type, resourceId, input.mode, updatedAt]
        );
        await tx.execute(
            'DELETE FROM organization_resource_members WHERE "teamId"=$1 AND "resourceType"=$2 AND "resourceId"=$3',
            [teamId, type, resourceId]
        );
        for (const userId of uniqueUserIds) {
            await tx.execute(
                'INSERT INTO organization_resource_members ("teamId", "resourceType", "resourceId", "userId") VALUES ($1,$2,$3,$4)',
                [teamId, type, resourceId, userId]
            );
        }

        await this.bumpResourceEpoch(tx, teamId, type, resourceId);
        await recordAuditEvent(tx, actor, 'resource_access.set', teamId, null, {
            resourceType: type,
            resourceId,
            mode: input.mode,
            ...(input.mode === 'selected' && { userIds: uniqueUserIds }),
            ...(existing && { previous: { mode: existing.mode, userIds: previousUserIds } }),
        });

        return {
            teamId,
            resourceType: type,
            resourceId,
            mode: input.mode,
            userIds: uniqueUserIds,
            updatedAt,
        };
    }

    async removeAccess(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: string,
        resourceType: string,
        resourceId: string
    ): Promise<void> {
        const type = assertResourceType(resourceType);
        assertNonEmptyId(teamId, 'Organization ID');
        assertNonEmptyId(resourceId, 'Resource ID');
        if (actor.backendId !== this.store.backendId) throw new BackendError('forbidden');

        if (actor.kind === 'admin') {
            // Backend admin can detach any organization resource.
        } else if (actor.kind === 'client') {
            const isAdmin = await this.store.access.isAdmin(tx, teamId, actor.userId);
            if (!isAdmin) {
                let isMachineOwner = false;
                if (type === 'machine') {
                    const ownerUserId = await findActiveMachineOwner(tx, resourceId);
                    isMachineOwner = ownerUserId === actor.userId && (await isActiveUser(tx, actor.userId));
                }
                if (!isMachineOwner) throw new BackendError('forbidden');
            }
        } else {
            throw new BackendError('forbidden');
        }

        if (type === 'mcp') {
            if (!(await findMcpServerInTeam(tx, teamId, resourceId)))
                throw new BackendError('not_found', 'MCP server not found');
            throw new BackendError('invalid', 'Delete the MCP server instead');
        }

        const existing = await queryOne<AccessRow>(
            tx,
            'SELECT "teamId", "resourceType", "resourceId", mode, "updatedAt" FROM organization_resource_access WHERE "teamId"=$1 AND "resourceType"=$2 AND "resourceId"=$3',
            [teamId, type, resourceId]
        );
        if (!existing) throw new BackendError('not_found', 'Resource access not found');

        const previousUserIds =
            existing.mode === 'selected' ? await readSelectedUserIds(tx, teamId, type, resourceId) : [];

        await tx.execute(
            'DELETE FROM organization_resource_access WHERE "teamId"=$1 AND "resourceType"=$2 AND "resourceId"=$3',
            [teamId, type, resourceId]
        );
        await this.bumpResourceEpoch(tx, teamId, type, resourceId);
        await recordAuditEvent(tx, actor, 'resource_access.removed', teamId, null, {
            resourceType: type,
            resourceId,
            previous: { mode: existing.mode, userIds: previousUserIds },
        });
    }

    async canUseResource(
        tx: BackendTransaction,
        teamId: string,
        resourceType: BackendOrganizationResourceType,
        resourceId: string,
        userId: string,
        ownerUserId?: string
    ): Promise<boolean> {
        if (!isOrganizationResourceType(resourceType)) return false;
        const row = await queryOne<{ mode: BackendResourceAccessMode }>(
            tx,
            'SELECT mode FROM organization_resource_access WHERE "teamId"=$1 AND "resourceType"=$2 AND "resourceId"=$3',
            [teamId, resourceType, resourceId]
        );
        if (!row) return false;

        const membership = await this.store.access.membership(tx, teamId, userId);
        if (!membership) return false;

        let resolvedOwnerUserId: string | null = ownerUserId ?? null;
        if (ownerUserId === undefined && resourceType === 'machine') {
            resolvedOwnerUserId = await findActiveMachineOwner(tx, resourceId);
            if (!resolvedOwnerUserId) return false;
        }
        if (resourceType === 'mcp' && !(await findMcpServerInTeam(tx, teamId, resourceId))) return false;
        if (resolvedOwnerUserId !== null && !(await isActiveUser(tx, resolvedOwnerUserId))) return false;

        const isOwner = resolvedOwnerUserId !== null && userId === resolvedOwnerUserId;
        const serviceKind = await findServiceUserKind(tx, userId);
        if (resourceType === 'mcp' && serviceKind !== null) return false;
        switch (row.mode) {
            case 'automations':
                if (resourceType === 'mcp') return false;
                return isOwner || serviceKind === 'automations';
            case 'all':
                return true;
            case 'members':
                if (resourceType === 'mcp') return false;
                return isOwner || serviceKind === null;
            case 'selected':
                if (isOwner) return true;
                return Boolean(
                    await queryOne(
                        tx,
                        'SELECT 1 FROM organization_resource_members WHERE "teamId"=$1 AND "resourceType"=$2 AND "resourceId"=$3 AND "userId"=$4',
                        [teamId, resourceType, resourceId, userId]
                    )
                );
        }
    }

    async listSharesForResource(
        tx: BackendTransaction,
        resourceType: BackendOrganizationResourceType,
        resourceId: string
    ): Promise<BackendResourceAccessRecord[]> {
        const type = assertResourceType(resourceType);
        const rows = await queryAll<AccessRow>(
            tx,
            'SELECT "teamId", "resourceType", "resourceId", mode, "updatedAt" FROM organization_resource_access WHERE "resourceType"=$1 AND "resourceId"=$2 ORDER BY "teamId"',
            [type, resourceId]
        );
        if (!rows.length) return [];
        const members = await queryAll<{ teamId: string; userId: string }>(
            tx,
            'SELECT "teamId", "userId" FROM organization_resource_members WHERE "resourceType"=$1 AND "resourceId"=$2 ORDER BY "teamId", "userId"',
            [type, resourceId]
        );
        const membersByTeam = new Map<string, string[]>();
        for (const member of members) {
            const list = membersByTeam.get(member.teamId);
            if (list) list.push(member.userId);
            else membersByTeam.set(member.teamId, [member.userId]);
        }
        return rows.map(row => ({
            teamId: row.teamId,
            resourceType: row.resourceType,
            resourceId: row.resourceId,
            mode: row.mode,
            userIds: row.mode === 'selected' ? (membersByTeam.get(row.teamId) ?? []) : [],
            updatedAt: row.updatedAt,
        }));
    }

    async listResourcesForTeam(
        tx: BackendTransaction,
        teamId: string,
        resourceType: BackendOrganizationResourceType
    ): Promise<BackendResourceAccessRecord[]> {
        const type = assertResourceType(resourceType);
        const rows = await queryAll<AccessRow>(
            tx,
            'SELECT "teamId", "resourceType", "resourceId", mode, "updatedAt" FROM organization_resource_access WHERE "teamId"=$1 AND "resourceType"=$2 ORDER BY "resourceId"',
            [teamId, type]
        );
        if (!rows.length) return [];
        const members = await queryAll<{ resourceId: string; userId: string }>(
            tx,
            'SELECT "resourceId", "userId" FROM organization_resource_members WHERE "teamId"=$1 AND "resourceType"=$2 ORDER BY "resourceId", "userId"',
            [teamId, type]
        );
        const membersByResource = new Map<string, string[]>();
        for (const member of members) {
            const list = membersByResource.get(member.resourceId);
            if (list) list.push(member.userId);
            else membersByResource.set(member.resourceId, [member.userId]);
        }
        return rows.map(row => ({
            teamId: row.teamId,
            resourceType: row.resourceType,
            resourceId: row.resourceId,
            mode: row.mode,
            userIds: row.mode === 'selected' ? (membersByResource.get(row.resourceId) ?? []) : [],
            updatedAt: row.updatedAt,
        }));
    }

    async resourceEpochsFor(
        tx: BackendTransaction,
        resourceType: BackendOrganizationResourceType,
        resourceId: string
    ): Promise<Array<{ teamId: string; epoch: number }>> {
        const type = assertResourceType(resourceType);
        return await queryAll<{ teamId: string; epoch: number }>(
            tx,
            'SELECT "teamId", epoch FROM organization_resource_epochs WHERE "resourceType"=$1 AND "resourceId"=$2 ORDER BY "teamId"',
            [type, resourceId]
        );
    }

    async bumpResourceEpoch(
        tx: BackendTransaction,
        teamId: string,
        resourceType: BackendOrganizationResourceType,
        resourceId: string
    ): Promise<void> {
        const type = assertResourceType(resourceType);
        await tx.execute(
            `INSERT INTO organization_resource_epochs ("teamId", "resourceType", "resourceId", epoch)
             VALUES ($1,$2,$3,1)
             ON CONFLICT("teamId","resourceType","resourceId")
             DO UPDATE SET epoch=organization_resource_epochs.epoch+1`,
            [teamId, type, resourceId]
        );
    }

    async removeResourceEverywhere(
        tx: BackendTransaction,
        resourceType: BackendOrganizationResourceType,
        resourceId: string
    ): Promise<void> {
        const type = assertResourceType(resourceType);
        const rows = await queryAll<{ teamId: string }>(
            tx,
            'SELECT "teamId" FROM organization_resource_access WHERE "resourceType"=$1 AND "resourceId"=$2 ORDER BY "teamId"',
            [type, resourceId]
        );
        if (!rows.length) return;
        await tx.execute('DELETE FROM organization_resource_access WHERE "resourceType"=$1 AND "resourceId"=$2', [
            type,
            resourceId,
        ]);
        for (const row of rows) await this.bumpResourceEpoch(tx, row.teamId, type, resourceId);
    }

    async removeMemberFromTeamResources(tx: BackendTransaction, teamId: string, userId: string): Promise<void> {
        const affected = await queryAll<{ resourceType: BackendOrganizationResourceType; resourceId: string }>(
            tx,
            `SELECT "resourceType", "resourceId" FROM organization_resource_access
             WHERE "teamId"=$1 AND (
                 mode IN ('all','members')
                 OR EXISTS (
                     SELECT 1 FROM organization_resource_members m
                     WHERE m."teamId"=organization_resource_access."teamId"
                       AND m."resourceType"=organization_resource_access."resourceType"
                       AND m."resourceId"=organization_resource_access."resourceId"
                       AND m."userId"=$2
                 )
             )
             ORDER BY "resourceType", "resourceId"`,
            [teamId, userId]
        );
        await tx.execute('DELETE FROM organization_resource_members WHERE "teamId"=$1 AND "userId"=$2', [
            teamId,
            userId,
        ]);
        for (const row of affected) await this.bumpResourceEpoch(tx, teamId, row.resourceType, row.resourceId);
    }

    async detachOwnerMachinesFromTeam(tx: BackendTransaction, teamId: string, ownerUserId: string): Promise<string[]> {
        const rows = await queryAll<{ resourceId: string }>(
            tx,
            `SELECT a."resourceId"
             FROM organization_resource_access a
             JOIN machines m ON m.id=a."resourceId"
             WHERE a."teamId"=$1 AND a."resourceType"='machine' AND m."ownerUserId"=$2
             ORDER BY a."resourceId"`,
            [teamId, ownerUserId]
        );
        if (!rows.length) return [];
        for (const row of rows) {
            await tx.execute(
                `DELETE FROM organization_resource_access WHERE "teamId"=$1 AND "resourceType"='machine' AND "resourceId"=$2`,
                [teamId, row.resourceId]
            );
            await this.bumpResourceEpoch(tx, teamId, 'machine', row.resourceId);
        }
        return rows.map(row => row.resourceId);
    }
}
