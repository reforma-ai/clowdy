import type { Database } from 'bun:sqlite';
import type { ChatImageOutput, ChatOutput, TaskOutput, ToolImageMime } from '@clowdy/protocol';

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

interface ChatImageOutputRow {
    id: string;
    project_id: string;
    chat_id: string;
    source_chat_id: string | null;
    run_id: string;
    item_id: string;
    image_id: string;
    mime_type: ToolImageMime;
    original: 0 | 1;
    title: string;
    folder_id: string | null;
    path: string | null;
    created_at: number;
}

const toImageOutput = (row: ChatImageOutputRow): ChatImageOutput => ({
    id: row.id,
    projectId: row.project_id,
    chatId: row.chat_id,
    ...(row.source_chat_id !== null && { sourceChatId: row.source_chat_id }),
    image: {
        runId: row.run_id,
        itemId: row.item_id,
        imageId: row.image_id,
        mimeType: row.mime_type,
        ...(row.original === 1 && { original: true }),
        title: row.title,
    },
    ...(row.folder_id !== null && row.path !== null && { file: { folderId: row.folder_id, path: row.path } }),
    createdAt: row.created_at,
});

/** The generated images of a top-level chat, in the order they were made. */
export function listChatImageOutputs(db: Database, chatId: string): ChatImageOutput[] {
    const rows = db
        .query(`
            SELECT o.*, s.item_id IS NOT NULL AS original
            FROM chat_image_outputs o
            LEFT JOIN tool_image_sources s ON s.item_id = o.item_id AND s.image_id = o.image_id
            WHERE o.chat_id = ? ORDER BY o.created_at, o.rowid
        `)
        .all(chatId) as ChatImageOutputRow[];

    return rows.map(toImageOutput);
}

/** Keeps an image. Says whether it is new: the same image of the same item is one row. */
export function insertChatImageOutput(db: Database, entry: ChatImageOutput): boolean {
    return (
        db
            .query(`
                INSERT OR IGNORE INTO chat_image_outputs
                    (id, project_id, chat_id, source_chat_id, run_id, item_id, image_id, mime_type, title, folder_id, path, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `)
            .run(
                entry.id,
                entry.projectId,
                entry.chatId,
                entry.sourceChatId ?? null,
                entry.image.runId,
                entry.image.itemId,
                entry.image.imageId,
                entry.image.mimeType,
                entry.image.title,
                entry.file?.folderId ?? null,
                entry.file?.path ?? null,
                entry.createdAt
            ).changes > 0
    );
}

export function deleteChatImageOutput(db: Database, chatId: string, id: string): boolean {
    return db.query('DELETE FROM chat_image_outputs WHERE chat_id = ? AND id = ?').run(chatId, id).changes > 0;
}

/** Drops the rows of an item whose image it no longer holds. */
export function keepItemImageOutputs(db: Database, itemId: string, imageIds: readonly string[]): boolean {
    return (
        db
            .query(
                'DELETE FROM chat_image_outputs WHERE item_id = ? AND image_id NOT IN (SELECT value FROM json_each(?))'
            )
            .run(itemId, JSON.stringify(imageIds)).changes > 0
    );
}

/** The top-level chats that list an image of one of these runs, or of the items of `from` on: what a removal of those items takes images from. */
export function chatsListingImagesOf(
    db: Database,
    runIds: readonly string[],
    from?: { runId: string; seq: number }
): { chatId: string; projectId: string }[] {
    return db
        .query(`
            SELECT DISTINCT o.chat_id AS chatId, o.project_id AS projectId
            FROM chat_image_outputs o JOIN stream_items s ON s.id = o.item_id
            WHERE s.run_id IN (SELECT value FROM json_each(?)) OR (s.run_id = ? AND s.seq >= ?)
        `)
        .all(JSON.stringify(runIds), from?.runId ?? '', from?.seq ?? 0) as { chatId: string; projectId: string }[];
}
