import { databaseNumber } from './database';

import type { BackendSpace, BackendUser } from '@clowdy/protocol';
import type { BackendTransaction } from './database';
/**
 * The one authorization policy for Organizations (`teams` in storage) and their Spaces. A human reaches a Space only through an
 * active membership of the Space's Organization: an administrator and a member with All Spaces reach every Space, including
 * Spaces made later; a member with Selected Spaces reaches only the Spaces granted to that membership. A disabled account has no
 * membership for this policy. Machine use, worker grants and GitHub grants are further restrictions checked by their services; none
 * of them grants a human access to an Organization or a Space.
 */
export const spaceAccessSql = (userId: string, spaceId: string, teamId: string) => `EXISTS (
    SELECT 1 FROM memberships access_m JOIN users access_u ON access_u.id=access_m."userId" AND access_u."disabledAt" IS NULL
    WHERE access_m."teamId"=${teamId} AND access_m."userId"=${userId} AND (access_m.role='admin' OR access_m."spaceAccess"='all'
        OR EXISTS (SELECT 1 FROM membership_spaces access_g WHERE access_g."teamId"=access_m."teamId"
            AND access_g."userId"=access_m."userId" AND access_g."spaceId"=${spaceId})))`;
export interface MembershipAccess {
    role: 'admin' | 'member';
    spaceAccess: 'all' | 'selected';
}
export class BackendAccess {
    /** The active membership of a user in an Organization; `null` when there is none or the account is disabled. */
    async membership(tx: BackendTransaction, teamId: string, userId: string): Promise<MembershipAccess | null> {
        return (await tx.one(
            `SELECT memberships.role, memberships."spaceAccess" FROM memberships JOIN users ON users.id=memberships."userId"
                WHERE memberships."teamId"=$1 AND memberships."userId"=$2 AND users."disabledAt" IS NULL`,
            [teamId, userId]
        )) as MembershipAccess | null;
    }
    async isMember(tx: BackendTransaction, teamId: string, userId: string): Promise<boolean> {
        return (await this.membership(tx, teamId, userId)) !== null;
    }
    async isAdmin(tx: BackendTransaction, teamId: string, userId: string): Promise<boolean> {
        return (await this.membership(tx, teamId, userId))?.role === 'admin';
    }
    async canUseSpace(tx: BackendTransaction, spaceId: string, userId: string): Promise<boolean> {
        return !!(await tx.one(
            `SELECT 1 FROM spaces WHERE spaces.id=$1 AND ${spaceAccessSql('$2', 'spaces.id', 'spaces."teamId"')}`,
            [spaceId, userId]
        ));
    }
    /** Every Space the user reaches, in every Organization of this backend. */
    async spacesOf(tx: BackendTransaction, userId: string): Promise<BackendSpace[]> {
        return (
            (await tx.all(
                `SELECT spaces.id, spaces."teamId", spaces.name,
                    (ps."spaceId" IS NOT NULL) AS personal,
                    si."updatedAt" AS "iconUpdatedAt"
                 FROM spaces
                 LEFT JOIN personal_spaces ps ON ps."spaceId"=spaces.id AND ps."userId"=$1
                 LEFT JOIN space_icons si ON si."spaceId"=spaces.id
                 WHERE ${spaceAccessSql('$1', 'spaces.id', 'spaces."teamId"')} ORDER BY spaces.id`,
                [userId]
            )) as Array<BackendSpace & { personal?: boolean | number; iconUpdatedAt?: number | bigint | null }>
        ).map(space => ({
            id: space.id,
            teamId: space.teamId,
            name: space.name,
            ...(Boolean(space.personal) && { personal: true }),
            ...(space.iconUpdatedAt != null && { iconUpdatedAt: databaseNumber(space.iconUpdatedAt) }),
        }));
    }
    /** IDs of the Spaces of one Organization the user reaches now. */
    async spaceIdsIn(tx: BackendTransaction, teamId: string, userId: string): Promise<Set<string>> {
        return new Set(
            (
                (await tx.all(
                    `SELECT spaces.id FROM spaces WHERE spaces."teamId"=$1 AND ${spaceAccessSql('$2', 'spaces.id', 'spaces."teamId"')}`,
                    [teamId, userId]
                )) as {
                    id: string;
                }[]
            ).map(row => row.id)
        );
    }
    /** The people who reach a Space: its directory and the humans eligible as assignees. */
    async usersOf(tx: BackendTransaction, space: Pick<BackendSpace, 'id' | 'teamId'>): Promise<BackendUser[]> {
        return (await tx.all(
            `SELECT users.id, users.name FROM users
             WHERE ${spaceAccessSql('users.id', '$2', '$1')}
               AND NOT EXISTS (SELECT 1 FROM organization_service_users osu WHERE osu."userId"=users.id)
             ORDER BY users.name, users.id`,
            [space.teamId, space.id]
        )) as BackendUser[];
    }
    /** Active administrators of an Organization: the final one cannot be demoted, removed or disabled. */
    async activeAdmins(tx: BackendTransaction, teamId: string): Promise<number> {
        return databaseNumber(
            (
                (await tx.one(
                    `SELECT COUNT(*) AS count FROM memberships JOIN users ON users.id=memberships."userId"
                    WHERE memberships."teamId"=$1 AND memberships.role='admin' AND users."disabledAt" IS NULL`,
                    [teamId]
                )) as {
                    count: number;
                }
            ).count
        );
    }
}
