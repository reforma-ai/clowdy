import { ACTIVE_RUN_STATUSES } from '@clowdy/protocol';

import type { Database } from 'bun:sqlite';

export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The earliest `archived_at` the sweep believes (1 September 2001, in milliseconds). Clowdy had no archive then: a time before it is a corrupt row, a count of seconds, a zero or
 * a negative number, which would read as "archived fifty years ago" and delete the chat. A chat with such a time is kept, as is a tree that holds one.
 */
export const MIN_ARCHIVED_AT = 1_000_000_000_000;

/** An archived chat with every thread below it: what one delete takes, `rootId` first. */
export interface ExpiredTree {
    rootId: string;
    chatIds: string[];
}

const ACTIVE = ACTIVE_RUN_STATUSES.map(status => `'${status}'`).join(', ');

/** Archived before this time is "longer than `days` ago": a chat archived exactly at the cutoff is not yet. A time that is not a time (`MIN_ARCHIVED_AT`) is never before it. */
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
            WHERE c.archived_at >= ?3 AND c.archived_at < ?1 AND (?2 IS NULL OR c.id = ?2)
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
        HAVING SUM(CASE WHEN m.archived_at >= ?3 AND m.archived_at < ?1 THEN 0 ELSE 1 END) = 0 AND COUNT(busy.id) = 0
        ORDER BY roots.archived_at, tree.root
    `)
        .all(cutoff, only ?? null, MIN_ARCHIVED_AT) as { root: string; members: string }[];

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

/** How far ahead of everything the daemon last did a clock may be before a sweep does not believe it: a jump of the system time would turn every archived chat into an old one. */
export const MAX_CLOCK_LEAD_MS = 3 * DAY_MS;

/** When the newest event of the log was written, or nothing for a log without events (the cursor is the key: one step of an index). */
export function newestEventAt(db: Database): number | undefined {
    const row = db.query('SELECT at FROM events ORDER BY cursor DESC LIMIT 1').get() as { at: number } | null;

    return row?.at;
}

/**
 * Whether `now` may be believed: it is not more than `MAX_CLOCK_LEAD_MS` ahead of the newer of the newest event and the last sweep that deleted. A daemon that has done
 * nothing for longer than that (it was off, the machine slept) fails it until something is written to the log, and so does one whose clock was moved forward. A log with
 * no event and no sweep has nothing to compare with.
 */
export function clockIsBelieved(db: Database, now: number, sweptAt: number | undefined): boolean {
    const reference = Math.max(newestEventAt(db) ?? Number.NEGATIVE_INFINITY, sweptAt ?? Number.NEGATIVE_INFINITY);

    return now - reference <= MAX_CLOCK_LEAD_MS;
}

/** The chat with every thread below it as the tree is now, the chat first, or nothing when the chat is gone. */
export function chatIdsOfTree(db: Database, rootId: string): string[] {
    const rows = db
        .query(`
        WITH RECURSIVE tree(id) AS (
            SELECT id FROM chats WHERE id = ?1
            UNION
            SELECT c.id FROM chats c JOIN tree ON c.parent_chat_id = tree.id
        )
        SELECT id FROM tree
    `)
        .all(rootId) as { id: string }[];
    const ids = rows.map(row => row.id);

    return ids.includes(rootId) ? [rootId, ...ids.filter(id => id !== rootId)] : [];
}

/** How many chats, threads included, a sweep with this cutoff would delete now. */
export function countExpiredChats(db: Database, cutoff: number): number {
    return expiredArchivedTrees(db, cutoff).reduce((total, tree) => total + tree.chatIds.length, 0);
}

/* ------------------------------ Heavy streams ----------------------------- */

/** The runs of these chats: their orchestrators and every sub-agent below them (what `deleteChat` removes). */
export function runIdsOfChats(db: Database, chatIds: readonly string[]): string[] {
    const ids = JSON.stringify(chatIds);
    const rows = db
        .query(`
        SELECT id FROM runs WHERE chat_id IN (SELECT value FROM json_each(?1))
           OR root_run_id IN (SELECT id FROM runs WHERE chat_id IN (SELECT value FROM json_each(?1)))
    `)
        .all(ids) as { id: string }[];

    return rows.map(row => row.id);
}

/** How many stream rows these runs have (the index of `run_id` and `seq` answers it). */
export function streamRowsOf(db: Database, runIds: readonly string[]): number {
    return (
        db
            .query('SELECT COUNT(*) AS n FROM stream_items WHERE run_id IN (SELECT value FROM json_each(?))')
            .get(JSON.stringify(runIds)) as { n: number }
    ).n;
}

/** Deletes up to `limit` stream rows of these runs, and with them their tool images (a foreign key does it). Returns how many went. */
export function deleteStreamRows(db: Database, runIds: readonly string[], limit: number): number {
    return db
        .query(`
        DELETE FROM stream_items WHERE id IN (
            SELECT id FROM stream_items WHERE run_id IN (SELECT value FROM json_each(?1)) LIMIT ?2
        )
    `)
        .run(JSON.stringify(runIds), limit).changes;
}

/* ------------------------------ The event log ----------------------------- */

/**
 * What `deleteChat` cannot take with a chat: the event log keeps every `stream.item` (each flush of a streaming message is one), `run.upserted` and `chat.upserted` of the
 * chats and runs it has announced, and nothing in it points at them by a foreign key, so after a delete they stay, three times the size of the streams they came from.
 * The `chat.deleted` event of each stays (a client that was away learns of the delete from it).
 *
 * This deletes the events of one window of the log, `rows` entries from cursor `from` on, whose chat, run or workflow run is no longer in its table, and says where the next
 * window starts. Walking the windows to the end (`done`) covers the whole log; a window is a few milliseconds of work, which is why a caller lets the event loop in between.
 * An event naming nothing (a path missing from its JSON) is never deleted, and neither is the newest event of the log: `Store.headCursor` is the newest cursor a row holds, a
 * client that resumes from a cursor ahead of it is told to fetch a new snapshot, and the log is the one place that says how far it has got.
 */
export function purgeOrphanEvents(
    db: Database,
    from: number,
    rows: number
): { next: number; deleted: number; done: boolean } {
    const edge = db
        .query('SELECT cursor FROM events WHERE cursor >= ? ORDER BY cursor LIMIT 1 OFFSET ?')
        .get(from, rows) as {
        cursor: number;
    } | null;
    const upper = edge?.cursor ?? Number.MAX_SAFE_INTEGER;
    const { changes } = db
        .query(`
        WITH window(cursor, run_ref, chat_ref, workflow_ref) AS (
            SELECT cursor,
                CASE type
                    WHEN 'stream.item' THEN json_extract(data, '$.item.runId')
                    WHEN 'run.upserted' THEN json_extract(data, '$.run.id')
                    WHEN 'stream.truncated' THEN json_extract(data, '$.runId')
                    WHEN 'link.runTask' THEN json_extract(data, '$.link.runId')
                END,
                CASE type
                    WHEN 'chat.upserted' THEN json_extract(data, '$.chat.id')
                    WHEN 'link.chatTask' THEN json_extract(data, '$.link.chatId')
                END,
                CASE type
                    WHEN 'workflow.run.upserted' THEN json_extract(data, '$.run.id')
                    WHEN 'workflow.call.upserted' THEN json_extract(data, '$.runId')
                END
            FROM events
            WHERE cursor >= ?1 AND cursor < ?2 AND type IN ('stream.item', 'run.upserted', 'stream.truncated', 'link.runTask', 'chat.upserted', 'link.chatTask', 'workflow.run.upserted', 'workflow.call.upserted')
        )
        DELETE FROM events WHERE cursor < (SELECT MAX(cursor) FROM events) AND cursor IN (
            SELECT cursor FROM window
            WHERE (run_ref IS NOT NULL AND NOT EXISTS (SELECT 1 FROM runs WHERE id = run_ref))
               OR (chat_ref IS NOT NULL AND NOT EXISTS (SELECT 1 FROM chats WHERE id = chat_ref))
               OR (workflow_ref IS NOT NULL AND NOT EXISTS (SELECT 1 FROM workflow_runs WHERE id = workflow_ref))
        )
    `)
        .run(from, upper);

    return { next: upper, deleted: changes, done: edge === null };
}
