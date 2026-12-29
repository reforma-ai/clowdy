import { isValidSyncedComposerDoc, syncedComposerDocHasContent } from '@clowdy/protocol';
import { observable, runInAction } from 'mobx';

import { messageOf } from './composerDrafts';
import { existingState, listExistingDraftKeys } from './existingChatJournal';

import type { QuestionNote } from '@clowdy/protocol';

const sentNotes = observable.map<string, { note: QuestionNote; engine: string | undefined }>({}, { deep: false });

/** An answered question can still have a cached copy of its sent note. The receipt only affects the draft status. */
export function rememberSentQuestionNote(key: string, note: QuestionNote, engine: string | undefined): void {
    const previous = sentNotes.get(key);
    if (previous?.note !== note || previous.engine !== engine) runInAction(() => sentNotes.set(key, { note, engine }));
}

function isUnsentQuestionDraft(key: string): boolean {
    const state = existingState(key);
    if (state.reply !== undefined) return true;

    const doc = isValidSyncedComposerDoc(state.doc) ? state.doc : undefined;
    if (!state.files.length && !(doc && syncedComposerDocHasContent(doc))) return false;

    const sent = sentNotes.get(key);
    return (
        !sent ||
        (doc ? messageOf(doc, sent.engine) : '') !== sent.note.text ||
        state.files.length !== (sent.note.attachments?.length ?? 0) ||
        state.files.some(
            (file, index) => file.status !== 'ready' || file.attachment?.id !== sent.note.attachments?.[index]?.id
        )
    );
}

export function hasQuestionDraftForChat(chatId: string): boolean {
    return listExistingDraftKeys(`question:${chatId}:`).some(isUnsentQuestionDraft);
}

export function unsentQuestionNoteKeys(chatId: string): string[] {
    return listExistingDraftKeys(`question:${chatId}:`).filter(key => key.endsWith(':') && isUnsentQuestionDraft(key));
}
