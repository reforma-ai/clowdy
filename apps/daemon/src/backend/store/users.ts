import { spaceAccessSql } from '../access';
import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { nameOf } from '../names';
import { recordAuditEvent, userTeamIds } from './audit';
import { assertAdminPrincipal, assertTeamMemberPrincipal, issueCredential } from './credentials';
import { revokeSpaceAccess } from './revocation';
import { findServiceUserKind } from './serviceUsers';

import type { BackendCredential, BackendPrincipal, BackendUser } from '@clowdy/protocol';
import type { BackendAccess } from '../access';
import type { BackendTransaction } from '../database';
import type { MailLocale } from '../locale';

export interface UserRow {
    id: string;
    name: string;
    disabledAt: number | null;
}

function formatUserView(row: UserRow): BackendUser {
    return { id: row.id, name: row.name, ...(row.disabledAt !== null && { disabled: true }) };
}

export async function requireUserRow(tx: BackendTransaction, userId: string): Promise<UserRow> {
    const row = await queryOne<UserRow>(tx, 'SELECT id, name, "disabledAt" FROM users WHERE id=$1', [userId]);
    if (!row) throw new BackendError('not_found');
    return row;
}

export async function isActiveUser(tx: BackendTransaction, userId: string): Promise<boolean> {
    return !!(await queryOne(tx, 'SELECT 1 FROM users WHERE id=$1 AND "disabledAt" IS NULL', [userId]));
}

export async function preferredUserLocale(tx: BackendTransaction, userId: string): Promise<MailLocale | undefined> {
    const row = await queryOne<{ preferred_locale: MailLocale | null }>(
        tx,
        'SELECT preferred_locale FROM users WHERE id=$1',
        [userId]
    );
    return row?.preferred_locale ?? undefined;
}

export async function createUserAccount(
    tx: BackendTransaction,
    backendId: string,
    actor: BackendPrincipal,
    name: string
): Promise<{
    user: BackendUser;
    credential: BackendCredential;
}> {
    assertAdminPrincipal(backendId, actor);
    const user = { id: crypto.randomUUID(), name: nameOf(name) };
    await tx.execute('INSERT INTO users (id, name) VALUES ($1,$2)', [user.id, user.name]);
    await recordAuditEvent(tx, actor, 'user.created', null, user.id);
    return {
        user,
        credential: await issueCredential(tx, { backendId, kind: 'client', userId: user.id }),
    };
}

/**
 * Server administrator: disables an account (its member credentials stop at once and it reaches no Organization; history and
 * memberships stay) or enables it again. Live claims on its machines are released when disabled.
 */
export async function setUserDisabledState(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    userId: string,
    disabled: unknown
): Promise<BackendUser> {
    assertAdminPrincipal(backendId, actor);
    if (typeof disabled !== 'boolean') throw new BackendError('invalid');
    const row = await requireUserRow(tx, userId);
    if (await findServiceUserKind(tx, userId)) throw new BackendError('invalid', 'Service accounts cannot be disabled');
    if ((row.disabledAt !== null) === disabled) return formatUserView(row);
    if (disabled) {
        // A Personal organization has one member, so it cannot be what keeps its owner enabled.
        const teams = await queryAll<{ teamId: string }>(
            tx,
            'SELECT "teamId" FROM memberships WHERE "userId"=$1 AND role=\'admin\' AND "teamId" NOT IN (SELECT "teamId" FROM personal_organizations)',
            [userId]
        );
        if ((await Promise.all(teams.map(({ teamId }) => access.activeAdmins(tx, teamId)))).some(count => count <= 1))
            throw new BackendError('conflict', 'An Organization keeps at least one administrator', {
                key: 'daemon_4015ed59f45b',
            });
        const spaces = (await access.spacesOf(tx, userId)).map(space => space.id);
        await tx.execute('UPDATE users SET "disabledAt"=$1 WHERE id=$2', [Date.now(), userId]);
        await revokeSpaceAccess(tx, userId, spaces);
        // The credentials stay for when the account is enabled, but its phones hear nothing until they start again.
        await tx.execute(
            'DELETE FROM push_registrations WHERE "credentialId" IN (SELECT id FROM credential_lifecycle WHERE "userId"=$1)',
            [userId]
        );
    } else {
        await tx.execute('UPDATE users SET "disabledAt"=NULL WHERE id=$1', [userId]);
        await tx.execute(
            'UPDATE task_spaces SET revision=revision+1 WHERE "spaceId" IN (SELECT spaces.id FROM spaces JOIN memberships ON memberships."teamId"=spaces."teamId" WHERE memberships."userId"=$1)',
            [userId]
        );
    }
    await recordAuditEvent(
        tx,
        actor,
        disabled ? 'user.disabled' : 'user.enabled',
        null,
        userId,
        await userTeamIds(tx, userId)
    );
    return formatUserView(await requireUserRow(tx, userId));
}

