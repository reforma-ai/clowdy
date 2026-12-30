import type { Database } from 'bun:sqlite';
import type { ChatOwner } from '../actor';

/** Who a member of a shared device is in the commits made for them: the name and the verified email of their Clowdy account, as their backend says. */
export interface MemberProfile {
    readonly name: string;
    readonly email: string;
}

export function readMemberProfile(db: Database, { backendId, userId }: ChatOwner): MemberProfile | undefined {
    return (
        db
            .query<MemberProfile, [string, string]>(
                'SELECT name, email FROM member_profiles WHERE backend_id = ? AND user_id = ?'
            )
            .get(backendId, userId) ?? undefined
    );
}

/** Keeps what the backend said last, for the turns that run while the member is away. `null` is an account with no email: nothing is kept of it. */
export function saveMemberProfile(db: Database, member: ChatOwner, profile: MemberProfile | null): void {
    const known = readMemberProfile(db, member);

    if (!profile) {
        if (known)
            db.query('DELETE FROM member_profiles WHERE backend_id = ? AND user_id = ?').run(
                member.backendId,
                member.userId
            );
        return;
    }

    // Every request brings it, and it hardly ever changes.
    if (known?.name === profile.name && known.email === profile.email) return;

    db.query(
        `INSERT INTO member_profiles (backend_id, user_id, name, email) VALUES (?, ?, ?, ?)
         ON CONFLICT(backend_id, user_id) DO UPDATE SET name = excluded.name, email = excluded.email`
    ).run(member.backendId, member.userId, profile.name, profile.email);
}
