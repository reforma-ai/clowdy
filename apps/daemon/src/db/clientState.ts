import {
    applyWorktreeNames,
    chatIdFromComposerDraftKey,
    chatIdFromReadTargetKey,
    isValidComposerDraftKey,
    MAX_WORKTREE_NAMES_BYTES,
    newChatAnnotationDraftKey,
    QUESTION_ANSWERED_REASON,
    questionIdFromComposerDraftKey,
    syncedComposerDocHasContent,
    syncedComposerDocText,
} from '@clowdy/protocol';

import {
    type ActorContext,
    actorChatOwner,
    actorKey,
    assertProjectAccess,
    chatOwnerOfActorKey,
    LOCAL_OWNER_ACTOR,
    sqlChatOwnerCondition,
} from '../actor';
import { requireChat } from '../domain/chats';
import { requireProject } from '../domain/projects';
import { conflict, invalid, notFound } from '../errors';
import { isQuestionAnswered } from './items';
import { parseJson } from './json';

import type { Database } from 'bun:sqlite';
import type {
    ActivityComposerDraft,
    ActivityNewChatDraft,
    Attachment,
    ChatReadState,
    ChatReadUpdate,
    ChatWorkspaceChoice,
    ProjectId,
    ProjectUiOrder,
    ProjectUiOrderInput,
    SyncedComposerDoc,
    SyncedComposerDraft,
    SyncedComposerDraftInput,
    SyncedDraftFile,
    SyncedNewChatDraft,
    SyncedNewChatDraftInput,
    SyncedReplyMessage,
    WorktreeName,
    WorktreeNamesDocument,
    WorktreeNamesUpdate,
} from '@clowdy/protocol';
import type { Store } from '../store';

const SAFE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const ACTIVITY_DRAFT_TITLE_LENGTH = 60;

interface ComposerDraftRow {
    project_id: string;
    chat_id: string;
    draft_key: string;
    doc: string;
    files: string;
    reply: string | null;
    revision: number;
    updated_at: number;
}

interface NewChatDraftRow {
    project_id: string;
    draft_id: string;
    folder_id: string | null;
    workspace: string | null;
    doc: string;
    files: string;
    attachments: string;
    reply: string | null;
    engine: string | null;
    model: string | null;
    effort: string | null;
    fast: number | null;
    task_id: string | null;
    revision: number;
    updated_at: number;
}

interface ProjectUiOrderRow {
    worktree_order: string;
    worktree_creations: string;
    worktree_moves: string;
    chat_order: string;
    revision: number;
    updated_at: number;
}

function visibleProjectSql(actor: ActorContext, column: string): { sql: string; params: string[]; empty: boolean } {
    if (actor.owner) return { sql: '', params: [], empty: false };
    if (!actor.backendId || !actor.userId) return { sql: ' AND 0', params: [], empty: true };
    const ids = [...(actor.visibleProjectIds ?? [])];
    if (ids.length === 0) return { sql: ' AND 0', params: [], empty: true };
    return {
        sql: ` AND ${column} IN (${ids.map(() => '?').join(', ')})`,
        params: ids,
        empty: false,
    };
}

function toSyncedComposerDraft(row: ComposerDraftRow): SyncedComposerDraft {
    const reply = parseJson<SyncedReplyMessage>(row.reply);
    return {
        key: row.draft_key,
        projectId: row.project_id,
        chatId: row.chat_id,
        doc: JSON.parse(row.doc) as SyncedComposerDoc,
        files: JSON.parse(row.files) as SyncedDraftFile[],
        ...(reply !== undefined && { reply }),
        revision: row.revision,
        updatedAt: row.updated_at,
    };
}

function toSyncedNewChatDraft(row: NewChatDraftRow): SyncedNewChatDraft {
    const reply = parseJson<SyncedReplyMessage>(row.reply);
    return {
        id: row.draft_id,
        projectId: row.project_id,
        folderId: row.folder_id,
        workspace: parseJson<ChatWorkspaceChoice>(row.workspace) ?? null,
        doc: JSON.parse(row.doc) as SyncedComposerDoc,
        files: JSON.parse(row.files) as SyncedDraftFile[],
        attachments: JSON.parse(row.attachments) as Attachment[],
        ...(reply !== undefined && { reply }),
        ...(row.engine !== null && { engine: row.engine }),
        ...(row.model !== null && { model: row.model }),
        ...(row.effort !== null && { effort: row.effort }),
        ...(row.fast !== null && { fast: row.fast === 1 }),
        ...(row.task_id !== null && { taskId: row.task_id }),
        revision: row.revision,
        updatedAt: row.updated_at,
    };
}

