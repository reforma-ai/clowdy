import { Attachments, PreviewableAttachment } from '@clowdy/components/Attachment';
import { Button } from '@clowdy/components/Button';
import { type ComposerDoc, RichInput, type RichInputHandle } from '@clowdy/components/RichInput';
import * as m from '@clowdy/i18n/messages';
import { Clip } from '@clowdy/icons/14';
import { type RefObject, useEffect, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import styles from './AnswerField.module.css';
import { draftOf, saveDraft } from './composerDrafts';
import { serializeMention } from './composerMentions';
import { MentionChip } from './MentionChip';
import { pasteFiles } from './pastedFiles';
import { useMentionTriggers } from './useMentionTriggers';

import type { ProjectFolder } from '@clowdy/protocol';
import type { OwnAnswerControls } from '../../stream/ownAnswer';
import type { Place } from '../sidePanel/currentPlace';
import type { useComposerFiles } from './useComposerFiles';

/** One line of text (`--leading-md`), growing as the person types. */
const MIN_HEIGHT = 18;

export interface AnswerFieldProps {
    /** The key the words and the files of the answer are kept under, so that leaving the chat and coming back loses neither. */
    draftKey: string;
    chatId: string;
    folders: readonly ProjectFolder[];
    place: Place;
    field: RefObject<RichInputHandle | null>;
    attach: ReturnType<typeof useComposerFiles>;
    controls: OwnAnswerControls;
}

/**
 * The person's own answer to a question, as a small message box: words with Markdown, mentions of tasks, chats, documents and files, skills, and files by the
 * attach button or by pasting. It has the mentions, the draft and the files of the message box of the chat, and sends nothing itself: the panel of the
 * question asks for what is in it (`useOwnAnswer`).
 */
export function AnswerField({ draftKey, chatId, folders, place, field, attach, controls }: AnswerFieldProps) {
    const transport = usePlaceTransport();
    const box = useRef<HTMLDivElement>(null);
    const picker = useRef<HTMLInputElement>(null);
    const triggers = useMentionTriggers(box, place, chatId);
    const [doc, setDoc] = useState(() => draftOf(draftKey));
    const held = attach.files.length;

    // A file put in the answer (dropped on the chat, say) makes it the answer that is given: the files go with the person's own words only.
    useEffect(() => {
        if (held > 0) controls.onFocus();
    }, [held]);

    const edit = (next: ComposerDoc) => {
        saveDraft(draftKey, next);
        setDoc(next);
    };

    return (
        // The caret in the words picks the answer, as it does in the plain field.
        <div ref={box} className={styles.field} onFocus={controls.onFocus}>
            {held > 0 && (
                <Attachments size="sm" className={styles.files}>
                    {attach.files.map(file => (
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
                            previewLoading={attach.previewLoading(file)}
                            error={file.status === 'error'}
                            onRetry={() => attach.retry(file.key)}
                            onRemove={() => attach.remove(file.key)}
                        />
                    ))}
                </Attachments>
            )}

            <RichInput
                ref={field}
                value={doc}
                onChange={edit}
                triggers={triggers}
                renderMention={MentionChip}
                serializeMention={serializeMention}
                className={styles.input}
                minHeight={MIN_HEIGHT}
                aria-label={m.desktop_conversation_your_own_answer()}
                placeholder={controls.placeholder ?? m.desktop_conversation_write_it_here()}
                submitOnEnter
                onSubmit={() => controls.onSubmit()}
                // Files before text, as the message box does: a file copied in Finder also puts its name on the clipboard as text.
                onPasteFiles={files =>
                    void pasteFiles(files, {
                        folders,
                        place,
                        transport,
                        mention: chips => field.current?.insertMentions(chips),
                        attach: attach.add,
                    })
                }
            />

            {controls.selected && (
                <Button
                    className={styles.attach}
                    variant="filling"
                    color="secondary"
                    size="xs"
                    iconOnly
                    aria-label={m.desktop_conversation_attach_files()}
                    tooltip={m.desktop_conversation_attach_files()}
                    onPress={() => picker.current?.click()}
                >
                    <Clip />
                </Button>
            )}
            <input
                ref={picker}
                type="file"
                multiple
                hidden
                aria-hidden
                tabIndex={-1}
                onChange={event => {
                    attach.add(Array.from(event.currentTarget.files ?? []));
                    // The same file may be picked again.
                    event.currentTarget.value = '';
                    field.current?.focus();
                }}
            />
        </div>
    );
}
