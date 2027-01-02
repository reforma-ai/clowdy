import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';

import { dropQuestionDraft, questionDraftOf } from '../../stream/questionDrafts';
import { normalizeQuestions, type QuestionBody } from '../../stream/questionModel';
import { refusalText } from './actions';
import { type AutomationError, failureOf } from './automationsApi';

import type {
    AutomationAnswer,
    AutomationAnswerCopy,
    AutomationQuestionCopy,
    AutomationRunDetail,
    AutomationRunListItem,
    QuestionEntryAnswerInput,
    QuestionNoteInput,
} from '@clowdy/protocol';
import type { AutomationsStore } from './AutomationsStore';

/** Words that did not reach the agent, kept until the person has copied or closed them. */
export interface UnusedAnswer {
    questionId: string;
    text: string;
    /** The answer that was first. Nothing when the question was closed. */
    first?: AutomationAnswerCopy;
}

/** The question a run asks now. */
export const askedOf = ({ wait }: AutomationRunListItem): AutomationQuestionCopy | undefined =>
    wait?.for === 'person' ? wait.question : undefined;

/** The card of a question that Cloud has in words, as the form of a chat draws it. */
export const questionBodyOf = ({ questionId, title, questions }: AutomationQuestionCopy): QuestionBody => ({
    kind: 'question',
    questionId,
    title,
    options: [],
    acceptsQuestionNotes: true,
    questions: questions.map(({ id, prompt, description, options, multiSelect }) => ({
        id,
        prompt,
        ...(description && { description }),
        options: options.map((label, index) => ({ id: `option_${index}`, label })),
        ...(multiSelect && { multiSelect }),
    })),
});

/**
 * What the form of a card says, for Cloud. A chat names its questions as its agent did and Cloud by their place. Nothing for an answer with files, which only the device takes.
 */
export function answerForCloud(
    body: QuestionBody,
    asked: AutomationQuestionCopy,
    given: Record<string, QuestionEntryAnswerInput>,
    note?: QuestionNoteInput
): AutomationAnswer | undefined {
    const entries = normalizeQuestions(body).map((question, index) => ({
        question,
        id: asked.questions[index]?.id,
        entry: given[question.id],
    }));
    const hasFiles = [note, ...entries.flatMap(({ entry }) => [entry, entry?.note])].some(
        part => part?.attachmentIds?.length
    );
    if (hasFiles || entries.length !== asked.questions.length) return undefined;
    const answers: Record<string, string> = {};
    const notes = [note?.text];
    for (const { question, id, entry } of entries) {
        if (!id || !entry) return undefined;
        answers[id] = entry.answer;
        if (entry.note?.text)
            notes.push(entries.length > 1 ? `${question.prompt}\n${entry.note.text}` : entry.note.text);
    }
    const words = notes.filter(Boolean).join('\n\n');
    return { questionId: asked.questionId, answers, ...(words && { note: words }) };
}

/** The person's own words in the form of a question. An option that was only picked is no loss. */
function typedIn(questionId: string): string {
    const draft = questionDraftOf(questionId);
    return [...Object.values(draft?.customByQuestion ?? {}), ...Object.values(draft?.noteByQuestion ?? {})]
        .map(text => text.trim())
        .filter(Boolean)
        .join('\n\n');
}

/** Sends an answer through Cloud, whether or not the device is there. `false` leaves the form as it is. */
export async function answerRun(
    store: AutomationsStore,
    run: AutomationRunListItem,
    answer: AutomationAnswer
): Promise<boolean> {
    const { questionId } = answer;
    const text = typedIn(questionId);
    // The device can have taken an answer whose reply was lost, so it counts as sent until Cloud says no.
    store.sentAnswers.set(questionId, text);
    try {
        const next = await store.once(`answer:${run.id}:${JSON.stringify(answer)}`, key =>
            store.api.answer(run.id, answer, key)
        );
        store.putRun(next);
        return true;
    } catch (error) {
        const { reason, answer: first } = error as Partial<AutomationError>;
        const { kind } = failureOf(error);
        if (kind !== 'away') store.sentAnswers.delete(questionId);
        if (reason === 'answered' || reason === 'question_closed')
            keepUnused(store, run.id, { questionId, text, first });
        else
            toast.error({
                title: m.automation_answer_failed(),
                message: kind === 'away' ? m.automation_answer_kept() : refusalText(error),
            });
        store.refreshRuns();
        return false;
    }
}

function keepUnused(store: AutomationsStore, runId: string, unused: UnusedAnswer): void {
    store.unusedAnswers.set(runId, unused);
    dropQuestionDraft(unused.questionId);
}

/**
 * Looks at a run that was read: what was typed for a question that is over, or was sent and not taken, is kept. `before` is the question that the person saw last, as one that
 * was closed has no answer to find it by.
 */
export function keepWhatWasTyped(store: AutomationsStore, run: AutomationRunDetail, before: string | undefined): void {
    for (const { questionId, by, state } of run.answers) {
        const text = store.sentAnswers.get(questionId);
        if (text === undefined || state !== 'not_taken' || by?.userId !== store.myUserId) continue;
        store.sentAnswers.delete(questionId);
        keepUnused(store, run.id, { questionId, text, first: firstAnswer(run, questionId) });
    }
    for (const questionId of new Set([...run.answers.map(answer => answer.questionId), before])) {
        if (!questionId || askedOf(run)?.questionId === questionId) continue;
        const first = firstAnswer(run, questionId);
        const sent = store.sentAnswers.get(questionId);
        if (sent !== undefined && (!first || first.by?.userId === store.myUserId)) {
            if (first) dropQuestionDraft(questionId);
            continue;
        }
        const text = typedIn(questionId) || sent;
        store.sentAnswers.delete(questionId);
        if (text) keepUnused(store, run.id, { questionId, text, first });
    }
}

/** The answer that counts for a question. */
export const firstAnswer = ({ answers }: Pick<AutomationRunDetail, 'answers'>, questionId: string) =>
    answers.find(answer => answer.questionId === questionId && answer.state !== 'not_taken');