function toProjectUiOrder(row: ProjectUiOrderRow): ProjectUiOrder {
    return {
        worktreeOrder: JSON.parse(row.worktree_order) as string[],
        worktreeCreations: JSON.parse(row.worktree_creations) as ProjectUiOrder['worktreeCreations'],
        worktreeMoves: JSON.parse(row.worktree_moves) as string[],
        chatOrder: JSON.parse(row.chat_order) as string[],
        revision: row.revision,
        updatedAt: row.updated_at,
    };
}

function draftTitleFromDoc(doc: SyncedComposerDoc): string {
    const firstLine = syncedComposerDocText(doc)
        .split('\n')
        .map(line => line.trim())
        .find(Boolean);
    if (!firstLine) return '';
    return firstLine.length > ACTIVITY_DRAFT_TITLE_LENGTH
        ? `${firstLine.slice(0, ACTIVITY_DRAFT_TITLE_LENGTH - 1)}…`
        : firstLine;
}

/* ----------------------------- Chat read state ---------------------------- */

/** Per-actor read state for one project, or `undefined` when nothing has been persisted yet. */
export function getProjectChatReadState(
    db: Database,
    projectId: string,
    actor: ActorContext = LOCAL_OWNER_ACTOR
): ChatReadState | undefined {
    const key = actorKey(actor);
    const meta = db
        .query('SELECT since FROM chat_read_meta WHERE project_id = ? AND actor_key = ?')
        .get(projectId, key) as { since: number } | null;

    const chatOwner = sqlChatOwnerCondition(actor, 'c');
    const seenRows = db
        .query(`
            SELECT s.target_key, s.generation_id
            FROM chat_read_state s
            JOIN chats c ON c.id = s.chat_id
            WHERE s.project_id = ? AND s.actor_key = ? AND ${chatOwner.sql}
            ORDER BY s.target_key
        `)
        .all(projectId, key, ...chatOwner.params) as Array<{ target_key: string; generation_id: string }>;

    if (!meta && seenRows.length === 0) return undefined;

    const seen: Record<string, string> = {};
    for (const row of seenRows) {
        seen[row.target_key] = row.generation_id;
    }

    return {
        ...(meta && { since: meta.since }),
        seen,
    };
}

/** Per-actor chat read states across every accessible project, keyed by `ProjectId`. */
export function listActorChatReadStates(
    db: Database,
    actor: ActorContext = LOCAL_OWNER_ACTOR
): Record<ProjectId, ChatReadState> {
    const filter = visibleProjectSql(actor, 'project_id');
    if (filter.empty) return {};

    const key = actorKey(actor);
    const result: Record<ProjectId, ChatReadState> = {};

    const metaRows = db
        .query(`SELECT project_id, since FROM chat_read_meta WHERE actor_key = ?${filter.sql}`)
        .all(key, ...filter.params) as Array<{ project_id: string; since: number }>;

    for (const row of metaRows) {
        result[row.project_id] = { since: row.since, seen: {} };
    }

    const chatOwner = sqlChatOwnerCondition(actor, 'c');
    const stateFilter = visibleProjectSql(actor, 's.project_id');
    const seenRows = db
        .query(`
            SELECT s.project_id, s.target_key, s.generation_id
            FROM chat_read_state s
            JOIN chats c ON c.id = s.chat_id
            WHERE s.actor_key = ? AND ${chatOwner.sql}${stateFilter.sql}
            ORDER BY s.project_id, s.target_key
        `)
        .all(key, ...chatOwner.params, ...stateFilter.params) as Array<{
        project_id: string;
        target_key: string;
        generation_id: string;
    }>;

    for (const row of seenRows) {
        const entry = (result[row.project_id] ??= { seen: {} });
        entry.seen[row.target_key] = row.generation_id;
    }

    return result;
}

/**
 * Merges `seedSince` (only when no baseline row exists yet), explicit `since`, and `seen` generation entries
 * for `(projectId, actor)` and emits a coalesced `owner_scoped = 1` `chatRead.upserted` event carrying the full
 * project read state.
 */
