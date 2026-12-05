import { ACTIVE_RUN_STATUSES } from '@clowdy/protocol';

import type { Database } from 'bun:sqlite';

export const DAY_MS = 24 * 60 * 60 * 1000;

/** An archived chat with every thread below it: what one delete takes, `rootId` first. */
export interface ExpiredTree {
    rootId: string;
    chatIds: string[];
}

const ACTIVE = ACTIVE_RUN_STATUSES.map(status => `'${status}'`).join(', ');

/** Archived before this time is "longer than `days` ago": a chat archived exactly at the cutoff is not yet. */
export const cutoffOf = (now: number, days: number): number => now - days * DAY_MS;

/**
 * The archived chats a sweep may delete, oldest archive first, each with its threads. The unit is an archived root (a chat that is archived and has no parent, or a parent
 * that is not archived: a thread archived by itself under a live chat is one), and the root is chosen only when its whole tree is archived before `cutoff` and no run
 * of it is unfinished: one chat of the tree that is not archived (it was brought back, or it was written to), is archived later, or is at work keeps the whole tree.
 * `deleteChat` judges the same again when it deletes, and is the authority; this is the read the sweep picks by and the number the person is told.
 *
 * `only` narrows it to one root, which a sweep asks right before it deletes it. `limit` stops after that many roots. `skip` leaves out roots that failed earlier in the sweep.
 * It reads `chats` once (nothing indexes `archived_at`: a scan of a table that holds a few thousand rows) and `runs` through `runs_status`.
 */
export function expiredArchivedTrees(
    db: Database,
    cutoff: number,
    options: { only?: string; limit?: number; skip?: ReadonlySet<string> } = {}
): ExpiredTree[] {
    const { only, limit, skip } = options;
    const rows = db
        .query(`
        WITH RECURSIVE
        roots(id, archived_at) AS (
            SELECT c.id, c.archived_at FROM chats c
            WHERE c.archived_at IS NOT NULL AND c.archived_at < ?1 AND (?2 IS NULL OR c.id = ?2)
              AND NOT EXISTS (SELECT 1 FROM chats p WHERE p.id = c.parent_chat_id AND p.archived_at IS NOT NULL)
        ),
        tree(root, id) AS (
            SELECT id, id FROM roots
            UNION
            SELECT tree.root, c.id FROM tree JOIN chats c ON c.parent_chat_id = tree.id
        ),
        busy(id) AS (
            SELECT chat_id FROM runs WHERE status IN (${ACTIVE}) AND chat_id IS NOT NULL
            UNION
            SELECT head.chat_id FROM runs r JOIN runs head ON head.id = r.root_run_id
            WHERE r.status IN (${ACTIVE}) AND head.chat_id IS NOT NULL
        )
        SELECT tree.root AS root, group_concat(tree.id) AS members, MIN(roots.archived_at) AS archived_at
        FROM tree
        JOIN roots ON roots.id = tree.root
        JOIN chats m ON m.id = tree.id
        LEFT JOIN busy ON busy.id = tree.id
        GROUP BY tree.root
        HAVING SUM(m.archived_at IS NULL OR m.archived_at >= ?1) = 0 AND COUNT(busy.id) = 0
        ORDER BY roots.archived_at, tree.root
    `)
        .all(cutoff, only ?? null) as { root: string; members: string }[];

    const trees: ExpiredTree[] = [];

    for (const row of rows) {
        if (skip?.has(row.root)) {
            continue;
        }

        const members = row.members.split(',');

        trees.push({ rootId: row.root, chatIds: [row.root, ...members.filter(id => id !== row.root)] });

        if (limit !== undefined && trees.length >= limit) {
            break;
        }
    }

    return trees;
}

/** How many chats, threads included, a sweep with this cutoff would delete now. */
export function countExpiredChats(db: Database, cutoff: number): number {
    return expiredArchivedTrees(db, cutoff).reduce((total, tree) => total + tree.chatIds.length, 0);
}
