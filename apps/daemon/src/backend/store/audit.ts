import { queryAll } from '../database';
import { BackendError } from '../errors';
import { assertAdminPrincipal, assertTeamAdminPrincipal } from './credentials';

import type { BackendAuditAction, BackendAuditActor, BackendAuditEvent, BackendPrincipal } from '@clowdy/protocol';
import type { BackendAccess } from '../access';
import type { BackendTransaction } from '../database';

export async function recordAuditEvent(
    tx: BackendTransaction,
    actor: BackendPrincipal,
    action: BackendAuditAction,
    teamId: string | null,
    userId: string | null,
    detail: Record<string, unknown> = {}
): Promise<void> {
    const who: BackendAuditActor = actor.kind === 'client' ? { kind: 'user', userId: actor.userId } : { kind: 'admin' };
    await tx.execute(
        'INSERT INTO audit_events (at, actor, action, "teamId", "userId", detail) VALUES ($1,$2,$3,$4,$5,$6)',
        [Date.now(), JSON.stringify(who), action, teamId, userId, JSON.stringify(detail)]
    );
}

/** Account-level audit rows name the account's Organizations, so their administrators see them too. */
export async function userTeamIds(tx: BackendTransaction, userId: string): Promise<{ teamIds: string[] }> {
    return {
        teamIds: (
            await queryAll<{ teamId: string }>(
                tx,
                'SELECT "teamId" FROM memberships WHERE "userId"=$1 ORDER BY "teamId"',
                [userId]
            )
        ).map(row => row.teamId),
    };
}

/** Server administrator: every event, or one Organization's; an Organization administrator: that Organization's. */
export async function queryAuditEvents(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    options: {
        teamId?: string | null;
        after?: string | null;
        limit?: string | null;
    }
): Promise<{
    events: BackendAuditEvent[];
    nextAfter: number | null;
}> {
    if (options.teamId) await assertTeamAdminPrincipal(tx, access, backendId, actor, options.teamId);
    else assertAdminPrincipal(backendId, actor);
    const after = options.after ? Number(options.after) : 0;
    const limit = options.limit ? Number(options.limit) : 100;
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500)
        throw new BackendError('invalid');
    const teamFilter = options.teamId
        ? tx.dialect === 'postgres'
            ? `AND ("teamId"=$3 OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(detail::jsonb->'teamIds')='array' THEN detail::jsonb->'teamIds' ELSE '[]'::jsonb END) AS account_team(value) WHERE value=$3))`
            : `AND ("teamId"=$3 OR EXISTS (SELECT 1 FROM json_each(audit_events.detail,'$.teamIds') WHERE value=$3))`
        : '';
    const rows = await queryAll<{
        seq: number;
        at: number;
        actor: string;
        action: BackendAuditAction;
        teamId: string | null;
        userId: string | null;
        detail: string;
    }>(
        tx,
        // An Organization's events, and account events that name it among the account's Organizations.
        `SELECT * FROM audit_events WHERE seq>$1 ${teamFilter} ORDER BY seq LIMIT $2`,
        options.teamId ? [after, limit, options.teamId] : [after, limit]
    );
    return {
        events: rows.map(row => {
            const detail = JSON.parse(row.detail) as Record<string, unknown>;
            // An Organization's reader learns only its own ID from an account event, not the account's other Organizations.
            if (options.teamId && Array.isArray(detail.teamIds)) detail.teamIds = [options.teamId];
            return { ...row, actor: JSON.parse(row.actor), detail };
        }),
        nextAfter: rows.length === limit ? rows[rows.length - 1]!.seq : null,
    };
}
