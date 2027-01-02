import type { Database } from 'bun:sqlite';
import type { StreamItem, StreamItemBody } from '@clowdy/protocol';

interface ItemRow {
    id: string;
    run_id: string;
    seq: number;
    at: number;
    body: string;
    /** 1 when the item holds a rewind point; only the flagged query reads it. */
    point?: number;
    /** 1 when the item is a message of the person's own that starts a turn; only the flagged query reads it. */
    opens?: number;
}

/**
 * SQL for "the item is of one of these kinds", for the queries that go through a whole stream. `json_extract` parses the body (a tool call's holds its whole output), and `JSON.stringify` writes
 * `kind` first, as every writer builds a body, so the start of the text says it without the parse: about a third of the time on a stream of 4,900 items. A body in any other order is parsed.
 */
const isKind = (column: string, ...kinds: StreamItemBody['kind'][]): string =>
    `CASE WHEN ${column} GLOB '{"kind":"*' THEN ${kinds.map(kind => `${column} GLOB '{"kind":"${kind}"*'`).join(' OR ')} ELSE json_extract(${column}, '$.kind') IN (${kinds.map(kind => `'${kind}'`).join(', ')}) END`;

/** Only a single known prompt which never acquired a run slot can reuse the previous session without a provider rewind point. The candidate is
 * cleared when the next turn is scheduled, and a historical message or a message followed by any other item cannot reuse the session. */
const CAN_REUSE_PENDING_SESSION = `EXISTS (
    SELECT 1 FROM runs r
    WHERE r.id = s.run_id AND r.pending_edit_item_id = s.id AND r.status = 'cancelled'
        AND r.active_since IS NULL AND r.next_prompt IS NOT NULL AND r.session_id IS NOT NULL
        AND r.session_id NOT LIKE 'clowdy-promoted:%' AND r.session_id NOT LIKE 'clowdy-moved:%'
        AND (r.lost_background IS NULL OR r.lost_background = '[]')
) AND NOT EXISTS (
    SELECT 1 FROM stream_items later WHERE later.run_id = s.run_id AND later.seq > s.seq
)`;

/** Used by chat.edit as well as the stream flag; an old flag is never sufficient to reuse a session. */
export function canReusePendingSession(db: Database, runId: string, itemId: string): boolean {
    return (
        db
            .query(`SELECT 1 FROM stream_items s WHERE s.run_id = ? AND s.id = ? AND ${CAN_REUSE_PENDING_SESSION}`)
            .get(runId, itemId) !== null
    );
}

/**
 * The columns of an item, and what its flags are made of: whether it holds a rewind point (`provider_ref`), and whether it is a message of the person's own
 * (a `user` item without `from`) that starts a turn, which is the first item of the stream, or the first one after an item that holds a point. Notes and
 * the agent's reasoning are not part of a turn's story, so the item before is the last one that is neither. A provably undelivered stopped message can also
 * be edited in the unchanged session. The subqueries run for `user` items only.
 */
const FLAGGED = `
    SELECT s.id, s.run_id, s.seq, s.at, s.body, s.provider_ref IS NOT NULL AS point,
        CASE WHEN (${isKind('s.body', 'user')}) AND json_extract(s.body, '$.from') IS NULL THEN COALESCE((
            SELECT p.provider_ref IS NOT NULL FROM stream_items p
            WHERE p.run_id = s.run_id AND p.seq < s.seq AND json_extract(p.body, '$.kind') NOT IN ('note', 'reasoning')
            ORDER BY p.seq DESC LIMIT 1
        ), NOT EXISTS (
            SELECT 1 FROM stream_items h
            WHERE h.run_id = s.run_id AND h.seq > s.seq AND (${isKind('h.body', 'session-handoff')})
        )) OR (${CAN_REUSE_PENDING_SESSION}) ELSE 0 END AS opens
    FROM stream_items s`;

/**
 * `flagged`: the engine of the item's run can fork at rewind points, so the item says what the app may offer on it (`canFork`, `canEdit`). Off, an item is
 * its stored self, which is what everything that only reads the words wants.
 */
