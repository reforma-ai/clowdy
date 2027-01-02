import { normalizeAutopilotPolicy } from '@clowdy/protocol';

import { type ActorContext, type ChatOwner, sqlChatOwnerCondition } from '../actor';
import { clean, parseJson, toJson } from './json';
import { deleteRuns } from './runs';
import { recordUsage } from './usage';
import { EMBEDDED_WORKSPACE, embeddedWorkspace } from './workspaces';

import type { Database } from 'bun:sqlite';
import type { AutopilotPolicy, Chat, ChatLastRun, QueuedMessage, Run } from '@clowdy/protocol';
import type { EmbeddedWorkspaceRow } from './workspaces';

interface ChatRow extends EmbeddedWorkspaceRow {
    id: string;
    project_id: string;
    side_chat: number;
    title: string;
    mode: Chat['mode'];
    autopilot_policy: string | null;
    engine: string | null;
    model: string | null;
    effort: string | null;
    fast: number | null;
    orchestrator_run_id: string | null;
    parent_chat_id: string | null;
    delegation_role: string | null;
    workflow_run_id: string | null;
    workflow_call: number | null;
    automation_run_id: string | null;
    automation_step_id: string | null;
    folder_id: string | null;
    workspace_id: string | null;
    source_chat_id: string | null;
    forked_at_seq: number | null;
    archived_at: number | null;
    queue: string | null;
    queue_paused: Chat['queuePaused'] | null;
    last_run: string | null;
    completion: string | null;
    intermediate_reply: string | null;
    run_timing: string | null;
    work_pending: number;
    created_at: number;
    updated_at: number;
}

const toChat = (row: ChatRow): Chat =>
    clean({
        id: row.id,
        projectId: row.project_id,
        sideChat: row.side_chat ? true : null,
        title: row.title,
        mode: row.mode,
        autopilotPolicy: normalizeAutopilotPolicy(parseJson<AutopilotPolicy>(row.autopilot_policy)),
        engine: row.engine,
        model: row.model,
        effort: row.effort,
        fast: row.fast === 1 ? true : null,
        orchestratorRunId: row.orchestrator_run_id,
        parentChatId: row.parent_chat_id,
        delegationRole: parseJson<Chat['delegationRole']>(row.delegation_role),
        workflowRunId: row.workflow_run_id,
        workflowCall: row.workflow_call,
        automationRunId: row.automation_run_id,
        automationStepId: row.automation_step_id,
        folderId: row.folder_id,
        workspace: embeddedWorkspace(row),
        forkedFrom:
            row.source_chat_id !== null && row.forked_at_seq !== null
                ? { chatId: row.source_chat_id, atSeq: row.forked_at_seq }
                : null,
        archivedAt: row.archived_at,
        queue: parseJson<QueuedMessage[]>(row.queue),
        queuePaused: row.queue_paused,
        lastRun: parseJson<ChatLastRun>(row.last_run),
        completion: parseJson<Chat['completion']>(row.completion),
        intermediateReply: parseJson<Chat['intermediateReply']>(row.intermediate_reply),
        runTiming: parseJson<Chat['runTiming']>(row.run_timing),
        workPending: row.work_pending ? true : null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    }) as Chat;

/** A chat read with its worktree (`EMBEDDED_WORKSPACE`), which `toChat` publishes with it; what follows it in a query is the query's own. */
const SELECT_CHAT = `SELECT chats.*, ${EMBEDDED_WORKSPACE} FROM chats LEFT JOIN workspaces w ON w.id = chats.workspace_id`;

export function getChat(db: Database, id: string): Chat | undefined {
    const row = db.query(`${SELECT_CHAT} WHERE chats.id = ?`).get(id) as ChatRow | null;

    return row ? toChat(row) : undefined;
}

