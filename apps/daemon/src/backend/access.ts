import type { Database } from 'bun:sqlite';
import type { BackendSpace, BackendUser } from '@clowdy/protocol';

/**
 * The one authorization policy for Organizations (`teams` in storage) and their Spaces. A human reaches a Space only through an
 * active membership of the Space's Organization: an administrator and a member with All Spaces reach every Space, including
 * Spaces made later; a member with Selected Spaces reaches only the Spaces granted to that membership. A disabled account has no
 * membership for this policy. Machine use, worker grants and GitHub grants are further restrictions checked by their services; none
 * of them grants a human access to an Organization or a Space.
 */
export const spaceAccessSql = (userId: string, spaceId: string, teamId: string) => `EXISTS (
    SELECT 1 FROM memberships access_m JOIN users access_u ON access_u.id=access_m.userId AND access_u.disabledAt IS NULL
    WHERE access_m.teamId=${teamId} AND access_m.userId=${userId} AND (access_m.role='admin' OR access_m.spaceAccess='all'
        OR EXISTS (SELECT 1 FROM membership_spaces access_g WHERE access_g.teamId=access_m.teamId
            AND access_g.userId=access_m.userId AND access_g.spaceId=${spaceId})))`;

export interface MembershipAccess {
    role: 'admin' | 'member';
    spaceAccess: 'all' | 'selected';
}

export class BackendAccess {
    constructor(private readonly db: Database) {}

    /** The active membership of a user in an Organization; `null` when there is none or the account is disabled. */
    membership(teamId: string, userId: string): MembershipAccess | null {
        return this.db
            .query(
                `SELECT memberships.role, memberships.spaceAccess FROM memberships JOIN users ON users.id=memberships.userId
                WHERE memberships.teamId=? AND memberships.userId=? AND users.disabledAt IS NULL`
            )
            .get(teamId, userId) as MembershipAccess | null;
    }

    isMember(teamId: string, userId: string): boolean {
        return this.membership(teamId, userId) !== null;
    }

    isAdmin(teamId: string, userId: string): boolean {
        return this.membership(teamId, userId)?.role === 'admin';
    }

    canUseSpace(spaceId: string, userId: string): boolean {
        return !!this.db
            .query(`SELECT 1 FROM spaces WHERE spaces.id=? AND ${spaceAccessSql('?', 'spaces.id', 'spaces.teamId')}`)
            .get(spaceId, userId);
    }

    /** Every Space the user reaches, in every Organization of this backend. */
    spacesOf(userId: string): BackendSpace[] {
        return this.db
            .query(
                `SELECT spaces.id, spaces.teamId, spaces.name, spaces.archivedAt FROM spaces WHERE ${spaceAccessSql('?', 'spaces.id', 'spaces.teamId')} ORDER BY spaces.id`
            )
            .all(userId) as BackendSpace[];
    }

    /** IDs of the Spaces of one Organization the user reaches now. */
    spaceIdsIn(teamId: string, userId: string): Set<string> {
        return new Set(
            (
                this.db
                    .query(
                        `SELECT spaces.id FROM spaces WHERE spaces.teamId=? AND ${spaceAccessSql('?', 'spaces.id', 'spaces.teamId')}`
                    )
                    .all(teamId, userId) as { id: string }[]
            ).map(row => row.id)
        );
    }

    /** The people who reach a Space: its directory and the humans eligible as assignees. */
    usersOf(space: BackendSpace): BackendUser[] {
        return (
            this.db
                .query(
                    `SELECT users.id, users.name FROM users WHERE ${spaceAccessSql('users.id', '?', '?')} ORDER BY users.name, users.id`
                )
                // The Organization comes before the Space in the predicate's text.
                .all(space.teamId, space.id) as BackendUser[]
        );
    }

    /** Active administrators of an Organization: the final one cannot be demoted, removed or disabled. */
    activeAdmins(teamId: string): number {
        return (
            this.db
                .query(
                    `SELECT COUNT(*) AS count FROM memberships JOIN users ON users.id=memberships.userId
                    WHERE memberships.teamId=? AND memberships.role='admin' AND users.disabledAt IS NULL`
                )
                .get(teamId) as { count: number }
        ).count;
    }
}