/** Server administrator, for recovery: every member credential of the account is revoked and a new one returned once. */
export async function resetUserCredential(
    tx: BackendTransaction,
    backendId: string,
    actor: BackendPrincipal,
    userId: string
): Promise<{
    credential: BackendCredential;
}> {
    assertAdminPrincipal(backendId, actor);
    await requireUserRow(tx, userId);
    if (await findServiceUserKind(tx, userId))
        throw new BackendError('invalid', 'Service accounts cannot reset credentials');
    await tx.execute(
        tx.dialect === 'postgres'
            ? `DELETE FROM credentials WHERE principal::jsonb->>'kind'='client' AND principal::jsonb->>'userId'=$1`
            : `DELETE FROM credentials WHERE json_extract(principal,'$.kind')='client' AND json_extract(principal,'$.userId')=$1`,
        [userId]
    );
    await tx.execute('DELETE FROM browser_sessions WHERE "userId"=$1', [userId]);
    await tx.execute('DELETE FROM desktop_authorizations WHERE "userId"=$1 OR "grantUserId"=$2', [userId, userId]);
    await recordAuditEvent(tx, actor, 'credential.reset', null, userId, await userTeamIds(tx, userId));
    return { credential: await issueCredential(tx, { backendId, kind: 'client', userId }) };
}

export async function listUsers(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    teamId?: string
): Promise<BackendUser[]> {
    if (teamId) {
        await assertTeamMemberPrincipal(tx, access, backendId, actor, teamId);
        const userId = (actor as { userId: string }).userId;
        // An administrator sees every active member. Anyone else sees themself and the people who share at least one Space
        // they reach, so a Selected Spaces member learns nothing of the rest of the Organization.
        if (await access.isAdmin(tx, teamId, userId))
            return await queryAll<BackendUser>(
                tx,
                `SELECT users.id, users.name FROM users JOIN memberships ON users.id=memberships."userId"
                 WHERE "teamId"=$1 AND users."disabledAt" IS NULL
                   AND NOT EXISTS (SELECT 1 FROM organization_service_users osu WHERE osu."userId"=users.id)
                 ORDER BY users.id`,
                [teamId]
            );
        return await queryAll<BackendUser>(
            tx,
            `SELECT users.id, users.name FROM users JOIN memberships ON users.id=memberships."userId"
                WHERE memberships."teamId"=$1 AND users."disabledAt" IS NULL
                  AND NOT EXISTS (SELECT 1 FROM organization_service_users osu WHERE osu."userId"=users.id)
                  AND (users.id=$2 OR EXISTS (
                    SELECT 1 FROM spaces WHERE spaces."teamId"=$1
                    AND ${spaceAccessSql('$2', 'spaces.id', 'spaces."teamId"')}
                    AND ${spaceAccessSql('users.id', 'spaces.id', 'spaces."teamId"')}))
                ORDER BY users.id`,
            [teamId, userId]
        );
    }
    assertAdminPrincipal(backendId, actor);
    return (
        await queryAll<UserRow>(
            tx,
            `SELECT id, name, "disabledAt" FROM users
             WHERE NOT EXISTS (SELECT 1 FROM organization_service_users osu WHERE osu."userId"=users.id)
             ORDER BY id`
        )
    ).map(formatUserView);
}