export function upsertChatReadState(
    store: Store,
    projectId: string,
    input: ChatReadUpdate,
    actor: ActorContext = LOCAL_OWNER_ACTOR,
    now = Date.now()
): ChatReadState {
    return store.tx(() => {
        assertProjectAccess(actor, projectId);
        requireProject(store, projectId);

        const validatedSeen: Array<{ targetKey: string; chatId: string; generationId: string }> = [];
        for (const [targetKey, generationId] of Object.entries(input.seen ?? {})) {
            const chatId = chatIdFromReadTargetKey(targetKey);
            if (!chatId) throw invalid(`Invalid chat read target key: ${targetKey}`);
            const chat = requireChat(store, chatId, actor);
            if (chat.projectId !== projectId) throw notFound('Chat', chatId);
            validatedSeen.push({ targetKey, chatId, generationId });
        }

        const key = actorKey(actor);
        let changed = false;

        if (input.seedSince !== undefined) {
            const { changes } = store.db
                .query(
                    'INSERT OR IGNORE INTO chat_read_meta (project_id, actor_key, since, updated_at) VALUES (?, ?, ?, ?)'
                )
                .run(projectId, key, input.seedSince, now);
            if (changes > 0) changed = true;
        }

        if (input.since !== undefined) {
            store.db
                .query(`
                    INSERT INTO chat_read_meta (project_id, actor_key, since, updated_at) VALUES (?, ?, ?, ?)
                    ON CONFLICT(project_id, actor_key) DO UPDATE SET
                        since = excluded.since,
                        updated_at = excluded.updated_at
                `)
                .run(projectId, key, input.since, now);
            changed = true;
        }

        if (validatedSeen.length > 0) {
            const upsertSeen = store.db.query(`
                INSERT INTO chat_read_state (project_id, chat_id, actor_key, target_key, generation_id, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(actor_key, target_key) DO UPDATE SET
                    project_id = excluded.project_id,
                    chat_id = excluded.chat_id,
                    generation_id = excluded.generation_id,
                    updated_at = excluded.updated_at
            `);
            for (const entry of validatedSeen) {
                upsertSeen.run(projectId, entry.chatId, key, entry.targetKey, entry.generationId, now);
            }
            changed = true;
        }

        const readState = getProjectChatReadState(store.db, projectId, actor) ?? { seen: {} };
        if (changed) {
            store.emit(
                projectId,
                { type: 'chatRead.upserted', readState },
                `chatRead:${projectId}:${key}`,
                actorChatOwner(actor),
                true
            );
        }

        return readState;
    });
}

/* ----------------------------- Composer drafts ---------------------------- */

export function listProjectComposerDrafts(
    db: Database,
    projectId: string,
    actor: ActorContext = LOCAL_OWNER_ACTOR
): SyncedComposerDraft[] {
    const chatOwner = sqlChatOwnerCondition(actor, 'c');
    const rows = db
        .query(`
            SELECT d.project_id, d.chat_id, d.draft_key, d.doc, d.files, d.reply, d.revision, d.updated_at
            FROM composer_drafts d
            JOIN chats c ON c.id = d.chat_id
            WHERE d.project_id = ? AND d.actor_key = ? AND ${chatOwner.sql}
            ORDER BY d.updated_at DESC, d.draft_key
        `)
        .all(projectId, actorKey(actor), ...chatOwner.params) as ComposerDraftRow[];

    return rows.map(toSyncedComposerDraft);
}

/** Lightweight indicators for non-empty per-actor composer and `ask_user` drafts on unarchived visible chats. */
export function listActorActivityComposerDrafts(
    db: Database,
    actor: ActorContext = LOCAL_OWNER_ACTOR
): ActivityComposerDraft[] {
    const filter = visibleProjectSql(actor, 'd.project_id');
    if (filter.empty) return [];

    const chatOwner = sqlChatOwnerCondition(actor, 'c');
    const rows = db
        .query(`
            SELECT d.project_id, d.chat_id, d.draft_key, d.doc, d.files, d.reply, d.revision, d.updated_at
            FROM composer_drafts d
            JOIN chats c ON c.id = d.chat_id
            WHERE d.actor_key = ? AND c.archived_at IS NULL AND ${chatOwner.sql}${filter.sql}
            ORDER BY d.updated_at DESC, d.draft_key
        `)
        .all(actorKey(actor), ...chatOwner.params, ...filter.params) as ComposerDraftRow[];

    const result: ActivityComposerDraft[] = [];
    for (const row of rows) {
        const draft = toSyncedComposerDraft(row);
        if (syncedComposerDocHasContent(draft.doc) || draft.files.length > 0 || draft.reply !== undefined) {
            result.push({
                projectId: draft.projectId,
                chatId: draft.chatId,
                key: draft.key,
                updatedAt: draft.updatedAt,
            });
        }
    }
    return result;
}