const toItem = (row: ItemRow, flagged: boolean): StreamItem => {
    const body = JSON.parse(row.body) as StreamItemBody;

    return {
        id: row.id,
        runId: row.run_id,
        seq: row.seq,
        at: row.at,
        body,
        ...(flagged && row.point === 1 && body.kind === 'assistant' && { canFork: true }),
        ...(flagged && row.opens === 1 && { canEdit: true }),
    };
};

export function listItems(db: Database, runId: string, after: number, flagged = false): StreamItem[] {
    return (
        db
            .query(
                `${flagged ? FLAGGED : 'SELECT * FROM stream_items s'} WHERE s.run_id = ? AND s.seq > ? ORDER BY s.seq`
            )
            .all(runId, after) as ItemRow[]
    ).map(row => toItem(row, flagged));
}

/** Hard cap when extending an initial page back to the latest user message so runaway turns stay bounded. */
const MAX_LATEST_TURN_PAGE = 2000;

/** Indexed descending window; initial load keeps back to the latest user message (capped) plus older open decisions. */
export function listItemPage(db: Database, runId: string, before: number, flagged: boolean) {
    const base = flagged ? FLAGGED : 'SELECT * FROM stream_items s';
    const rows = db
        .query(`${base} WHERE s.run_id = ? AND s.seq < ? ORDER BY s.seq DESC LIMIT 201`)
        .all(runId, before) as ItemRow[];
    let more = rows.length > 200;
    let page = rows
        .slice(0, 200)
        .reverse()
        .map(row => toItem(row, flagged));
    let boundary = page[0]?.seq;
    if (before === Number.MAX_SAFE_INTEGER && more && boundary !== undefined) {
        const latestUser = db
            .query(
                `SELECT COALESCE(
                    (SELECT seq FROM stream_items WHERE run_id = ? AND ${isKind('body', 'user')} AND json_extract(body, '$.from') IS NULL ORDER BY seq DESC LIMIT 1),
                    (SELECT seq FROM stream_items WHERE run_id = ? AND ${isKind('body', 'user')} ORDER BY seq DESC LIMIT 1)
                ) AS seq`
            )
            .get(runId, runId) as { seq: number | null } | null;
        if (latestUser?.seq != null && latestUser.seq < boundary) {
            const extended = db
                .query(`${base} WHERE s.run_id = ? AND s.seq >= ? ORDER BY s.seq DESC LIMIT ?`)
                .all(runId, latestUser.seq, MAX_LATEST_TURN_PAGE + 1) as ItemRow[];
            if (extended.length > 0) {
                const capped = extended.length > MAX_LATEST_TURN_PAGE;
                page = (capped ? extended.slice(0, MAX_LATEST_TURN_PAGE) : extended)
                    .reverse()
                    .map(row => toItem(row, flagged));
                boundary = page[0]!.seq;
                more =
                    capped ||
                    Boolean(
                        db.query('SELECT 1 FROM stream_items WHERE run_id = ? AND seq < ? LIMIT 1').get(runId, boundary)
                    );
            }
        }
    }
    if (before === Number.MAX_SAFE_INTEGER && boundary !== undefined) {
        const decisions = db
            .query(
                `${base} WHERE s.run_id = ? AND s.seq < ? AND (
                (${isKind('s.body', 'approval')} AND json_extract(s.body, '$.state') = 'open') OR
                (${isKind('s.body', 'question')} AND json_extract(s.body, '$.answer') IS NULL
                    AND COALESCE(json_extract(s.body, '$.state'), '') NOT IN ('cancelled', 'expired', 'dismissed')) OR
                (${isKind('s.body', 'mcp_auth')} AND json_extract(s.body, '$.state') = 'pending')
            ) ORDER BY s.seq`
            )
            .all(runId, boundary) as ItemRow[];
        page.unshift(...decisions.map(row => toItem(row, flagged)));
    }
    return { items: page, ...(more && { before: boundary }) };
}

