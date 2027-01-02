import { randomUUID } from 'node:crypto';
import { MAX_AUTOMATION_ANSWERS_SHOWN } from '@clowdy/protocol';

import { spaceAccessSql } from '../access';
import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { refusal } from './refusal';
import { changeRun, type RunRow, runById } from './runs';

import type {
    AutomationAnswer,
    AutomationAnswerCopy,
    AutomationAnswerSource,
    AutomationRunReport,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';

export interface AnswerRow {
    id: string;
    runId: string;
    questionId: string;
    /** The words, for an answer that Cloud delivers. */
    answer: string | null;
    answeredBy: string | null;
    source: AutomationAnswerSource;
    state: AutomationAnswerCopy['state'];
    answeredAt: number;
}

/** Questions of a run that Cloud remembers, to believe a device about their answers. */
const MAX_ASKED = 20;
/** Answers of a run that Cloud keeps on the word of its device. */
const MAX_KEPT = 200;

type Author = NonNullable<AutomationAnswerCopy['by']>;

export const answerCopy = (row: AnswerRow): AutomationAnswerCopy => ({
    questionId: row.questionId,
    ...(row.answeredBy !== null && { by: JSON.parse(row.answeredBy) as Author }),
    source: row.source,
    at: row.answeredAt,
    state: row.state,
});

export const answerById = (tx: BackendTransaction, id: string) =>
    queryOne<AnswerRow>(tx, 'SELECT * FROM automation_answers WHERE id=$1', [id]);

/** The newest first. */
export async function answersOf(tx: BackendTransaction, runId: string): Promise<AutomationAnswerCopy[]> {
    return (
        await queryAll<AnswerRow>(
            tx,
            `SELECT * FROM automation_answers WHERE "runId"=$1 ORDER BY "answeredAt" DESC, id LIMIT ${MAX_AUTOMATION_ANSWERS_SHOWN}`,
            [runId]
        )
    ).map(answerCopy);
}

/** The one answer that counts for a question, whether the device has it or not. */
const firstAnswer = (tx: BackendTransaction, runId: string, questionId: string) =>
    queryOne<AnswerRow>(
        tx,
        `SELECT * FROM automation_answers WHERE "runId"=$1 AND "questionId"=$2 AND state<>'not_taken'`,
        [runId, questionId]
    );

const insert = (tx: BackendTransaction, row: AnswerRow) =>
    tx.execute(
        `INSERT INTO automation_answers (id, "runId", "questionId", answer, "answeredBy", source, state, "answeredAt")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
        [row.id, row.runId, row.questionId, row.answer, row.answeredBy, row.source, row.state, row.answeredAt]
    );

/**
 * The one way in for an answer. Who calls it says where the answer came from, and has made sure that `by` is the person and has access to the Space now. The first answer
 * wins. It stays here until the device has said what became of it.
 */
export async function answerRun(
    tx: BackendTransaction,
    run: RunRow,
    { questionId, answers, note }: AutomationAnswer,
    { by, source }: { by: Author; source: AutomationAnswerSource },
    now: number
): Promise<void> {
    const words = {
        answers: Object.fromEntries(
            Object.entries(answers)
                .map(([id, text]) => [id, text.trim()] as const)
                .sort(([a], [b]) => (a < b ? -1 : 1))
        ),
        ...(note?.trim() && { note: note.trim() }),
    };
    const answer = JSON.stringify(words);
    const first = await firstAnswer(tx, run.id, questionId);
    if (first) {
        const copy = answerCopy(first);
        // Sent again after a lost answer.
        if (copy.by?.userId === by.userId && first.answer === answer) return;
        throw refusal('answered', copy.by ? `${copy.by.name} has already answered` : 'Somebody has already answered', {
            answer: copy,
        });
    }
    const asked = run.report === null ? undefined : (JSON.parse(run.report) as AutomationRunReport).wait?.question;
    if (run.finishedAt !== null || run.cancelRequestedAt !== null || run.questionId !== questionId || !asked)
        throw refusal('question_closed', 'The run no longer waits for this answer');
    const ids = new Set(asked.questions.map(({ id }) => id));
    const given = Object.entries(words.answers);
    if (given.length !== ids.size || given.some(([id, text]) => !ids.has(id) || !text))
        throw new BackendError('invalid', 'Answer every question');
    await insert(tx, {
        id: randomUUID(),
        runId: run.id,
        questionId,
        answer,
        answeredBy: JSON.stringify({ userId: by.userId, name: by.name }),
        source,
        state: 'waiting',
        answeredAt: now,
    });
    await changeRun(tx, run, {}, now);
}

/**
 * What the device says became of the answers. It is believed only about a question that the run was known to ask before this report, and only about a person who can see the
 * Space, by the name Cloud has for them: a device that lies can neither fill the history nor put a stranger in it.
 */
export async function takeAnswered(tx: BackendTransaction, run: RunRow, report: AutomationRunReport, now: number) {
    for (const { questionId, answerId, by, at } of report.answered ?? []) {
        const first = await firstAnswer(tx, run.id, questionId);
        if (!first && !askedIdsOf(run).includes(questionId)) continue;
        if (first && first.id === answerId) {
            if (first.state === 'waiting') await settle(tx, first.id, 'delivered');
            continue;
        }
        if (first && first.state === 'delivered') continue;
        if (first) await settle(tx, first.id, 'not_taken');
        const kept = await queryOne<{ n: number }>(
            tx,
            'SELECT COUNT(*) AS n FROM automation_answers WHERE "runId"=$1',
            [run.id]
        );
        if (kept!.n >= MAX_KEPT) continue;
        const author = by && (await memberOf(tx, run.spaceId, by.userId));
        await insert(tx, {
            id: randomUUID(),
            runId: run.id,
            questionId,
            answer: null,
            answeredBy: author ? JSON.stringify(author) : null,
            source: 'chat',
            state: 'delivered',
            answeredAt: Math.min(now, Math.max(run.createdAt, at)),
        });
    }
}

const askedIdsOf = (run: RunRow): string[] => (run.askedIds === null ? [] : (JSON.parse(run.askedIds) as string[]));

/** The questions of a run with the one it asks now, for `askedIds`. Only the last ones, so a device cannot make the list grow. */
export const withAsked = (run: RunRow, questionId: string | null): string | null =>
    questionId === null || askedIdsOf(run).includes(questionId)
        ? run.askedIds
        : JSON.stringify([...askedIdsOf(run), questionId].slice(-MAX_ASKED));

const memberOf = (tx: BackendTransaction, spaceId: string, userId: string): Promise<Author | null> =>
    queryOne<Author>(
        tx,
        `SELECT u.id AS "userId", u.name FROM users u JOIN spaces s ON s.id=$1
         WHERE u.id=$2 AND ${spaceAccessSql('u.id', 's.id', 's."teamId"')}`,
        [spaceId, userId]
    );

const settle = (tx: BackendTransaction, id: string, state: 'delivered' | 'not_taken') =>
    tx.execute('UPDATE automation_answers SET state=$2 WHERE id=$1', [id, state]);

/**
 * What became of an answer that was sent. `reopened`: the device still asks, and could not use it. Otherwise the question is over on the device, and what the run waits for
 * next comes with a report.
 */
export async function settleAnswer(
    tx: BackendTransaction,
    id: string,
    outcome: 'delivered' | 'not_taken' | 'reopened',
    now: number
): Promise<void> {
    const answer = await answerById(tx, id);
    const run = answer && (await runById(tx, answer.runId));
    if (!run) return;
    // A chat was first, and its report has said so already.
    if (answer.state === 'waiting' || outcome === 'delivered')
        await settle(tx, id, outcome === 'delivered' ? 'delivered' : 'not_taken');
    if (run.finishedAt !== null) return;
    if (outcome === 'reopened') return reopen(tx, run, now);
    if (run.questionId === answer.questionId) await changeRun(tx, run, { askedAt: null, questionId: null }, now);
    else await changeRun(tx, run, {}, now);
}

/** Takes back an answer that never left: the person behind it may not answer any more. */
export async function dropAnswer(tx: BackendTransaction, answer: AnswerRow, now: number): Promise<void> {
    await tx.execute('DELETE FROM automation_answers WHERE id=$1', [answer.id]);
    const run = await runById(tx, answer.runId);
    if (run) await reopen(tx, run, now);
}

/** The run asks again, and whoever was told that is told once more. */
async function reopen(tx: BackendTransaction, run: RunRow, now: number): Promise<void> {
    await tx.execute('UPDATE automation_calls SET "pushedKey"=NULL WHERE "runId"=$1', [run.id]);
    await changeRun(tx, run, {}, now);
}
