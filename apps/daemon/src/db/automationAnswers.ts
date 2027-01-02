import type { Database } from 'bun:sqlite';
import type { MessageAuthor } from '@clowdy/protocol';

/** The answer that counted for a question of a run. */
export interface StoredAutomationAnswer {
    questionId: string;
    /** Cloud's ID, for one that came from there. */
    answerId?: string;
    /** Absent when somebody answered on the device itself. */
    by?: MessageAuthor;
    at: number;
}

interface AnswerRow {
    question_id: string;
    answer_id: string | null;
    user_id: string | null;
    user_name: string | null;
    answered_at: number;
}

const toAnswer = (row: AnswerRow): StoredAutomationAnswer => ({
    questionId: row.question_id,
    ...(row.answer_id !== null && { answerId: row.answer_id }),
    ...(row.user_id !== null && { by: { userId: row.user_id, name: row.user_name ?? '' } }),
    at: row.answered_at,
});

export function automationAnswer(db: Database, runId: string, questionId: string): StoredAutomationAnswer | undefined {
    const row = db
        .query('SELECT * FROM automation_answers WHERE run_id = ? AND question_id = ?')
        .get(runId, questionId) as AnswerRow | null;
    return row ? toAnswer(row) : undefined;
}

/** The newest first. */
export function listAutomationAnswers(db: Database, runId: string, limit: number): StoredAutomationAnswer[] {
    return (
        db
            .query('SELECT * FROM automation_answers WHERE run_id = ? ORDER BY answered_at DESC, rowid DESC LIMIT ?')
            .all(runId, limit) as AnswerRow[]
    ).map(toAnswer);
}

/** Call it in the transaction that answers the question, which lets only one answer through. */
export function insertAutomationAnswer(
    db: Database,
    runId: string,
    { questionId, answerId, by, at }: StoredAutomationAnswer
): void {
    db.query(
        `INSERT INTO automation_answers (run_id, question_id, answer_id, user_id, user_name, answered_at)
         VALUES (?, ?, ?, ?, ?, ?)`
    ).run(runId, questionId, answerId ?? null, by?.userId ?? null, by?.name ?? null, at);
}