/** Conversation messages and decision cards only, newest first. The caller requests one extra row to tell whether there is an older page. */
export function listMessagesBefore(
    db: Database,
    runId: string,
    before: number,
    limit: number,
    forkable = false
): StreamItem[] {
    return (
        db
            .query(
                `SELECT *, provider_ref IS NOT NULL AS point FROM stream_items WHERE run_id = ? AND seq < ? AND ${isKind('body', 'user', 'assistant', 'question')} ORDER BY seq DESC LIMIT ?`
            )
            .all(runId, before, limit) as ItemRow[]
    ).map(row => toItem(row, forkable));
}

export function getItem(db: Database, runId: string, seq: number, flagged = false): StreamItem | undefined {
    const row = db
        .query(`${flagged ? FLAGGED : 'SELECT * FROM stream_items s'} WHERE s.run_id = ? AND s.seq = ?`)
        .get(runId, seq) as ItemRow | null;

    return row ? toItem(row, flagged) : undefined;
}

/** The first thing the person wrote in a run's stream, which is the message that started a chat's orchestrator. */
export function firstUserItem(db: Database, runId: string): StreamItem | undefined {
    const row = db
        .query(`SELECT * FROM stream_items WHERE run_id = ? AND ${isKind('body', 'user')} ORDER BY seq LIMIT 1`)
        .get(runId) as ItemRow | null;

    return row ? toItem(row, false) : undefined;
}

/** The latest fresh-session boundary in the visible chat, or zero before any handoff. */
export function lastSessionHandoffSeq(db: Database, runId: string): number {
    const row = db
        .query<{ seq: number }, [string]>(
            `SELECT seq FROM stream_items WHERE run_id = ? AND ${isKind('body', 'session-handoff')} ORDER BY seq DESC LIMIT 1`
        )
        .get(runId);
    return row?.seq ?? 0;
}

export function findQuestion(db: Database, runId: string, questionId: string): StreamItem | undefined {
    const row = db
        .query(
            `SELECT * FROM stream_items WHERE run_id = ? AND ${isKind('body', 'question')} AND json_extract(body, '$.questionId') = ?`
        )
        .get(runId, questionId) as ItemRow | null;

    return row ? toItem(row, false) : undefined;
}

/** Whether a question of this chat has its answer. A question that was cancelled or expired has none. */
export function isQuestionAnswered(db: Database, chatId: string, questionId: string): boolean {
    return (
        db
            .query(
                `SELECT 1 FROM runs r JOIN stream_items s ON s.run_id = r.id
                 WHERE r.chat_id = ? AND ${isKind('s.body', 'question')} AND json_extract(s.body, '$.questionId') = ?
                     AND json_extract(s.body, '$.answer') IS NOT NULL LIMIT 1`
            )
            .get(chatId, questionId) !== null
    );
}

/** Unanswered questions that are open or being prepared. */
export function listOpenQuestions(db: Database, runId: string): StreamItem[] {
    return (
        db
            .query(
                `SELECT * FROM stream_items WHERE run_id = ? AND ${isKind('body', 'question')} AND json_extract(body, '$.answer') IS NULL AND (json_extract(body, '$.state') IS NULL OR json_extract(body, '$.state') = 'preparing') ORDER BY seq`
            )
            .all(runId) as ItemRow[]
    ).map(row => toItem(row, false));
}

/** The question a run asked last, whatever became of it. */
export function lastQuestion(db: Database, runId: string): StreamItem | undefined {
    const row = db
        .query(
            `SELECT * FROM stream_items WHERE run_id = ? AND ${isKind('body', 'question')} ORDER BY seq DESC LIMIT 1`
        )
        .get(runId) as ItemRow | null;
    return row ? toItem(row, false) : undefined;
}

/** Answered durable questions whose continuation has not completed. */
export function listPendingQuestionAnswers(db: Database, runId: string): StreamItem[] {
    return (
        db
            .query(
                `SELECT * FROM stream_items WHERE run_id = ? AND ${isKind('body', 'question')} AND json_extract(body, '$.durable') = 1 AND json_extract(body, '$.answer') IS NOT NULL AND coalesce(json_extract(body, '$.delivered'), 0) = 0 AND coalesce(json_extract(body, '$.abandoned'), 0) = 0 ORDER BY seq`
            )
            .all(runId) as ItemRow[]
    ).map(row => toItem(row, false));
}

