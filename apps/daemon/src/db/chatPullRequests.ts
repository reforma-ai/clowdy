import type { Database } from 'bun:sqlite';
import type { ChatPullRequestLink } from '@clowdy/protocol';

interface ChatPullRequestRow {
    id: string;
    project_id: string;
    chat_id: string;
    repo: string | null;
    number: number;
    url: string;
    branch: string | null;
    folder_id: string | null;
    source_chat_id: string | null;
    provider: 'github' | 'gitlab' | null;
    created_at: number;
    triage_cycles: number;
    triage_fingerprint: string | null;
    triage_paused_reason: string | null;
}

const toLink = (row: ChatPullRequestRow): ChatPullRequestLink => ({
    id: row.id,
    projectId: row.project_id,
    chatId: row.chat_id,
    ...(row.repo !== null && { repo: row.repo }),
    number: row.number,
    url: row.url,
    ...(row.branch !== null && { branch: row.branch }),
    ...(row.folder_id !== null && { folderId: row.folder_id }),
    ...(row.source_chat_id !== null && { sourceChatId: row.source_chat_id }),
    ...(row.provider !== null && { provider: row.provider }),
    createdAt: row.created_at,
    ...(row.triage_cycles > 0 && { triageCycles: row.triage_cycles }),
    ...(row.triage_fingerprint !== null && { triageFingerprint: row.triage_fingerprint }),
    ...(row.triage_paused_reason !== null && { triagePausedReason: row.triage_paused_reason }),
});

export function getChatPullRequestLink(db: Database, id: string): ChatPullRequestLink | undefined {
    const row = db.query('SELECT * FROM chat_pull_requests WHERE id = ?').get(id) as ChatPullRequestRow | null;
    return row ? toLink(row) : undefined;
}

export function listChatPullRequestLinks(db: Database, chatId: string): ChatPullRequestLink[] {
    const rows = db
        .query('SELECT * FROM chat_pull_requests WHERE chat_id = ? ORDER BY created_at DESC, id DESC')
        .all(chatId) as ChatPullRequestRow[];
    return rows.map(toLink);
}

export function listAllChatPullRequestLinks(db: Database): ChatPullRequestLink[] {
    const rows = db
        .query('SELECT * FROM chat_pull_requests ORDER BY created_at DESC, id DESC')
        .all() as ChatPullRequestRow[];
    return rows.map(toLink);
}

export function upsertChatPullRequestLink(db: Database, link: ChatPullRequestLink): ChatPullRequestLink {
    db.query(`
        INSERT INTO chat_pull_requests (
            id, project_id, chat_id, repo, number, url, branch, folder_id, source_chat_id, provider, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(chat_id, url) DO UPDATE SET
            repo = COALESCE(excluded.repo, chat_pull_requests.repo),
            number = excluded.number,
            branch = COALESCE(excluded.branch, chat_pull_requests.branch),
            folder_id = COALESCE(excluded.folder_id, chat_pull_requests.folder_id),
            source_chat_id = COALESCE(excluded.source_chat_id, chat_pull_requests.source_chat_id),
            provider = COALESCE(excluded.provider, chat_pull_requests.provider)
    `).run(
        link.id,
        link.projectId,
        link.chatId,
        link.repo ?? null,
        link.number,
        link.url,
        link.branch ?? null,
        link.folderId ?? null,
        link.sourceChatId ?? null,
        link.provider ?? null,
        link.createdAt
    );

    const row = db
        .query('SELECT * FROM chat_pull_requests WHERE chat_id = ? AND url = ?')
        .get(link.chatId, link.url) as ChatPullRequestRow;
    return toLink(row);
}

export function deleteChatPullRequestLink(db: Database, chatId: string, urlOrId: string): boolean {
    const result = db
        .query('DELETE FROM chat_pull_requests WHERE chat_id = ? AND (url = ? OR id = ?)')
        .run(chatId, urlOrId, urlOrId);
    return result.changes > 0;
}

export function updateChatPullRequestTriage(
    db: Database,
    id: string,
    patch: { cycles?: number; fingerprint?: string | null; pausedReason?: string | null }
): void {
    db.query(`
        UPDATE chat_pull_requests
        SET triage_cycles = COALESCE(?, triage_cycles),
            triage_fingerprint = CASE WHEN ? THEN ? ELSE triage_fingerprint END,
            triage_paused_reason = CASE WHEN ? THEN ? ELSE triage_paused_reason END
        WHERE id = ?
    `).run(
        patch.cycles ?? null,
        patch.fingerprint !== undefined ? 1 : 0,
        patch.fingerprint ?? null,
        patch.pausedReason !== undefined ? 1 : 0,
        patch.pausedReason ?? null,
        id
    );
}

export function resetChatPullRequestTriageCycles(db: Database, chatId: string): boolean {
    const result = db
        .query(`
            UPDATE chat_pull_requests
            SET triage_cycles = 0,
                triage_paused_reason = NULL
            WHERE chat_id = ?
              AND (triage_cycles > 0 OR triage_paused_reason IS NOT NULL)
        `)
        .run(chatId);
    return result.changes > 0;
}
