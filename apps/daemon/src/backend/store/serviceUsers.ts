import { queryAll, queryOne } from '../database';

import type { BackendServiceUserKind, BackendUser } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';

export const AUTOMATIONS_SERVICE_USER_NAME = 'Automations';
/** Who the account is in the commits made for it. It has no mailbox, so this is the address Clowdy signs its own attribution with. */
export const AUTOMATIONS_COMMIT_PROFILE = { name: AUTOMATIONS_SERVICE_USER_NAME, email: 'noreply@clowdy.app' };

/**
 * Ensures the Organization has its built-in Automations service account backed by real `users` and `memberships` rows.
 * Personal Organizations do not receive service accounts.
 */
export async function ensureOrganizationAutomationsUser(tx: BackendTransaction, teamId: string): Promise<string> {
    const existing = await queryOne<{ userId: string }>(
        tx,
        `SELECT "userId" FROM organization_service_users WHERE "teamId"=$1 AND "serviceKind"='automations'`,
        [teamId]
    );
    if (existing) return existing.userId;
    const userId = crypto.randomUUID();
    await tx.execute('INSERT INTO users (id, name) VALUES ($1,$2)', [userId, AUTOMATIONS_SERVICE_USER_NAME]);
    await tx.execute('INSERT INTO organization_service_users ("teamId", "serviceKind", "userId") VALUES ($1,$2,$3)', [
        teamId,
        'automations',
        userId,
    ]);
    await tx.execute('INSERT INTO memberships ("teamId", "userId", role, "spaceAccess") VALUES ($1,$2,$3,$4)', [
        teamId,
        userId,
        'member',
        'all',
    ]);
    return userId;
}

export async function findOrganizationServiceUserId(
    tx: BackendTransaction,
    teamId: string,
    serviceKind: BackendServiceUserKind = 'automations'
): Promise<string | null> {
    const row = await queryOne<{ userId: string }>(
        tx,
        'SELECT "userId" FROM organization_service_users WHERE "teamId"=$1 AND "serviceKind"=$2',
        [teamId, serviceKind]
    );
    return row?.userId ?? null;
}

export async function findServiceUserKind(
    tx: BackendTransaction,
    userId: string
): Promise<BackendServiceUserKind | null> {
    const row = await queryOne<{ serviceKind: BackendServiceUserKind }>(
        tx,
        'SELECT "serviceKind" FROM organization_service_users WHERE "userId"=$1',
        [userId]
    );
    return row?.serviceKind ?? null;
}

export async function listOrganizationServiceUsers(tx: BackendTransaction, teamId: string): Promise<BackendUser[]> {
    const rows = await queryAll<{ id: string; name: string; serviceKind: BackendServiceUserKind }>(
        tx,
        `SELECT u.id, u.name, osu."serviceKind"
         FROM organization_service_users osu
         JOIN users u ON u.id=osu."userId"
         WHERE osu."teamId"=$1 AND u."disabledAt" IS NULL
         ORDER BY osu."serviceKind", u.id`,
        [teamId]
    );
    return rows.map(row => ({ id: row.id, name: row.name, serviceKind: row.serviceKind }));
}