export function findApproval(db: Database, runId: string, approvalId: string): StreamItem | undefined {
    const row = db
        .query(
            `SELECT * FROM stream_items WHERE run_id = ? AND ${isKind('body', 'approval')} AND json_extract(body, '$.approvalId') = ?`
        )
        .get(runId, approvalId) as ItemRow | null;

    return row ? toItem(row, false) : undefined;
}

/** The approvals of a run whose item still says they wait for the person, which only a crash or a restart leaves behind. */
export function listOpenApprovals(db: Database, runId: string): StreamItem[] {
    return (
        db
            .query(
                `SELECT * FROM stream_items WHERE run_id = ? AND ${isKind('body', 'approval')} AND json_extract(body, '$.state') = 'open' ORDER BY seq`
            )
            .all(runId) as ItemRow[]
    ).map(row => toItem(row, false));
}

/** An existing pending MCP sign-in card in a run for the same server and scope, to avoid duplicates. */
export function findPendingMcpAuth(
    db: Database,
    runId: string,
    serverId: string,
    projectId: string | undefined
): StreamItem | undefined {
    const row = (
        projectId === undefined
            ? db
                  .query(
                      `SELECT * FROM stream_items WHERE run_id = ? AND ${isKind('body', 'mcp_auth')}
                       AND json_extract(body, '$.state') = 'pending'
                       AND json_extract(body, '$.serverId') = ?
                       AND json_extract(body, '$.projectId') IS NULL
                       ORDER BY seq DESC LIMIT 1`
                  )
                  .get(runId, serverId)
            : db
                  .query(
                      `SELECT * FROM stream_items WHERE run_id = ? AND ${isKind('body', 'mcp_auth')}
                       AND json_extract(body, '$.state') = 'pending'
                       AND json_extract(body, '$.serverId') = ?
                       AND json_extract(body, '$.projectId') = ?
                       ORDER BY seq DESC LIMIT 1`
                  )
                  .get(runId, serverId, projectId)
    ) as ItemRow | null;

    return row ? toItem(row, false) : undefined;
}

/** All pending MCP sign-in cards across runs matching a server and scope (Space or Global). */
export function listPendingMcpAuthItems(db: Database, serverId: string, projectId: string | undefined): StreamItem[] {
    const rows = (
        projectId === undefined
            ? db
                  .query(
                      `SELECT * FROM stream_items WHERE ${isKind('body', 'mcp_auth')}
                       AND json_extract(body, '$.state') = 'pending'
                       AND json_extract(body, '$.serverId') = ?
                       AND json_extract(body, '$.projectId') IS NULL
                       ORDER BY seq`
                  )
                  .all(serverId)
            : db
                  .query(
                      `SELECT * FROM stream_items WHERE ${isKind('body', 'mcp_auth')}
                       AND json_extract(body, '$.state') = 'pending'
                       AND json_extract(body, '$.serverId') = ?
                       AND json_extract(body, '$.projectId') = ?
                       ORDER BY seq`
                  )
                  .all(serverId, projectId)
    ) as ItemRow[];

    return rows.map(row => toItem(row, false));
}

/** The tool calls of a run whose item still says they run. */
export function listRunningTools(db: Database, runId: string): StreamItem[] {
    return (
        db
            .query(
                `SELECT * FROM stream_items WHERE run_id = ? AND ${isKind('body', 'tool')} AND json_extract(body, '$.state') = 'running' ORDER BY seq`
            )
            .all(runId) as ItemRow[]
    ).map(row => toItem(row, false));
}

