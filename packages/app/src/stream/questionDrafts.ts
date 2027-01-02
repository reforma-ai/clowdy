import { CUSTOM_ID, type NormalizedQuestion } from './questionModel';

/** What was picked and typed in the form of a question and not sent. In the store a sub-question and an option go by their place, as Cloud names them otherwise than the chat. */
export interface QuestionDraft {
    /** Selected options (or `~custom`) per sub-question. */
    selectedByQuestion: Record<string, string[]>;
    /** The person's own words per sub-question, as typed in plain-textarea mode. */
    customByQuestion: Record<string, string>;
    /** Per-question notes typed in plain-textarea mode. */
    noteByQuestion?: Record<string, string>;
}

/**
 * The forms of the questions the person has started to answer, so that moving to another chat and back does not lose the words, as the message box keeps
 * its draft (`composerDrafts.ts`). Keyed by the question's id, which is unique to the question; it stays in memory only, as a message draft does.
 */
const drafts = new Map<string, QuestionDraft>();
const pendingQuestions = new Set<string>();
const pendingListeners = new Set<() => void>();

export function isQuestionPending(questionId: string | undefined): boolean {
    return questionId !== undefined && pendingQuestions.has(questionId);
}

export function setQuestionPending(questionId: string, pending: boolean): void {
    if (pending) pendingQuestions.add(questionId);
    else pendingQuestions.delete(questionId);
    for (const listener of pendingListeners) listener();
}

export function subscribeQuestionPending(listener: () => void): () => void {
    pendingListeners.add(listener);
    return () => pendingListeners.delete(listener);
}

/** The draft with the ids of this form. */
export function draftForQuestions(
    { selectedByQuestion, customByQuestion, noteByQuestion = {} }: QuestionDraft,
    questions: readonly NormalizedQuestion[]
): QuestionDraft {
    const own = <T>(byPlace: Record<string, T>): Record<string, T> =>
        Object.fromEntries(
            questions.flatMap(({ id }, place) => (byPlace[place] === undefined ? [] : [[id, byPlace[place]]]))
        );
    const selected: Record<string, string[]> = {};
    questions.forEach(({ id, options }, place) => {
        const picks = selectedByQuestion[place];
        if (picks)
            selected[id] = picks.flatMap(pick => (pick === CUSTOM_ID ? pick : (options[Number(pick)]?.id ?? [])));
    });
    return {
        selectedByQuestion: selected,
        customByQuestion: own(customByQuestion),
        noteByQuestion: own(noteByQuestion),
    };
}

/** The draft of a form by places, for any other form of the same question. */
export function draftByPlace(
    { selectedByQuestion, customByQuestion, noteByQuestion = {} }: QuestionDraft,
    questions: readonly NormalizedQuestion[]
): QuestionDraft {
    const draft: Required<QuestionDraft> = { selectedByQuestion: {}, customByQuestion: {}, noteByQuestion: {} };
    questions.forEach(({ id, options }, place) => {
        const picks = selectedByQuestion[id];
        if (picks)
            draft.selectedByQuestion[place] = picks.flatMap(pick => {
                if (pick === CUSTOM_ID) return pick;
                const index = options.findIndex(option => option.id === pick);
                return index < 0 ? [] : String(index);
            });
        if (customByQuestion[id]) draft.customByQuestion[place] = customByQuestion[id];
        if (noteByQuestion[id]) draft.noteByQuestion[place] = noteByQuestion[id];
    });
    return draft;
}

export function questionDraftOf(questionId: string): QuestionDraft | undefined {
    return drafts.get(questionId);
}

export function saveQuestionDraft(questionId: string, draft: QuestionDraft): void {
    drafts.set(questionId, draft);
}

/** Forgets a draft: the question was answered, or the form is back to what it starts as. */
export function dropQuestionDraft(questionId: string): void {
    drafts.delete(questionId);
}
