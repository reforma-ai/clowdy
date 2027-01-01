import { Attachments, PreviewableAttachment } from '@clowdy/components/Attachment';
import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import * as localizedMessages from '@clowdy/i18n/messages';

import { draftOf, messageOf, useDraftRevision } from './composerDrafts';
import { draftImageGallery, useDraftFiles, useDraftFilesRevision } from './composerFiles';
import { useReplyQuote } from './composerQuotes';
import { listExistingDraftKeys } from './existingChatJournal';
import { questionAnswerKey, questionNoteKey } from './useOwnAnswer';

/** Keep an untransferred answer or note visible when the message box already has a draft. */
export function CancelledAnswerDraft({
    chatId,
    questionId,
    draftKey,
    note = false,
    label,
    restore,
}: {
    chatId: string;
    questionId: string;
    draftKey?: string;
    note?: boolean;
    label?: string;
    restore: (key: string) => void;
}) {
    const key = draftKey ?? (note ? questionNoteKey(chatId, questionId) : questionAnswerKey(chatId, questionId));
    useDraftRevision();
    const files = useDraftFiles(key);
    const gallery = draftImageGallery(files);
    const composerFiles = useDraftFiles(chatId);
    const reply = useReplyQuote(chatId);
    const text = messageOf(draftOf(key));
    const occupied = !!messageOf(draftOf(chatId)) || (files.length > 0 && composerFiles.length > 0) || !!reply;

    if (!text && files.length === 0) return null;

    return (
        <div>
            <Text variant="sm" color="secondary">
                {label ??
                    (note
                        ? localizedMessages.desktop_conversation_additional_note()
                        : localizedMessages.desktop_answer_draft_unsent())}
            </Text>
            {text && <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</div>}
            {files.length > 0 && (
                <Attachments size="sm">
                    {files.map(file => (
                        <PreviewableAttachment
                            key={file.key}
                            gallery={gallery}
                            data={{
                                id: file.key,
                                filename: file.name,
                                mediaType: file.mediaType,
                                size: file.size,
                                preview: file.preview,
                            }}
                            loading={file.status === 'uploading'}
                            error={file.status === 'error'}
                        />
                    ))}
                </Attachments>
            )}
            <Button
                size="sm"
                variant="filling"
                isDisabled={occupied || files.some(file => file.status === 'uploading')}
                onPress={() => restore(key)}
            >
                {localizedMessages.desktop_answer_draft_use()}
            </Button>
        </div>
    );
}

/** Lists every unsent answer, per-question note, and round note kept for a cancelled question card. */
export function CancelledQuestionDrafts({
    chatId,
    questionId,
    restore,
}: {
    chatId: string;
    questionId: string;
    restore: (key: string) => void;
}) {
    useDraftRevision();
    useDraftFilesRevision();
    const base = questionAnswerKey(chatId, questionId);
    const roundNoteKey = questionNoteKey(chatId, questionId);
    const keys = listExistingDraftKeys(base).filter(key => key === base || key.startsWith(`${base}:`));

    return (
        <>
            {keys.map(key => {
                const isRoundNote = key === roundNoteKey;
                const isSubNote = !isRoundNote && key.endsWith(':');
                return (
                    <CancelledAnswerDraft
                        key={key}
                        chatId={chatId}
                        questionId={questionId}
                        draftKey={key}
                        note={isRoundNote}
                        label={isSubNote ? localizedMessages.desktop_question_note_label() : undefined}
                        restore={restore}
                    />
                );
            })}
        </>
    );
}