/** Whether a completed call of this tool began after the given time. */
export function hasCompletedToolAfter(db: Database, runId: string, name: string, after: number): boolean {
    return (
        db
            .query(
                `SELECT 1 FROM stream_items WHERE run_id = ? AND at > ? AND ${isKind('body', 'tool')} AND json_extract(body, '$.name') = ? AND json_extract(body, '$.state') = 'done' LIMIT 1`
            )
            .get(runId, after, name) !== null
    );
}

/** The thoughts of a run's stream that are still open (`done: false`), which only a crash leaves behind. */
export function listOpenThoughts(db: Database, runId: string): StreamItem[] {
    return (
        db
            .query(
                `SELECT * FROM stream_items WHERE run_id = ? AND ${isKind('body', 'reasoning')} AND json_extract(body, '$.done') = 0 ORDER BY seq`
            )
            .all(runId) as ItemRow[]
    ).map(row => toItem(row, false));
}

/** Assistant messages a crash left streaming. */
export function listOpenAssistantMessages(db: Database, runId: string): StreamItem[] {
    return (
        db
            .query(
                `SELECT * FROM stream_items WHERE run_id = ? AND ${isKind('body', 'assistant')} AND json_extract(body, '$.done') = 0 ORDER BY seq`
            )
            .all(runId) as ItemRow[]
    ).map(row => toItem(row, false));
}

/** `ref` is the item's rewind point, for a copy of an item that holds one (`copyItems`); every other item gets its point later, if it is the end of a turn. */
export function insertItem(db: Database, item: StreamItem, ref?: string): void {
    db.query('INSERT INTO stream_items (id, run_id, seq, at, body, provider_ref) VALUES (?, ?, ?, ?, ?, ?)').run(
        item.id,
        item.runId,
        item.seq,
        item.at,
        JSON.stringify(item.body),
        ref ?? null
    );
}

/** The number of an item of a run's stream by its id; `undefined` when the run has no such item. */
export function itemSeqOf(db: Database, runId: string, itemId: string): number | undefined {
    const row = db.query('SELECT seq FROM stream_items WHERE run_id = ? AND id = ?').get(runId, itemId) as {
        seq: number;
    } | null;

    return row?.seq;
}

export function latestForkItemId(db: Database, runId: string): string | undefined {
    return db
        .query<{ id: string }, [string]>(
            `SELECT id FROM stream_items WHERE run_id = ? AND provider_ref IS NOT NULL AND ${isKind('body', 'assistant')} ORDER BY seq DESC LIMIT 1`
        )
        .get(runId)?.id;
}

/** The items of a run's stream from the first through `seq`, as they are stored, each with its rewind point when it holds one. */
export function listItemsWithRefs(
    db: Database,
    runId: string,
    throughSeq: number
): { item: StreamItem; ref?: string }[] {
    const rows = db
        .query('SELECT *, provider_ref AS ref FROM stream_items s WHERE s.run_id = ? AND s.seq <= ? ORDER BY s.seq')
        .all(runId, throughSeq) as (ItemRow & { ref: string | null })[];

    return rows.map(row => ({ item: toItem(row, false), ...(row.ref !== null && { ref: row.ref }) }));
}

/** Whether the stream of `runId` holds a message that told its chat the workflow run `workflowRunId` ended (`MessageSource` `workflow`), read in the database without parsing the stream. */
export function hasWorkflowMessage(db: Database, runId: string, workflowRunId: string): boolean {
    return (
        db
            .query(
                `SELECT 1 FROM stream_items WHERE run_id = ? AND ${isKind('body', 'user')} AND json_extract(body, '$.from.kind') = 'workflow' AND json_extract(body, '$.from.runId') = ? LIMIT 1`
            )
            .get(runId, workflowRunId) !== null
    );
}

/**
 * The item a turn that starts at `seq` follows: the last item before it that is neither a note nor the agent's reasoning, with the rewind point it holds (`null` for one that holds none);
 * `undefined` when nothing comes before it, which makes it the first message of the chat.
 */
export function itemBefore(db: Database, runId: string, seq: number): { ref: string | null } | undefined {
    const row = db
        .query(
            "SELECT provider_ref AS ref FROM stream_items WHERE run_id = ? AND seq < ? AND json_extract(body, '$.kind') NOT IN ('note', 'reasoning') ORDER BY seq DESC LIMIT 1"
        )
        .get(runId, seq) as { ref: string | null } | null;

    return row ?? undefined;
}

