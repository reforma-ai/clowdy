import { Attachments, PreviewableAttachment } from '@clowdy/components/Attachment';
import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import * as localizedMessages from '@clowdy/i18n/messages';

import { draftOf, messageOf, useDraftRevision } from './composerDrafts';
import { useDraftFiles } from './composerFiles';
import { useReplyQuote } from './composerQuotes';
import { questionAnswerKey } from './useOwnAnswer';

/** Keep an untransferred answer visible when the message box already has a draft. */
export function CancelledAnswerDraft({
    chatId,
    questionId,
    restore,
}: {
    chatId: string;
    questionId: string;
    restore: (key: string) => void;
}) {
    const key = questionAnswerKey(chatId, questionId);
    useDraftRevision();
    const files = useDraftFiles(key);
    const composerFiles = useDraftFiles(chatId);
    const reply = useReplyQuote(chatId);
    const text = messageOf(draftOf(key));
    const occupied = !!messageOf(draftOf(chatId)) || composerFiles.length > 0 || !!reply;

    if (!text && files.length === 0) return null;

    return (
        <div>
            <Text variant="sm" color="secondary">
                {localizedMessages.desktop_answer_draft_unsent()}
            </Text>
            {text && <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</div>}
            {files.length > 0 && (
                <Attachments size="sm">
                    {files.map(file => (
                        <PreviewableAttachment
                            key={file.key}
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
            <Button size="sm" variant="filling" isDisabled={occupied} onPress={() => restore(key)}>
                {localizedMessages.desktop_answer_draft_use()}
            </Button>
        </div>
    );
}
