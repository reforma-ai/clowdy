/** What was picked and typed in the form of a question and not sent. */
export interface QuestionDraft {
    /** The id of the option picked, or the row of the person's own words. */
    selected: string;
    /** The person's own words, as typed. */
    custom: string;
}

/**
 * The forms of the questions the person has started to answer, so that moving to another chat and back does not lose the words, as the message box keeps
 * its draft (`composerDrafts.ts`). Keyed by the question's id, which is unique to the question; it stays in memory only, as a message draft does.
 */
const drafts = new Map<string, QuestionDraft>();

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