export function upsertComposerDraft(
    store: Store,
    projectId: string,
    draftKey: string,
    input: SyncedComposerDraftInput,
    actor: ActorContext = LOCAL_OWNER_ACTOR,
    now = Date.now()
): SyncedComposerDraft {
    return store.tx(() => {
        assertProjectAccess(actor, projectId);
        requireProject(store, projectId);

        if (!isValidComposerDraftKey(draftKey, input.chatId)) {
            throw invalid('Invalid composer draft key');
        }

        const chat = requireChat(store, input.chatId, actor);
        if (chat.projectId !== projectId) throw notFound('Chat', input.chatId);

        // A client that was away when the question was answered still holds its copy and would bring the draft back.
        const questionId = questionIdFromComposerDraftKey(draftKey);
        if (questionId && isQuestionAnswered(store.db, input.chatId, questionId)) {
            throw conflict('This question has already been answered', { reason: QUESTION_ANSWERED_REASON });
        }

        const key = actorKey(actor);
        const { revision } = store.db
            .query(`
                INSERT INTO composer_drafts (
                    project_id, chat_id, actor_key, draft_key, doc, files, reply, revision, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
                ON CONFLICT(actor_key, draft_key) DO UPDATE SET
                    project_id = excluded.project_id,
                    chat_id = excluded.chat_id,
                    doc = excluded.doc,
                    files = excluded.files,
                    reply = excluded.reply,
                    revision = composer_drafts.revision + 1,
                    updated_at = excluded.updated_at
                RETURNING revision
            `)
            .get(
                projectId,
                input.chatId,
                key,
                draftKey,
                JSON.stringify(input.doc),
                JSON.stringify(input.files),
                input.reply !== undefined ? JSON.stringify(input.reply) : null,
                now
            ) as { revision: number };

        const draft: SyncedComposerDraft = {
            key: draftKey,
            projectId,
            chatId: input.chatId,
            doc: input.doc,
            files: input.files,
            ...(input.reply !== undefined && { reply: input.reply }),
            revision,
            updatedAt: now,
        };

        store.emit(
            projectId,
            { type: 'composerDraft.upserted', draft },
            `composerDraft:${projectId}:${key}:${draftKey}`,
            actorChatOwner(actor),
            true
        );

        return draft;
    });
}

export function deleteComposerDraft(
    store: Store,
    projectId: string,
    draftKey: string,
    actor: ActorContext = LOCAL_OWNER_ACTOR
): { ok: true; deleted: boolean } {
    return store.tx(() => {
        assertProjectAccess(actor, projectId);
        requireProject(store, projectId);

        const chatId = chatIdFromComposerDraftKey(draftKey);
        if (!chatId) {
            throw invalid('Invalid composer draft key');
        }

        const chat = requireChat(store, chatId, actor);
        if (chat.projectId !== projectId) throw notFound('Chat', chatId);

        const key = actorKey(actor);
        const { changes } = store.db
            .query('DELETE FROM composer_drafts WHERE project_id = ? AND actor_key = ? AND draft_key = ?')
            .run(projectId, key, draftKey);

        if (changes > 0) {
            store.emit(
                projectId,
                { type: 'composerDraft.deleted', chatId, key: draftKey },
                undefined,
                actorChatOwner(actor),
                true
            );
        }

        return { ok: true, deleted: changes > 0 };
    });
}

/** Deletes what anyone kept for a question that has just been answered: its answers, by sub-question, and its note. Runs in the transaction of the answer. */
export function deleteQuestionDrafts(store: Store, chatId: string, questionId: string): void {
    const base = `question:${chatId}:${questionId}`;
    const rows = store.db
        .query(`
            DELETE FROM composer_drafts
            WHERE chat_id = ? AND instr(draft_key || ':', ?) = 1
            RETURNING project_id, actor_key, draft_key
        `)
        .all(chatId, `${base}:`) as Array<{ project_id: string; actor_key: string; draft_key: string }>;

    for (const row of rows) {
        store.emit(
            row.project_id,
            { type: 'composerDraft.deleted', chatId, key: row.draft_key },
            undefined,
            chatOwnerOfActorKey(row.actor_key),
            true
        );
    }
}