export function listChats(db: Database, projectId: string, actor?: ActorContext): Chat[] {
    const owner = actor ? sqlChatOwnerCondition(actor, 'chats') : undefined;
    const where = owner ? `chats.project_id = ? AND ${owner.sql}` : 'chats.project_id = ?';

    return (
        db
            .query(`${SELECT_CHAT} WHERE ${where} ORDER BY chats.created_at, chats.id`)
            .all(projectId, ...(owner?.params ?? [])) as ChatRow[]
    ).map(toChat);
}

/** A stable, bounded page of matching chats in one space. */
export function searchChats(
    db: Database,
    projectId: string,
    query: string,
    taskChatIds: readonly string[] | undefined,
    after: string,
    limit: number,
    actor?: ActorContext
): { chats: Chat[]; nextAfter?: string } {
    const ownerClause = actor
        ? actor.owner
            ? ' AND chats.owner_backend_id IS NULL AND chats.owner_user_id IS NULL'
            : actor.backendId && actor.userId
              ? ' AND chats.owner_backend_id = ?4 AND chats.owner_user_id = ?5 AND chats.owner_space_id IS ?6'
              : ' AND 0'
        : '';
    const extraParams =
        actor && !actor.owner && actor.backendId && actor.userId
            ? [actor.backendId, actor.userId, actor.spaceId ?? null]
            : [];
    // SQLite's lower() only folds ASCII. Check a bounded window in JavaScript so other scripts work too.
    const rows = db
        .query(`${SELECT_CHAT}
        WHERE chats.project_id = ?1 AND chats.archived_at IS NULL AND chats.id > ?2${ownerClause}
          AND (?3 IS NULL OR chats.id IN (SELECT value FROM json_each(?3)))
        ORDER BY chats.id LIMIT 201`)
        .all(projectId, after, taskChatIds ? JSON.stringify(taskChatIds) : null, ...extraParams) as ChatRow[];
    const chats: Chat[] = [];
    const needle = query.toLowerCase();
    let examined = 0;
    while (examined < Math.min(rows.length, 200) && chats.length < limit) {
        const row = rows[examined++];
        if (row.title.toLowerCase().includes(needle)) chats.push(toChat(row));
    }
    return { chats, ...(examined < rows.length && { nextAfter: rows[examined - 1].id }) };
}

/**
 * A chat's folder, worktree and fork are set when made; its parent changes only through `detachChat`, so an update leaves them alone: a stale copy
 * of a chat cannot bring back a folder `clearChatFolders` took away (`setForkPoint` moves where a fork's history ends). The run a worker belongs to
 * and its call are set when made and nothing changes them.
 */
export function upsertChat(db: Database, chat: Chat, owner?: ChatOwner): void {
    const isNew = !db.query('SELECT 1 FROM chats WHERE id = ?').get(chat.id);

    db.query(`
        INSERT INTO chats (id, project_id, side_chat, title, mode, autopilot_policy, engine, model, effort, fast, orchestrator_run_id, parent_chat_id, delegation_role, workflow_run_id, workflow_call, automation_run_id, automation_step_id, folder_id, workspace_id, source_chat_id, forked_at_seq,
            archived_at, queue, queue_paused, created_at, updated_at, owner_backend_id, owner_user_id, owner_space_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET title = excluded.title, mode = excluded.mode, autopilot_policy = excluded.autopilot_policy, engine = excluded.engine, model = excluded.model, effort = excluded.effort, fast = excluded.fast,
            orchestrator_run_id = excluded.orchestrator_run_id, delegation_role = COALESCE(excluded.delegation_role, chats.delegation_role), archived_at = excluded.archived_at, queue = excluded.queue, queue_paused = excluded.queue_paused,
            updated_at = excluded.updated_at
    `).run(
        chat.id,
        chat.projectId,
        chat.sideChat ? 1 : 0,
        chat.title,
        chat.mode,
        chat.autopilotPolicy ? toJson(chat.autopilotPolicy) : null,
        chat.engine ?? null,
        chat.model ?? null,
        chat.effort ?? null,
        chat.fast ? 1 : null,
        chat.orchestratorRunId ?? null,
        chat.parentChatId ?? null,
        chat.delegationRole ? toJson(chat.delegationRole) : null,
        chat.workflowRunId ?? null,
        chat.workflowCall ?? null,
        chat.automationRunId ?? null,
        chat.automationStepId ?? null,
        chat.folderId ?? null,
        chat.workspace?.id ?? null,
        chat.forkedFrom?.chatId ?? null,
        chat.forkedFrom?.atSeq ?? null,
        chat.archivedAt ?? null,
        chat.queue?.length ? toJson(chat.queue) : null,
        chat.queuePaused ?? null,
        chat.createdAt,
        chat.updatedAt,
        owner?.backendId ?? null,
        owner?.userId ?? null,
        owner?.spaceId ?? null
    );

    if (isNew) {
        const isStartedByAgent = chat.workflowRunId !== undefined || Boolean(chat.parentChatId);
        recordUsage(db, {
            projectId: chat.projectId,
            at: chat.createdAt,
            chats: 1,
            ...(isStartedByAgent && { threads: 1 }),
        });
    }
}