/** Removes the items of a run's stream from `seq` on. */
export function deleteItemsFrom(db: Database, runId: string, seq: number): void {
    db.query('DELETE FROM stream_items WHERE run_id = ? AND seq >= ?').run(runId, seq);
}

/** The rewind point an item holds: the agent's own id of the message it says, or `undefined` for an item that holds none. */
export function itemRef(db: Database, runId: string, seq: number): string | undefined {
    const row = db
        .query('SELECT provider_ref AS ref FROM stream_items WHERE run_id = ? AND seq = ?')
        .get(runId, seq) as { ref: string | null } | null;

    return row?.ref ?? undefined;
}

export function setItemRef(db: Database, runId: string, seq: number, ref: string): void {
    db.query('UPDATE stream_items SET provider_ref = ? WHERE run_id = ? AND seq = ?').run(ref, runId, seq);
}

/** A new provider session cannot use this session's checkpoints. Returns the items whose action flags need refreshing. */
export function forgetItemRefs(db: Database, runId: string, flagged: boolean): string[] {
    const affected = flagged
        ? db
              .query<{ id: string }, [string]>(`SELECT id FROM (${FLAGGED} WHERE s.run_id = ?) WHERE point OR opens`)
              .all(runId)
        : [];
    db.query('UPDATE stream_items SET provider_ref = NULL WHERE run_id = ? AND provider_ref IS NOT NULL').run(runId);
    return affected.map(row => row.id);
}

/** The number of the last item of a run's stream that is neither a note nor the agent's reasoning, which is where its story stands; 0 when there is none. */
export function lastStorySeq(db: Database, runId: string): number {
    return (
        db
            .query(
                "SELECT COALESCE(MAX(seq), 0) AS seq FROM stream_items WHERE run_id = ? AND json_extract(body, '$.kind') NOT IN ('note', 'reasoning')"
            )
            .get(runId) as { seq: number }
    ).seq;
}

/** Whether the run's stream had the item to change. */
export function updateItemBody(db: Database, runId: string, seq: number, body: StreamItemBody): boolean {
    return (
        db.query('UPDATE stream_items SET body = ? WHERE run_id = ? AND seq = ?').run(JSON.stringify(body), runId, seq)
            .changes > 0
    );
}

export function nextSeq(db: Database, runId: string): number {
    return (
        db.query('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM stream_items WHERE run_id = ?').get(runId) as {
            seq: number;
        }
    ).seq;
}

/** The number of the last `user` item of a run's stream, the message its latest turn answers; 0 when it has none. */
export function lastUserSeq(db: Database, runId: string): number {
    return (
        db
            .query(
                `SELECT COALESCE(MAX(seq), 0) AS seq FROM stream_items WHERE run_id = ? AND ${isKind('body', 'user')}`
            )
            .get(runId) as { seq: number }
    ).seq;
}

/** The last `user` item in a chat at a time, whichever of its runs has it. */
export function lastUserItemOfChat(db: Database, chatId: string, at: number): StreamItem | undefined {
    const row = db
        .query(
            `SELECT s.* FROM stream_items s JOIN runs r ON r.id = s.run_id
             WHERE r.chat_id = ? AND s.at <= ? AND ${isKind('s.body', 'user')} ORDER BY s.at DESC, s.seq DESC LIMIT 1`
        )
        .get(chatId, at) as ItemRow | null;
    return row ? toItem(row, false) : undefined;
}

/** The last `user` item of a run's stream, or `undefined` when it has none. */
export function lastUserItem(db: Database, runId: string): StreamItem | undefined {
    const row = db
        .query(`SELECT * FROM stream_items WHERE run_id = ? AND ${isKind('body', 'user')} ORDER BY seq DESC LIMIT 1`)
        .get(runId) as ItemRow | null;
    return row ? toItem(row, false) : undefined;
}
