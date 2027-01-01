import { randomBytes } from 'node:crypto';

import { databaseNumber, queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { nameOf } from '../names';
import { BackendResourceAccess } from '../resourceAccess';
import { recordAuditEvent } from './audit';
import { assertTeamAdminPrincipal } from './credentials';
import { revokeSpaceAccess } from './revocation';
import { ensureOrganizationAutomationsUser, findServiceUserKind } from './serviceUsers';
import { isActiveUser, requireUserRow } from './users';

import type {
    BackendBrowserOrganization,
    BackendMembership,
    BackendPrincipal,
    BackendRole,
    BackendSpaceAccess,
    BackendTeam,
} from '@clowdy/protocol';
import type { BackendAccess } from '../access';
import type { BackendTransaction } from '../database';

export type MembershipChange = {
    role: BackendRole;
    spaceAccess?: BackendSpaceAccess;
    spaceIds?: string[];
} | null;

export async function allocateOrganizationRoute(tx: BackendTransaction, teamId: string): Promise<void> {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
    for (let attempt = 0; attempt < 100; attempt++) {
        let shortId = '';
        while (shortId.length < 6) {
            for (const byte of randomBytes(12)) {
                if (byte < 252) shortId += alphabet[byte % 36];
                if (shortId.length === 6) break;
            }
        }
        if (
            (await tx.execute(
                'INSERT INTO organization_routes ("teamId","shortId") VALUES ($1,$2) ON CONFLICT("shortId") DO NOTHING',
                [teamId, shortId]
            )) === 1
        )
            return;
    }
    throw new Error('Could not allocate a unique organization route');
}

/** Does not repair membership: a revoked membership must stay revoked. Safe inside signup transactions. */
export async function ensurePersonalOrganization(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    userId: string
): Promise<string> {
    const existing = await queryOne<{ teamId: string }>(
        tx,
        'SELECT "teamId" FROM personal_organizations WHERE "userId"=$1',
        [userId]
    );
    if (existing) return existing.teamId;
    const teamId = crypto.randomUUID();
    await tx.execute('INSERT INTO teams VALUES ($1,$2)', [teamId, 'Personal']);
    await allocateOrganizationRoute(tx, teamId);
    await tx.execute('INSERT INTO personal_organizations VALUES ($1,$2)', [userId, teamId]);
    const actor = { kind: 'client' as const, backendId, userId };
    await recordAuditEvent(tx, actor, 'organization.created', teamId, null, { name: 'Personal' });
    await setTeamMembership(tx, access, backendId, { kind: 'admin', backendId }, teamId, userId, { role: 'admin' });
    return teamId;
}

/** Provisions an Organization; with `adminUserId` its first administrator is added in the same write. */
export async function createTeamOrganization(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    name: string,
    adminUserId?: unknown
): Promise<BackendTeam> {
    if (actor.backendId !== backendId || actor.kind !== 'admin') throw new BackendError('forbidden');
    if (adminUserId !== undefined && typeof adminUserId !== 'string') throw new BackendError('invalid');
    const team = { id: crypto.randomUUID(), name: nameOf(name) };
    await tx.execute('INSERT INTO teams VALUES ($1,$2)', [team.id, team.name]);
    await allocateOrganizationRoute(tx, team.id);
    await ensureOrganizationAutomationsUser(tx, team.id);
    await recordAuditEvent(tx, actor, 'organization.created', team.id, null, { name: team.name });
    if (adminUserId !== undefined)
        await setTeamMembership(tx, access, backendId, actor, team.id, adminUserId, { role: 'admin' });
    return team;
}

/** Provisions an Organization created directly by an active client account, assigning it as the first admin. */
export async function createClientOrganization(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    userId: string,
    name: unknown,
    options: { requireVerifiedEmail?: boolean; maxOwned?: number } = {}
): Promise<BackendBrowserOrganization> {
    const display = nameOf(name as string);
    if (!(await isActiveUser(tx, userId))) throw new BackendError('unauthorized');
    if (
        options.requireVerifiedEmail &&
        !(await queryOne(tx, 'SELECT 1 FROM account_emails WHERE "userId"=$1', [userId]))
    ) {
        throw new BackendError('forbidden', 'Verify your email to create an organization', {
            key: 'daemon_d4eea2f86f57',
        });
    }
    if (options.maxOwned !== undefined) {
        const created = (await queryOne<{ n: number }>(
            tx,
            'SELECT count(*) AS n FROM organization_creators WHERE "userId"=$1',
            [userId]
        ))!;
        if (created.n >= options.maxOwned) {
            throw new BackendError('conflict', "You've reached the limit of organizations you can create", {
                key: 'daemon_0a1dcc128ffb',
            });
        }
    }
    const team = { id: crypto.randomUUID(), name: display };
    await tx.execute('INSERT INTO teams VALUES ($1,$2)', [team.id, team.name]);
    await allocateOrganizationRoute(tx, team.id);
    await ensureOrganizationAutomationsUser(tx, team.id);
    await tx.execute('INSERT INTO organization_creators VALUES ($1,$2,$3)', [team.id, userId, Date.now()]);
    await recordAuditEvent(tx, { kind: 'client', backendId, userId }, 'organization.created', team.id, null, {
        name: team.name,
    });
    await setTeamMembership(tx, access, backendId, { kind: 'admin', backendId }, team.id, userId, { role: 'admin' });
    return await enrichBrowserOrganization(tx, team);
}

/** Enriches an already authorized team for browser routing; never resolves authorization IDs. */
export async function enrichBrowserOrganization(
    tx: BackendTransaction,
    team: BackendTeam
): Promise<BackendBrowserOrganization> {
    const route = await queryOne<{ shortId: string; iconUpdatedAt: number | bigint | null }>(
        tx,
        'SELECT r."shortId", i."updatedAt" AS "iconUpdatedAt" FROM organization_routes r LEFT JOIN organization_icons i ON i."teamId"=r."teamId" WHERE r."teamId"=$1',
        [team.id]
    );
    if (!route) throw new Error('Organization route is missing');
    const personal = Boolean(await queryOne(tx, 'SELECT 1 FROM personal_organizations WHERE "teamId"=$1', [team.id]));
    return {
        ...team,
        shortId: route.shortId,
        ...(route.iconUpdatedAt != null && { iconUpdatedAt: databaseNumber(route.iconUpdatedAt) }),
        ...(personal && { personal: true }),
    };
}

/**
 * Adds, changes or removes (`null`) a membership. The server administrator does all three; an Organization administrator
 * changes or removes existing memberships of that Organization only. Space access the change takes away is revoked in the same
 * write: live claims of the user's machines in those Spaces are released. Every Organization keeps an active administrator;
 * the check runs inside the write lock, so concurrent changes cannot both pass it.
 */
export async function setTeamMembership(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    teamId: string,
    userId: string,
    input: MembershipChange | BackendRole,
    resourceAccess = new BackendResourceAccess({ access, backendId })
): Promise<void> {
    await assertTeamAdminPrincipal(tx, access, backendId, actor, teamId);
    const change = typeof input === 'string' ? { role: input } : input;
    if (change !== null) {
        if (!change || typeof change !== 'object') throw new BackendError('invalid');
        if (change.role !== 'admin' && change.role !== 'member') throw new BackendError('invalid');
        if (change.spaceAccess !== undefined && change.spaceAccess !== 'all' && change.spaceAccess !== 'selected')
            throw new BackendError('invalid');
        if (
            change.spaceIds !== undefined &&
            (!Array.isArray(change.spaceIds) ||
                change.spaceIds.length > 1000 ||
                change.spaceIds.some(spaceId => typeof spaceId !== 'string'))
        )
            throw new BackendError('invalid');
        if (change.spaceIds !== undefined && change.spaceAccess !== 'selected')
            throw new BackendError('invalid', 'spaceIds go with selected Space access', {
                key: 'daemon_11d3a0f80250',
            });
    }
    if (!(await queryOne(tx, 'SELECT id FROM teams WHERE id=$1', [teamId]))) throw new BackendError('not_found');
    const personalOwner = await queryOne<{ userId: string }>(
        tx,
        'SELECT "userId" FROM personal_organizations WHERE "teamId"=$1',
        [teamId]
    );
    if (personalOwner && (personalOwner.userId !== userId || change === null))
        throw new BackendError('invalid', 'Personal organizations cannot have other members');
    const current = await queryOne<{ role: BackendRole; spaceAccess: BackendSpaceAccess }>(
        tx,
        'SELECT role, "spaceAccess" FROM memberships WHERE "teamId"=$1 AND "userId"=$2',
        [teamId, userId]
    );
    if (!current && actor.kind !== 'admin')
        throw new BackendError('forbidden', 'Only the server administrator adds people for now', {
            key: 'daemon_dcc89f5c24e1',
        });
    // Check the scoped target first: Organization administrators cannot probe unrelated account IDs.
    await requireUserRow(tx, userId);
    if (await findServiceUserKind(tx, userId))
        throw new BackendError('invalid', 'Service accounts cannot be changed or removed');
    if (!current && change === null) return;
    const before = await access.spaceIdsIn(tx, teamId, userId);
    const losesAdmin = current?.role === 'admin' && change?.role !== 'admin';
    if (losesAdmin && (await access.isAdmin(tx, teamId, userId)) && (await access.activeAdmins(tx, teamId)) <= 1)
        throw new BackendError('conflict', 'An Organization keeps at least one administrator', {
            key: 'daemon_4015ed59f45b',
        });
    if (change === null) {
        await resourceAccess.removeMemberFromTeamResources(tx, teamId, userId);
        const detachedMachineIds = await resourceAccess.detachOwnerMachinesFromTeam(tx, teamId, userId);
        for (const machineId of detachedMachineIds)
            await tx.execute(
                `UPDATE task_claims SET state='released', reason='Machine access revoked', "updatedAt"=$1
                 WHERE state IN ('pending','accepted') AND "machineId"=$2
                 AND "taskId" IN (SELECT tasks.id FROM tasks JOIN spaces ON spaces.id=tasks."spaceId" WHERE spaces."teamId"=$3)`,
                [Date.now(), machineId, teamId]
            );
        await tx.execute('DELETE FROM memberships WHERE "teamId"=$1 AND "userId"=$2', [teamId, userId]);
        await recordAuditEvent(tx, actor, 'membership.removed', teamId, userId, { role: current!.role });
    } else {
        const spaceAccess = change.role === 'admin' ? 'all' : (change.spaceAccess ?? current?.spaceAccess ?? 'all');
        await tx.execute(
            'INSERT INTO memberships ("teamId", "userId", role, "spaceAccess") VALUES ($1,$2,$3,$4) ON CONFLICT("teamId","userId") DO UPDATE SET role=excluded.role, "spaceAccess"=excluded."spaceAccess"',
            [teamId, userId, change.role, spaceAccess]
        );
        if (spaceAccess === 'all' || change.spaceIds !== undefined)
            await tx.execute('DELETE FROM membership_spaces WHERE "teamId"=$1 AND "userId"=$2', [teamId, userId]);
        for (const spaceId of spaceAccess === 'selected' ? new Set(change.spaceIds ?? []) : []) {
            if (!(await queryOne(tx, 'SELECT 1 FROM spaces WHERE id=$1 AND "teamId"=$2', [spaceId, teamId])))
                throw new BackendError('invalid', 'Every selected Space belongs to the Organization', {
                    key: 'daemon_e7f28c02db42',
                });
            await tx.execute('INSERT INTO membership_spaces VALUES ($1,$2,$3)', [teamId, userId, spaceId]);
        }
        await recordAuditEvent(tx, actor, 'membership.set', teamId, userId, {
            role: change.role,
            spaceAccess,
            ...(spaceAccess === 'selected' && {
                spaceIds: (
                    await queryAll<{ spaceId: string }>(
                        tx,
                        'SELECT "spaceId" FROM membership_spaces WHERE "teamId"=$1 AND "userId"=$2 ORDER BY "spaceId"',
                        [teamId, userId]
                    )
                ).map(row => row.spaceId),
            }),
            ...(current && { previous: current }),
        });
    }
    const after = await access.spaceIdsIn(tx, teamId, userId);
    await revokeSpaceAccess(
        tx,
        userId,
        [...before].filter(spaceId => !after.has(spaceId))
    );
    // Clients re-read boards and assignee lists when the revision moves.
    await tx.execute(
        'UPDATE task_spaces SET revision=revision+1 WHERE "spaceId" IN (SELECT id FROM spaces WHERE "teamId"=$1)',
        [teamId]
    );
}

export async function listTeams(
    tx: BackendTransaction,
    backendId: string,
    actor: BackendPrincipal
): Promise<BackendTeam[]> {
    if (actor.backendId !== backendId) throw new BackendError('forbidden');
    if (actor.kind !== 'admin' && actor.kind !== 'client') throw new BackendError('forbidden');
    const rows = await queryAll<Omit<BackendTeam, 'iconUpdatedAt'> & { iconUpdatedAt: number | bigint | null }>(
        tx,
        actor.kind === 'admin'
            ? 'SELECT teams.*, i."updatedAt" AS "iconUpdatedAt" FROM teams LEFT JOIN organization_icons i ON i."teamId"=teams.id ORDER BY teams.id'
            : 'SELECT teams.id, teams.name, memberships.role, i."updatedAt" AS "iconUpdatedAt" FROM teams JOIN memberships ON memberships."teamId"=teams.id JOIN users ON users.id=memberships."userId" AND users."disabledAt" IS NULL LEFT JOIN organization_icons i ON i."teamId"=teams.id WHERE memberships."userId"=$1 ORDER BY teams.id',
        actor.kind === 'admin' ? [] : [actor.userId]
    );
    return rows.map(({ iconUpdatedAt, ...team }) => ({
        ...team,
        ...(iconUpdatedAt != null && { iconUpdatedAt: databaseNumber(iconUpdatedAt) }),
    }));
}

export async function listMemberships(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    teamId: string
): Promise<BackendMembership[]> {
    await assertTeamAdminPrincipal(tx, access, backendId, actor, teamId);
    const grants = await queryAll<{ userId: string; spaceId: string }>(
        tx,
        'SELECT "userId", "spaceId" FROM membership_spaces WHERE "teamId"=$1 ORDER BY "spaceId"',
        [teamId]
    );
    return (
        await queryAll<BackendMembership>(
            tx,
            `SELECT "teamId", "userId", role, "spaceAccess"
             FROM memberships
             WHERE "teamId"=$1
               AND NOT EXISTS (SELECT 1 FROM organization_service_users osu WHERE osu."userId"=memberships."userId")
             ORDER BY "userId"`,
            [teamId]
        )
    ).map(membership =>
        membership.spaceAccess === 'selected'
            ? {
                  ...membership,
                  spaceIds: grants.filter(grant => grant.userId === membership.userId).map(grant => grant.spaceId),
              }
            : membership
    );
}

/** Hide organization IDs from callers without an active membership. */
export async function assertOrganizationVisible(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    teamId: string
): Promise<void> {
    if (
        actor.backendId !== backendId ||
        (actor.kind !== 'admin' && (actor.kind !== 'client' || !(await access.isMember(tx, teamId, actor.userId)))) ||
        !(await queryOne(tx, 'SELECT 1 FROM teams WHERE id=$1', [teamId]))
    )
        throw new BackendError('not_found');
}

export async function assertOrganizationEditable(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    teamId: string
): Promise<void> {
    await assertTeamAdminPrincipal(tx, access, backendId, actor, teamId);
    if (!(await queryOne(tx, 'SELECT 1 FROM teams WHERE id=$1', [teamId]))) throw new BackendError('not_found');
    if (await queryOne(tx, 'SELECT 1 FROM personal_organizations WHERE "teamId"=$1', [teamId]))
        throw new BackendError('conflict', 'Personal organization uses a fixed name and icon');
}

export async function renameOrganization(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    teamId: string,
    name: string
): Promise<BackendBrowserOrganization> {
    await assertOrganizationEditable(tx, access, backendId, actor, teamId);
    const display = nameOf(name);
    const previous = (await queryOne<BackendTeam>(tx, 'SELECT id, name FROM teams WHERE id=$1', [teamId]))!;
    await tx.execute('UPDATE teams SET name=$1 WHERE id=$2', [display, teamId]);
    await recordAuditEvent(tx, actor, 'organization.renamed', teamId, null, { name: display, previous: previous.name });
    const membership = actor.kind === 'client' ? await access.membership(tx, teamId, actor.userId) : null;
    return enrichBrowserOrganization(tx, { id: teamId, name: display, ...(membership && { role: membership.role }) });
}