/** Writes the chat's place without letting a stale ordinary chat save change it back. */
export function setChatPlace(db: Database, chatId: string, folderId: string, workspaceId?: string): void {
    db.query('UPDATE chats SET folder_id = ?, workspace_id = ?, last_run = NULL WHERE id = ?').run(
        folderId,
        workspaceId ?? null,
        chatId
    );
}

/** Clears the parent without allowing stale chat saves to restore it. */
export function detachChat(db: Database, chatId: string): void {
    db.query('UPDATE chats SET parent_chat_id = NULL WHERE id = ?').run(chatId);
}

/** Records which automation run (and optionally step) currently own this chat. */
export function setChatAutomation(db: Database, chatId: string, runId: string, stepId?: string): void {
    db.query('UPDATE chats SET automation_run_id = ?, automation_step_id = ? WHERE id = ?').run(
        runId,
        stepId ?? null,
        chatId
    );
}

/** Clears the side-chat flag without allowing stale chat saves to restore it. */
export function clearSideChat(db: Database, chatId: string): void {
    db.query('UPDATE chats SET side_chat = 0 WHERE id = ?').run(chatId);
}

/** What the chat's latest turn changed, kept separately from ordinary chat saves. */
export function getChatLastRun(db: Database, chatId: string): ChatLastRun | undefined {
    const row = db.query('SELECT last_run FROM chats WHERE id = ?').get(chatId) as { last_run: string | null } | null;

    return row ? parseJson<ChatLastRun>(row.last_run) : undefined;
}

/** Keeps what a chat's latest turn changed, or forgets it (`undefined`): the chat's `updated_at` stays as it was, since the chat did not change for anyone who orders by it. */
export function setChatLastRun(db: Database, chatId: string, lastRun: ChatLastRun | undefined): void {
    db.query('UPDATE chats SET last_run = ? WHERE id = ?').run(toJson(lastRun), chatId);
}

/** Moves where a fork's inherited history ends (`forkedFrom.atSeq`), for an edit that cut into it: an update leaves the relation alone, so this is its one writer. */
export function setForkPoint(db: Database, chatId: string, atSeq: number): void {
    db.query('UPDATE chats SET forked_at_seq = ? WHERE id = ? AND source_chat_id IS NOT NULL').run(atSeq, chatId);
}

/**
 * Takes the folder off every chat of the project that chose one outside `folderIds` (a folder the project no longer has), and its worktree with it (a worktree
 * is a checkout of that folder, and a chat that works in one has the folder it was made for), and returns those chats as they are now. The worktree stays on disk.
 */