/* ----------------------------- New-chat drafts ---------------------------- */

export function listProjectNewChatDrafts(
    db: Database,
    projectId: string,
    actor: ActorContext = LOCAL_OWNER_ACTOR
): SyncedNewChatDraft[] {
    const rows = db
        .query(`
            SELECT project_id, draft_id, folder_id, workspace, doc, files, attachments, reply,
                   engine, model, effort, fast, task_id, revision, updated_at
            FROM new_chat_drafts
            WHERE project_id = ? AND actor_key = ?
              AND NOT EXISTS (
                  SELECT 1 FROM annotation_draft_bindings b
                  WHERE b.project_id = new_chat_drafts.project_id
                    AND b.draft_id = '@new-chat:' || new_chat_drafts.project_id || ':' || new_chat_drafts.draft_id
              )
            ORDER BY updated_at DESC, draft_id
        `)
        .all(projectId, actorKey(actor)) as NewChatDraftRow[];

    return rows.map(toSyncedNewChatDraft);
}

/** Lightweight indicators for per-actor synced new-chat drafts across every accessible project. */
export function listActorActivityNewChatDrafts(
    db: Database,
    actor: ActorContext = LOCAL_OWNER_ACTOR
): ActivityNewChatDraft[] {
    const filter = visibleProjectSql(actor, 'project_id');
    if (filter.empty) return [];

    const rows = db
        .query(`
            SELECT project_id, draft_id, folder_id, workspace, doc, files, attachments, reply,
                   engine, model, effort, fast, task_id, revision, updated_at
            FROM new_chat_drafts
            WHERE actor_key = ?${filter.sql}
              AND NOT EXISTS (
                  SELECT 1 FROM annotation_draft_bindings b
                  WHERE b.project_id = new_chat_drafts.project_id
                    AND b.draft_id = '@new-chat:' || new_chat_drafts.project_id || ':' || new_chat_drafts.draft_id
              )
            ORDER BY updated_at DESC, draft_id
        `)
        .all(actorKey(actor), ...filter.params) as NewChatDraftRow[];

    return rows.map(row => {
        const draft = toSyncedNewChatDraft(row);
        const hasContent =
            syncedComposerDocHasContent(draft.doc) ||
            draft.files.length > 0 ||
            draft.attachments.length > 0 ||
            draft.reply !== undefined;
        return {
            id: draft.id,
            projectId: draft.projectId,
            title: draftTitleFromDoc(draft.doc),
            hasContent,
            updatedAt: draft.updatedAt,
        };
    });
}

