import type { Database } from 'bun:sqlite';
import type { ChatOutput, TaskOutput } from '@clowdy/protocol';

interface ChatOutputRow {
    id: string;
    project_id: string;
    chat_id: string;
    source_chat_id: string | null;
    output: string;
    created_at: number;
}

const toOutput = (row: ChatOutputRow): ChatOutput => ({
    id: row.id,
    projectId: row.project_id,
    chatId: row.chat_id,
    output: JSON.parse(row.output) as TaskOutput,
    ...(row.source_chat_id !== null && { sourceChatId: row.source_chat_id }),
    createdAt: row.created_at,
});

/** The outputs of a top-level chat, in the order they were added. */
export function listChatOutputs(db: Database, chatId: string): ChatOutput[] {
    const rows = db
        .query('SELECT * FROM chat_outputs WHERE chat_id = ? ORDER BY created_at, id')
        .all(chatId) as ChatOutputRow[];

    return rows.map(toOutput);
}

/** Keeps an output. One the chat has already stays as it was added, with the new content (a URL may have gained a title). */
export function upsertChatOutput(db: Database, entry: ChatOutput, target: string): void {
    db.query(`
        INSERT INTO chat_outputs (id, project_id, chat_id, source_chat_id, target, output, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(chat_id, target) DO UPDATE SET output = excluded.output
    `).run(
        entry.id,
        entry.projectId,
        entry.chatId,
        entry.sourceChatId ?? null,
        target,
        JSON.stringify(entry.output),
        entry.createdAt
    );
}

export function deleteChatOutput(db: Database, chatId: string, id: string): boolean {
    return db.query('DELETE FROM chat_outputs WHERE chat_id = ? AND id = ?').run(chatId, id).changes > 0;
}