export function clearChatFolders(
    db: Database,
    projectId: string,
    folderIds: readonly string[],
    resetChatIds: readonly string[] = []
): Chat[] {
    const rows = db
        .query(`
        UPDATE chats SET folder_id = NULL, workspace_id = NULL
        WHERE project_id = ? AND (
            (folder_id IS NOT NULL AND folder_id NOT IN (SELECT value FROM json_each(?)))
            OR id IN (SELECT value FROM json_each(?))
        )
        RETURNING *
    `)
        .all(projectId, JSON.stringify(folderIds), JSON.stringify(resetChatIds)) as ChatRow[];

    return rows.map(toChat);
}

/** How many chats work in each folder by choice, by folder id (an id belongs to one project); a folder none chose is not there. */
export function chatCountsByFolder(db: Database, actor?: ActorContext): Map<string, number> {
    const owner = actor ? sqlChatOwnerCondition(actor, 'chats') : undefined;
    const where = owner ? `WHERE folder_id IS NOT NULL AND ${owner.sql}` : 'WHERE folder_id IS NOT NULL';
    const rows = db
        .query(`SELECT folder_id AS folderId, COUNT(*) AS chats FROM chats ${where} GROUP BY folder_id`)
        .all(...(owner?.params ?? [])) as { folderId: string; chats: number }[];

    return new Map(rows.map(row => [row.folderId, row.chats]));
}

/** The threads a chat started, oldest first: its direct children, not theirs. */
export function listChildChats(db: Database, chatId: string): Chat[] {
    return (
        db
            .query(`${SELECT_CHAT} WHERE chats.parent_chat_id = ? ORDER BY chats.created_at, chats.id`)
            .all(chatId) as ChatRow[]
    ).map(toChat);
}

/**
 * Every chat below `chatId`, threads of threads included, each with its depth below it (1 is a thread of that chat, 2 a thread of one of those).
 * Shallower chats come first, so a parent always comes before its threads.
 */
export function listChatDescendants(db: Database, chatId: string): { chat: Chat; depth: number }[] {
    const rows = db
        .query(`
        WITH RECURSIVE tree(id, depth) AS (
            SELECT id, 1 FROM chats WHERE parent_chat_id = ?
            UNION ALL
            SELECT c.id, tree.depth + 1 FROM chats c JOIN tree ON c.parent_chat_id = tree.id
        )
        SELECT chats.*, ${EMBEDDED_WORKSPACE}, tree.depth AS tree_depth FROM tree JOIN chats ON chats.id = tree.id LEFT JOIN workspaces w ON w.id = chats.workspace_id
        ORDER BY tree.depth, chats.created_at, chats.id
    `)
        .all(chatId) as (ChatRow & { tree_depth: number })[];

    return rows.map(({ tree_depth: depth, ...row }) => ({ chat: toChat(row), depth }));
}

/** The chat's runs: its orchestrator and everything below it. A thread's runs are its own chat's, not its parent's. */
export function runsOfChat(db: Database, chatId: string): { id: string; status: Run['status'] }[] {
    return db
        .query(`
        SELECT id, status FROM runs
        WHERE chat_id = ?1 OR root_run_id IN (SELECT id FROM runs WHERE chat_id = ?1)
        ORDER BY created_at, id
    `)
        .all(chatId) as { id: string; status: Run['status'] }[];
}

/**
 * Deletes the chat and its runs, its sub-agents' runs too. Streams and run-task links go with the runs, and chat-task links with the chat.
 * The runs go in one statement, which SQLite checks at its end, so parents and children may go together. The chat's threads are not touched.
 */
export function deleteChatAndRuns(db: Database, chatId: string): void {
    deleteRuns(
        db,
        runsOfChat(db, chatId).map(run => run.id)
    );
    db.query('DELETE FROM chats WHERE id = ?').run(chatId);
}

/** Chats whose queue holds messages, for the start of the daemon: an orchestrator that came to rest just before a crash still owes them a turn. */
export function chatIdsWithQueue(db: Database): string[] {
    return (
        db.query('SELECT id FROM chats WHERE queue IS NOT NULL ORDER BY updated_at, id').all() as { id: string }[]
    ).map(row => row.id);
}
