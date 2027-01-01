import type { Database } from 'bun:sqlite';
import type { GitHubRepo } from '@clowdy/protocol';
import type { CiSnapshot } from '../git/ciRuns';

/** What Clowdy knows of CI that a chat follows, beyond what was read. */
export interface CiWatch {
    /** The workflow run that is followed; absent for the checks of a linked pull request. */
    run?: { repo: GitHubRepo; id: number };
    /** The push of an agent of the chat whose runs are followed. */
    push?: { repo: GitHubRepo; commit: string; branch: string; at: number };
    /** The runs of the push whose failure the agent was told of already, from following them or from the pull request. For a merged pull request, those it was told of from its push. */
    heard?: number[];
    /** The name the agent gave it. */
    title?: string;
    /** The chats whose agents asked to follow it and are not told yet how it ended, and when they asked. */
    asks?: { chatId: string; at: number }[];
    /** Its agent watches the run with a command of its own and learns the end from it: the card shows it, and no message is sent. */
    watched?: true;
    /** When what was read last changed. */
    changedAt: number;
    /** When checks that go on last changed in a chat that is left alone, because somebody looked at them elsewhere: its card follows them to their end. */
    lookedAt?: number;
    /** The result (`resultOf`) its agent was told. */
    told?: string;
    /** The result the person saw and wrote after: it is no longer shown. */
    seen?: string;
    /** A result the person removed from the cards, independently of the agent's wait. */
    dismissed?: string;
    /** The pull request was merged while the chat had it: the top-level chat is still to be told (`new`), or was. */
    merged?: 'new' | 'told';
    /** What the merge of the pull request started is old news to the chat: it is not shown, whatever becomes of it. */
    old?: true;
    /** How many times in a row these checks did not pass and an agent was told, since the person wrote. */
    wakes?: number;
    /** The result that a re-run replaces, and when it was asked for: GitHub goes on giving it for a moment. */
    rerun?: { of: string; at: number };
}

export interface CiRunRecord {
    id: string;
    projectId: string;
    /** The top-level chat. */
    chatId: string;
    sourceChatId?: string;
    /** The address that is followed: of a workflow run or a pull request. */
    target: string;
    /** Absent until something could be read. */
    snapshot?: CiSnapshot;
    watch: CiWatch;
    createdAt: number;
}

interface CiRunRow {
    id: string;
    project_id: string;
    chat_id: string;
    source_chat_id: string | null;
    target: string;
    snapshot: string | null;
    watch: string;
    created_at: number;
}

const toRecord = (row: CiRunRow): CiRunRecord => ({
    id: row.id,
    projectId: row.project_id,
    chatId: row.chat_id,
    ...(row.source_chat_id !== null && { sourceChatId: row.source_chat_id }),
    target: row.target,
    ...(row.snapshot !== null && { snapshot: JSON.parse(row.snapshot) as CiSnapshot }),
    watch: JSON.parse(row.watch) as CiWatch,
    createdAt: row.created_at,
});

/** What a top-level chat follows, the oldest first. */
export function listCiRuns(db: Database, chatId: string): CiRunRecord[] {
    const rows = db.query('SELECT * FROM chat_ci_runs WHERE chat_id = ? ORDER BY created_at, id').all(chatId);

    return (rows as CiRunRow[]).map(toRecord);
}

/** What the chats that are not archived follow. */
export function listLiveCiRuns(db: Database): CiRunRecord[] {
    const rows = db
        .query(
            `SELECT r.* FROM chat_ci_runs r JOIN chats c ON c.id = r.chat_id
             WHERE c.archived_at IS NULL ORDER BY r.created_at, r.id`
        )
        .all();

    return (rows as CiRunRow[]).map(toRecord);
}

export function getCiRun(db: Database, id: string): CiRunRecord | undefined {
    const row = db.query('SELECT * FROM chat_ci_runs WHERE id = ?').get(id) as CiRunRow | null;

    return row ? toRecord(row) : undefined;
}

export function saveCiRun(db: Database, record: CiRunRecord): void {
    db.query(`
        INSERT INTO chat_ci_runs (id, project_id, chat_id, source_chat_id, target, snapshot, watch, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET snapshot = excluded.snapshot, watch = excluded.watch
    `).run(
        record.id,
        record.projectId,
        record.chatId,
        record.sourceChatId ?? null,
        record.target,
        record.snapshot ? JSON.stringify(record.snapshot) : null,
        JSON.stringify(record.watch),
        record.createdAt
    );
}

export function deleteCiRun(db: Database, id: string): boolean {
    return db.query('DELETE FROM chat_ci_runs WHERE id = ?').run(id).changes > 0;
}
