/** What was picked and typed in the form of a question and not sent. */
export interface QuestionDraft {
    /** Selected option ids (or `~custom`) per sub-question id. */
    selectedByQuestion: Record<string, string[]>;
    /** The person's own words per sub-question id, as typed in plain-textarea mode. */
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
