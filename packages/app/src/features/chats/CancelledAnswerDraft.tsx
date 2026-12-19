import { Attachments, PreviewableAttachment } from '@clowdy/components/Attachment';
import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import * as localizedMessages from '@clowdy/i18n/messages';

import { draftOf, messageOf, useDraftRevision } from './composerDrafts';
import { draftImageGallery, useDraftFiles } from './composerFiles';
import { useReplyQuote } from './composerQuotes';
import { questionAnswerKey, questionNoteKey } from './useOwnAnswer';

/** Keep an untransferred answer visible when the message box already has a draft. */
export function CancelledAnswerDraft({
    chatId,
    questionId,
    note = false,
    restore,
}: {
    chatId: string;
    questionId: string;
    note?: boolean;
    restore: (key: string) => void;
}) {
    const key = note ? questionNoteKey(chatId, questionId) : questionAnswerKey(chatId, questionId);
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
                {note
                    ? localizedMessages.desktop_conversation_additional_note()
                    : localizedMessages.desktop_answer_draft_unsent()}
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
