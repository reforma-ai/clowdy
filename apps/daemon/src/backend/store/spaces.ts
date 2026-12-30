import { databaseNumber, queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { nameOf } from '../names';
import { initializeTaskRetention } from '../taskRetention';
import { recordAuditEvent } from './audit';
import { assertTeamAdminPrincipal } from './credentials';
import { orderedSpacesOf, placeNewSpace } from './spaceOrder';
import { isActiveUser } from './users';

import type { BackendPrincipal, BackendScope, BackendSpace } from '@clowdy/protocol';
import type { BackendAccess } from '../access';
import type { BackendAttachmentQuota } from '../attachmentQuota';
import type { BackendTransaction } from '../database';
import type { BackendResourceAccess } from '../resourceAccess';

function formatSpaceRow(
    row: BackendSpace & { personal?: boolean | number; iconUpdatedAt?: number | bigint | null }
): BackendSpace {
    return {
        id: row.id,
        teamId: row.teamId,
        name: row.name,
        ...(Boolean(row.personal) && { personal: true }),
        ...(row.iconUpdatedAt != null && { iconUpdatedAt: databaseNumber(row.iconUpdatedAt) }),
    };
}

/**
 * The Space a client may use or a granted worker may act in. Shared machines may serve their attached organization's
 * Spaces even when the machine owner only reaches selected Spaces. Execution still checks the acting user's access.
 */
export async function resolveSpaceFor(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    spaceId: string
): Promise<{
    space: BackendSpace;
    machine?: { id: string; ownerUserId: string };
}> {
    if (actor.backendId !== backendId) throw new BackendError('forbidden');
    if (actor.kind === 'client') {
        const space = await queryOne<
            BackendSpace & { personal?: boolean | number; iconUpdatedAt?: number | bigint | null }
        >(
            tx,
            `SELECT spaces.id, spaces."teamId", spaces.name,
                (ps."spaceId" IS NOT NULL) AS personal,
                si."updatedAt" AS "iconUpdatedAt"
             FROM spaces
             LEFT JOIN personal_spaces ps ON ps."spaceId"=spaces.id AND ps."userId"=$2
             LEFT JOIN space_icons si ON si."spaceId"=spaces.id
             WHERE spaces.id=$1`,
            [spaceId, actor.userId]
        );
        if (!space) throw new BackendError('not_found');
        if (!(await access.canUseSpace(tx, spaceId, actor.userId))) throw new BackendError('forbidden');
        return { space: formatSpaceRow(space) };
    }
    const space = await queryOne<BackendSpace & { iconUpdatedAt?: number | bigint | null }>(
        tx,
        `SELECT spaces.id, spaces."teamId", spaces.name,
            si."updatedAt" AS "iconUpdatedAt"
         FROM spaces
         LEFT JOIN space_icons si ON si."spaceId"=spaces.id
         WHERE spaces.id=$1`,
        [spaceId]
    );
    if (!space) throw new BackendError('not_found');
    if (actor.kind !== 'worker') throw new BackendError('forbidden');
    const machine = await queryOne<{ id: string; ownerUserId: string }>(
        tx,
        'SELECT id, "ownerUserId" FROM machines WHERE id=$1 AND "revokedAt" IS NULL',
        [actor.machineId]
    );
    if (!machine || !(await isActiveUser(tx, machine.ownerUserId))) throw new BackendError('forbidden');
    if (
        !(await access.canUseSpace(tx, spaceId, machine.ownerUserId)) &&
        !(await queryOne(
            tx,
            `SELECT 1 FROM organization_resource_access WHERE "teamId"=$1 AND "resourceType"='machine' AND "resourceId"=$2`,
            [space.teamId, machine.id]
        ))
    )
        throw new BackendError('forbidden');
    return { space: formatSpaceRow(space), machine };
}

export async function readSpace(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    spaceId: string
): Promise<BackendSpace> {
    if (actor.kind !== 'client') throw new BackendError('forbidden');
    return (await resolveSpaceFor(tx, access, backendId, actor, spaceId)).space;
}

/** The Spaces the client reaches, in every Organization, in the person's own order. */
export async function listAccessibleSpaces(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal
): Promise<BackendSpace[]> {
    if (actor.backendId !== backendId || actor.kind !== 'client') throw new BackendError('forbidden');
    return orderedSpacesOf(tx, access, actor.userId);
}

/** Organization administrators make shared Spaces; members with All Spaces reach them at once. */
export async function createSpaceRecord(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    teamId: string,
    name: string,
    options?: { personal?: boolean; transferSource?: BackendScope }
): Promise<BackendSpace> {
    if (actor.backendId !== backendId || actor.kind !== 'client') throw new BackendError('forbidden');
    await assertTeamAdminPrincipal(tx, access, backendId, actor, teamId);
    const source = options?.transferSource;
    const transfer = source && JSON.stringify([teamId, source.backendId, source.spaceId]);
    if (transfer) {
        const saved = await tx.one<{ value: string }>(
            'SELECT value FROM scoped_settings WHERE scope=$1 AND "subjectId"=$2',
            ['space-transfer', transfer]
        );
        if (saved) {
            const existing = await queryOne<Pick<BackendSpace, 'id' | 'teamId'>>(
                tx,
                'SELECT id,"teamId" FROM spaces WHERE id=$1',
                [saved.value]
            );
            if (!existing || existing.teamId !== teamId)
                throw new BackendError('conflict', 'The destination for this Space transfer is no longer active');
            return readSpace(tx, access, backendId, actor, existing.id);
        }
    }
    if (options?.personal) {
        const existingPersonal = await resolveOrAdoptPersonalSpace(tx, access, backendId, actor, teamId);
        if (existingPersonal) return existingPersonal;
    }
    const space: BackendSpace = {
        id: crypto.randomUUID(),
        teamId,
        name: nameOf(name),
        ...(options?.personal && { personal: true }),
    };
    await tx.execute('INSERT INTO spaces (id,"teamId",name) VALUES ($1,$2,$3)', [space.id, teamId, space.name]);
    await initializeTaskRetention(tx, space.id);
    if (transfer)
        await tx.execute('INSERT INTO scoped_settings (scope,"subjectId",value,revision) VALUES ($1,$2,$3,1)', [
            'space-transfer',
            transfer,
            space.id,
        ]);
    if (options?.personal) {
        await tx.execute('INSERT INTO personal_spaces ("userId","spaceId") VALUES ($1,$2)', [actor.userId, space.id]);
    }
    await recordAuditEvent(tx, actor, 'space.created', teamId, null, {
        spaceId: space.id,
        ...(options?.personal && { personal: true }),
    });
    if (!options?.personal) await placeNewSpace(tx, access, actor.userId, space.id);
    return space;
}

async function resolveOrAdoptPersonalSpace(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal & { kind: 'client' },
    teamId: string
): Promise<BackendSpace | undefined> {
    const personalOrg = await queryOne<{ teamId: string }>(
        tx,
        'SELECT "teamId" FROM personal_organizations WHERE "userId"=$1',
        [actor.userId]
    );
    if (personalOrg) {
        if (personalOrg.teamId !== teamId)
            throw new BackendError('invalid', 'Personal Space must belong to your Personal organization');
    } else {
        const team = await queryOne<{ id: string; name: string }>(tx, 'SELECT id, name FROM teams WHERE id=$1', [
            teamId,
        ]);
        const userCreated = Boolean(
            await queryOne(tx, 'SELECT 1 FROM organization_creators WHERE "teamId"=$1', [teamId])
        );
        const ownedByOther = Boolean(
            await queryOne(tx, 'SELECT 1 FROM personal_organizations WHERE "teamId"=$1', [teamId])
        );
        if (!team || team.name !== 'Personal' || userCreated || ownedByOther)
            throw new BackendError('invalid', 'Personal Space must belong to your Personal organization');
        await tx.execute('INSERT INTO personal_organizations VALUES ($1,$2)', [actor.userId, teamId]);
    }
    const existingCanonical = await queryOne<{ spaceId: string }>(
        tx,
        'SELECT "spaceId" FROM personal_spaces WHERE "userId"=$1',
        [actor.userId]
    );
    if (existingCanonical) {
        const existingSpace = await queryOne<{ id: string }>(tx, 'SELECT id FROM spaces WHERE id=$1', [
            existingCanonical.spaceId,
        ]);
        if (existingSpace) {
            return await readSpace(tx, access, backendId, actor, existingSpace.id);
        }
    }
    const legacyPersonal = await queryOne<{ id: string }>(
        tx,
        'SELECT id FROM spaces WHERE "teamId"=$1 AND name=\'Personal\' ORDER BY id LIMIT 1',
        [teamId]
    );
    if (legacyPersonal) {
        const claimed = await queryOne<{ userId: string }>(
            tx,
            'SELECT "userId" FROM personal_spaces WHERE "spaceId"=$1',
            [legacyPersonal.id]
        );
        if (!claimed) {
            await tx.execute('INSERT INTO personal_spaces ("userId", "spaceId") VALUES ($1,$2)', [
                actor.userId,
                legacyPersonal.id,
            ]);
            return await readSpace(tx, access, backendId, actor, legacyPersonal.id);
        }
        if (claimed.userId === actor.userId) {
            return await readSpace(tx, access, backendId, actor, legacyPersonal.id);
        }
    }
    return undefined;
}

/** A write that names the Space only by its ID checks this first, before it adds rows of its own. */
export async function assertSpaceExists(tx: BackendTransaction, spaceId: string): Promise<void> {
    if (!(await queryOne(tx, 'SELECT 1 FROM spaces WHERE id=$1', [spaceId]))) throw new BackendError('not_found');
}

export async function updateSpaceRecord(
    tx: BackendTransaction,
    access: BackendAccess,
    attachmentQuota: BackendAttachmentQuota,
    backendId: string,
    actor: BackendPrincipal,
    teamId: string,
    spaceId: string,
    changes: Record<string, unknown>,
    resourceAccess?: BackendResourceAccess
): Promise<BackendSpace> {
    await assertTeamAdminPrincipal(tx, access, backendId, actor, teamId);
    const space = await readSpace(tx, access, backendId, actor, spaceId);
    if (space.teamId !== teamId) throw new BackendError('forbidden');
    if (Object.keys(changes).some(key => !['name', 'targetTeamId'].includes(key)) || !Object.keys(changes).length)
        throw new BackendError('invalid');
    if (changes.targetTeamId !== undefined && (typeof changes.targetTeamId !== 'string' || !changes.targetTeamId))
        throw new BackendError('invalid');

    let nextTeamId = space.teamId;
    if (typeof changes.targetTeamId === 'string' && changes.targetTeamId !== space.teamId) {
        const isPersonal = Boolean(await queryOne(tx, 'SELECT 1 FROM personal_spaces WHERE "spaceId"=$1', [spaceId]));
        if (isPersonal) throw new BackendError('conflict', 'Your Personal Space stays in your Personal organization');
        await assertTeamAdminPrincipal(tx, access, backendId, actor, changes.targetTeamId);
        await attachmentQuota.checkSpaceMove(tx, spaceId, changes.targetTeamId);
        nextTeamId = changes.targetTeamId;
    }

    const name = changes.name === undefined ? space.name : nameOf(changes.name as string);
    await tx.execute('UPDATE spaces SET "teamId"=$1, name=$2 WHERE id=$3', [nextTeamId, name, spaceId]);
    if (nextTeamId !== space.teamId) {
        await moveSpaceReferences(tx, access, actor, spaceId, space.teamId, nextTeamId, resourceAccess);
    }
    if (changes.name !== undefined) {
        await recordAuditEvent(tx, actor, 'space.updated', nextTeamId, null, { spaceId, name });
    }
    return await readSpace(tx, access, backendId, actor, spaceId);
}

async function moveSpaceReferences(
    tx: BackendTransaction,
    access: BackendAccess,
    actor: BackendPrincipal,
    spaceId: string,
    fromTeamId: string,
    toTeamId: string,
    resourceAccess?: BackendResourceAccess
): Promise<void> {
    await tx.execute('DELETE FROM membership_spaces WHERE "spaceId"=$1', [spaceId]);
    await tx.execute(
        `DELETE FROM github_authorizations WHERE ${tx.dialect === 'postgres' ? "value::jsonb->>'spaceId'" : "json_extract(value,'$.spaceId')"}=$1`,
        [spaceId]
    );
    await tx.execute('DELETE FROM github_grants WHERE "spaceId"=$1', [spaceId]);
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
    await tx.execute('DELETE FROM organization_mcp_servers WHERE "spaceId"=$1', [spaceId]);
    const pendingInvites = await queryAll<{ id: string; spaceIds: string }>(
        tx,
        'SELECT id, "spaceIds" FROM invitations WHERE "teamId"=$1 AND state=\'pending\' AND "spaceAccess"=\'selected\'',
        [fromTeamId]
    );
    for (const invite of pendingInvites) {
        const currentIds = JSON.parse(invite.spaceIds) as string[];
        if (!currentIds.includes(spaceId)) continue;
        const filtered = currentIds.filter(candidate => candidate !== spaceId);
        await tx.execute('UPDATE invitations SET "spaceIds"=$1 WHERE id=$2', [JSON.stringify(filtered), invite.id]);
    }
    const claims = await queryAll<{ machineId: string; ownerUserId: string }>(
        tx,
        `SELECT DISTINCT tc."machineId", m."ownerUserId" FROM task_claims tc
            JOIN machines m ON m.id=tc."machineId"
            JOIN tasks t ON t.id=tc."taskId"
            WHERE t."spaceId"=$1 AND tc.state IN ('pending','accepted') AND m."revokedAt" IS NULL`,
        [spaceId]
    );
    const now = Date.now();
    for (const claim of claims) {
        if (await access.canUseSpace(tx, spaceId, claim.ownerUserId)) continue;
        await tx.execute(
            'UPDATE task_claims SET state=\'released\', reason=\'Space moved to another Organization\', "updatedAt"=$1 WHERE "machineId"=$2 AND state IN (\'pending\',\'accepted\') AND "taskId" IN (SELECT id FROM tasks WHERE "spaceId"=$3)',
            [now, claim.machineId, spaceId]
        );
    }
    await tx.execute('UPDATE task_spaces SET revision=revision+1 WHERE "spaceId"=$1', [spaceId]);
    await recordAuditEvent(tx, actor, 'space.moved', toTeamId, null, {
        spaceId,
        fromTeamId,
        toTeamId,
    });
}
