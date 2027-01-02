import type { Database } from 'bun:sqlite';
import type { AutomationRunMessage } from '@clowdy/protocol';

/** A message from outside that a chat of a run took. */
export interface StoredAutomationMessage extends Pick<AutomationRunMessage, 'messageId' | 'runId' | 'kind' | 'commit'> {
    chatId: string;
    at: number;
}

export function insertAutomationMessage(
    db: Database,
    { messageId, runId, chatId, kind, commit, at }: StoredAutomationMessage
): void {
    db.query(
        'INSERT INTO automation_messages (run_id, message_id, chat_id, kind, commit_sha, at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(runId, messageId, chatId, kind, commit ?? null, at);
}

export const hasAutomationMessage = (db: Database, runId: string, messageId: string): boolean =>
    db.query('SELECT 1 FROM automation_messages WHERE run_id = ? AND message_id = ?').get(runId, messageId) !== null;

/** Whether the chat heard of the failed checks of this commit. */
export const hasHeardOfCommit = (db: Database, chatId: string, commit: string): boolean =>
    db.query(`SELECT 1 FROM automation_messages WHERE chat_id = ? AND commit_sha = ?`).get(chatId, commit) !== null;

/** How many of a kind came since a person last wrote in the chat. */
export const countAutomationMessages = (db: Database, chatId: string, kind: AutomationRunMessage['kind']): number =>
    (
        db
            .query('SELECT COUNT(*) AS n FROM automation_messages WHERE chat_id = ? AND kind = ? AND is_counted = 1')
            .get(chatId, kind) as { n: number }
    ).n;

/** A person wrote in the chat, so the count begins again. */
export function recountAutomationMessages(db: Database, chatId: string): void {
    db.query('UPDATE automation_messages SET is_counted = 0 WHERE chat_id = ? AND is_counted = 1').run(chatId);
}