export function upsertNewChatDraft(
    store: Store,
    projectId: string,
    draftId: string,
    input: SyncedNewChatDraftInput,
    actor: ActorContext = LOCAL_OWNER_ACTOR,
    now = Date.now()
): SyncedNewChatDraft {
    return store.tx(() => {
        assertProjectAccess(actor, projectId);
        requireProject(store, projectId);

        if (!SAFE_ID.test(draftId)) throw invalid('Invalid new-chat draft id');

        const binding = store.db
            .query('SELECT chat_id FROM annotation_draft_bindings WHERE project_id = ? AND draft_id = ?')
            .get(projectId, newChatAnnotationDraftKey(projectId, draftId)) as { chat_id: string } | null;
        if (binding) {
            throw conflict(binding.chat_id ? 'This draft already belongs to a chat' : 'This draft was discarded');
        }

        const key = actorKey(actor);
        const { revision } = store.db
            .query(`
                INSERT INTO new_chat_drafts (
                    project_id, actor_key, draft_id, folder_id, workspace, doc, files, attachments, reply,
                    engine, model, effort, fast, task_id, revision, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                ON CONFLICT(project_id, actor_key, draft_id) DO UPDATE SET
                    folder_id = excluded.folder_id,
                    workspace = excluded.workspace,
                    doc = excluded.doc,
                    files = excluded.files,
                    attachments = excluded.attachments,
                    reply = excluded.reply,
                    engine = excluded.engine,
                    model = excluded.model,
                    effort = excluded.effort,
                    fast = excluded.fast,
                    task_id = excluded.task_id,
                    revision = new_chat_drafts.revision + 1,
                    updated_at = excluded.updated_at
                RETURNING revision
            `)
            .get(
                projectId,
                key,
                draftId,
                input.folderId,
                input.workspace !== null ? JSON.stringify(input.workspace) : null,
                JSON.stringify(input.doc),
                JSON.stringify(input.files),
                JSON.stringify(input.attachments),
                input.reply !== undefined ? JSON.stringify(input.reply) : null,
                input.engine ?? null,
                input.model ?? null,
                input.effort ?? null,
                input.fast === undefined ? null : input.fast ? 1 : 0,
                input.taskId ?? null,
                now
            ) as { revision: number };

        const draft: SyncedNewChatDraft = {
            id: draftId,
            projectId,
            folderId: input.folderId,
            workspace: input.workspace,
            doc: input.doc,
            files: input.files,
            attachments: input.attachments,
            ...(input.reply !== undefined && { reply: input.reply }),
            ...(input.engine !== undefined && { engine: input.engine }),
            ...(input.model !== undefined && { model: input.model }),
            ...(input.effort !== undefined && { effort: input.effort }),
            ...(input.fast !== undefined && { fast: input.fast }),
            ...(input.taskId !== undefined && { taskId: input.taskId }),
            revision,
            updatedAt: now,
        };

        store.emit(
            projectId,
            { type: 'newChatDraft.upserted', draft },
            `newChatDraft:${projectId}:${key}:${draftId}`,
            actorChatOwner(actor),
            true
        );

        return draft;
    });
}

export function deleteNewChatDraft(
    store: Store,
    projectId: string,
    draftId: string,
    actor: ActorContext = LOCAL_OWNER_ACTOR
): { ok: true; deleted: boolean } {
    return store.tx(() => {
        assertProjectAccess(actor, projectId);
        requireProject(store, projectId);

        if (!SAFE_ID.test(draftId)) throw invalid('Invalid new-chat draft id');

        const key = actorKey(actor);
        const { changes } = store.db
            .query('DELETE FROM new_chat_drafts WHERE project_id = ? AND actor_key = ? AND draft_id = ?')
            .run(projectId, key, draftId);

        if (changes > 0) {
            store.emit(projectId, { type: 'newChatDraft.deleted', draftId }, undefined, actorChatOwner(actor), true);
        }

        return { ok: true, deleted: changes > 0 };
    });
}

/* ---------------------------- Project UI order ---------------------------- */

export function getProjectUiOrder(
    db: Database,
    projectId: string,
    actor: ActorContext = LOCAL_OWNER_ACTOR
): ProjectUiOrder | undefined {
    const row = db
        .query(`
            SELECT worktree_order, worktree_creations, worktree_moves, chat_order, revision, updated_at
            FROM project_ui_order
            WHERE project_id = ? AND actor_key = ?
        `)
        .get(projectId, actorKey(actor)) as ProjectUiOrderRow | null;

    return row ? toProjectUiOrder(row) : undefined;
}

export function upsertProjectUiOrder(
    store: Store,
    projectId: string,
    input: ProjectUiOrderInput,
    actor: ActorContext = LOCAL_OWNER_ACTOR,
    now = Date.now()
): ProjectUiOrder {
    return store.tx(() => {
        assertProjectAccess(actor, projectId);
        requireProject(store, projectId);

        const key = actorKey(actor);
        const { revision } = store.db
            .query(`
                INSERT INTO project_ui_order (
                    project_id, actor_key, worktree_order, worktree_creations, worktree_moves, chat_order,
                    revision, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, 1, ?)
                ON CONFLICT(project_id, actor_key) DO UPDATE SET
                    worktree_order = excluded.worktree_order,
                    worktree_creations = excluded.worktree_creations,
                    worktree_moves = excluded.worktree_moves,
                    chat_order = excluded.chat_order,
                    revision = project_ui_order.revision + 1,
                    updated_at = excluded.updated_at
                RETURNING revision
            `)
            .get(
                projectId,
                key,
                JSON.stringify(input.worktreeOrder),
                JSON.stringify(input.worktreeCreations),
                JSON.stringify(input.worktreeMoves),
                JSON.stringify(input.chatOrder),
                now
            ) as { revision: number };

        const uiOrder: ProjectUiOrder = {
            worktreeOrder: input.worktreeOrder,
            worktreeCreations: input.worktreeCreations,
            worktreeMoves: input.worktreeMoves,
            chatOrder: input.chatOrder,
            revision,
            updatedAt: now,
        };

        store.emit(
            projectId,
            { type: 'projectOrder.upserted', uiOrder },
            `projectOrder:${projectId}:${key}`,
            actorChatOwner(actor),
            true
        );

        return uiOrder;
    });
}

export function getWorktreeNames(db: Database, projectId: string, actor: ActorContext): WorktreeNamesDocument {
    const row = db
        .query<{ names: string; revision: number }, [string, string]>(
            'SELECT names, revision FROM project_worktree_names WHERE project_id = ? AND actor_key = ?'
        )
        .get(projectId, actorKey(actor));
    return row
        ? { names: JSON.parse(row.names) as WorktreeName[], revision: row.revision }
        : { names: [], revision: 0 };
}

export function upsertWorktreeNames(
    store: Store,
    projectId: string,
    update: WorktreeNamesUpdate,
    actor: ActorContext
): WorktreeNamesDocument {
    return store.tx(() => {
        assertProjectAccess(actor, projectId);
        requireProject(store, projectId);

        const current = getWorktreeNames(store.db, projectId, actor);
        const revision = current.revision + 1;
        const names = applyWorktreeNames(current.names, update, revision);
        if (names.length === current.names.length && names.every((name, index) => name === current.names[index])) {
            return current;
        }
        const json = JSON.stringify(names);
        if (Buffer.byteLength(json) > MAX_WORKTREE_NAMES_BYTES) throw invalid('Too many saved worktree names');

        const key = actorKey(actor);
        store.db
            .query(`
                INSERT INTO project_worktree_names (project_id, actor_key, names, revision)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(project_id, actor_key) DO UPDATE SET names = excluded.names, revision = excluded.revision
            `)
            .run(projectId, key, json, revision);

        const worktreeNames: WorktreeNamesDocument = { names, revision };
        store.emit(
            projectId,
            { type: 'worktreeNames.upserted', worktreeNames },
            `worktreeNames:${projectId}:${key}`,
            actorChatOwner(actor)
        );
        return worktreeNames;
    });
}

/* --------------------- Draft attachment sweep protection ------------------ */

/**
 * Returns composite keys `${projectId}\0${actorKey}\0${attachmentId}` for every attachment referenced by
 * `composer_drafts.files` or `new_chat_drafts.(files|attachments)` so stale-attachment sweep skips them
 * without letting one actor or project pin another's attachment.
 */
export function draftReferencedAttachmentKeys(db: Database): Set<string> {
    const keys = new Set<string>();

    const composerRows = db
        .query("SELECT project_id, actor_key, files FROM composer_drafts WHERE files <> '[]'")
        .all() as Array<{
        project_id: string;
        actor_key: string;
        files: string;
    }>;

    for (const row of composerRows) {
        const files = parseJson<SyncedDraftFile[]>(row.files);
        if (!Array.isArray(files)) continue;
        for (const file of files) {
            if (typeof file?.attachment?.id === 'string' && file.attachment.id) {
                keys.add(`${row.project_id}\0${row.actor_key}\0${file.attachment.id}`);
            }
        }
    }

    const newDraftRows = db
        .query(
            "SELECT project_id, actor_key, files, attachments FROM new_chat_drafts WHERE files <> '[]' OR attachments <> '[]'"
        )
        .all() as Array<{
        project_id: string;
        actor_key: string;
        files: string;
        attachments: string;
    }>;

    for (const row of newDraftRows) {
        const files = parseJson<SyncedDraftFile[]>(row.files);
        if (Array.isArray(files)) {
            for (const file of files) {
                if (typeof file?.attachment?.id === 'string' && file.attachment.id) {
                    keys.add(`${row.project_id}\0${row.actor_key}\0${file.attachment.id}`);
                }
            }
        }
        const attachments = parseJson<Attachment[]>(row.attachments);
        if (Array.isArray(attachments)) {
            for (const att of attachments) {
                if (typeof att?.id === 'string' && att.id) {
                    keys.add(`${row.project_id}\0${row.actor_key}\0${att.id}`);
                }
            }
        }
    }

    return keys;
}
