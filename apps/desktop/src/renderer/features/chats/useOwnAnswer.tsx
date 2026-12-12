import { type RichInputHandle } from '@clowdy/components/RichInput';
import { useEffect, useRef } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState } from '../../stores';
import { chatPlace } from '../sidePanel/currentPlace';
import { AnswerField } from './AnswerField';
import { registerAnswerBox } from './answerBoxes';
import { draftOf, dropDraft, messageOf, useDraftHasWords } from './composerDrafts';
import { takeFiles } from './composerFiles';
import { pasteFiles } from './pastedFiles';
import { useComposerFiles } from './useComposerFiles';

import type { Chat, Run } from '@clowdy/protocol';
import type { OwnAnswer } from '../../stream/ownAnswer';

/**
 * The key a question's own answer is kept under, for its words (`draftOf`) and its files (`composerFiles`) alike, as `editDraftKey` does for the edit of a
 * message: under the chat's own key it would share the draft and the files with the message box, which is hidden while the question waits. Question drafts
 * survive reloads, including when a cancelled question cannot move its draft into an occupied message box.
 */
export function questionAnswerKey(chatId: string, questionId: string): string {
    return `question:${chatId}:${questionId}`;
}

export interface OwnAnswerBox extends OwnAnswer {
    uploading: boolean;
    /** Adds files to the answer, as if they were picked with the attach button. */
    addFiles: (files: readonly File[]) => void;
    /** Takes files pasted on the page: the ones that are in the project's folders become chips in the words, and the rest are added as `addFiles` does. */
    pasteFiles: (files: readonly File[]) => void;
}

/**
 * The person's own answer to the question of this chat's orchestrator as a small message box: its words, mentions and files, kept as a draft until the question
 * is answered. The card of the question in the stream draws the field (`OwnAnswerContext`) and asks it what to send. With no question open nothing is
 * kept under this hook's key and nothing is registered; files dropped on the chat or pasted on the page while one waits go into the answer (`answerBoxes`).
 */
export function useOwnAnswer(chat: Chat, run: Run | undefined, questionId: string | undefined): OwnAnswerBox {
    const transport = usePlaceTransport();
    const key = questionAnswerKey(chat.id, questionId ?? '');
    const field = useRef<RichInputHandle>(null);
    const attach = useComposerFiles(key, chat.projectId);
    const { folders } = useProjectState().project;
    const place = chatPlace(folders, chat);
    // The draft is read when the panel asks; the panel is told that there are words, or that there are none, here.
    const hasWords = useDraftHasWords(key);

    const words = () => messageOf(draftOf(key), run?.engine);
    const pasteInto = (files: readonly File[]) =>
        void pasteFiles(files, {
            folders,
            place,
            transport,
            mention: chips => field.current?.insertMentions(chips),
            attach: attach.add,
        });
    const latest = useRef({ addFiles: attach.add, pasteFiles: pasteInto });

    latest.current = { addFiles: attach.add, pasteFiles: pasteInto };

    useEffect(
        () =>
            questionId === undefined
                ? undefined
                : registerAnswerBox(chat.id, {
                      addFiles: files => latest.current.addFiles(files),
                      pasteFiles: files => latest.current.pasteFiles(files),
                  }),
        [chat.id, questionId]
    );

    return {
        uploading: attach.uploading,
        render: controls => (
            <AnswerField
                draftKey={key}
                chatId={chat.id}
                folders={folders}
                place={place}
                field={field}
                attach={attach}
                controls={controls}
            />
        ),
        empty: !hasWords && attach.files.length === 0,
        blocked: attach.uploading
            ? 'Wait until the files are uploaded'
            : attach.failed
              ? 'Retry or remove the file that did not upload'
              : undefined,
        focus: () => field.current?.focus(),
        take: () => {
            const answer = words();
            const ids = attach.files.flatMap(file => (file.attachment ? [file.attachment.id] : []));

            if (answer === '' && ids.length === 0) return undefined;

            return { answer, ...(ids.length > 0 && { attachmentIds: ids }) };
        },
        // The files went with the answer and the daemon has them: they are taken off the box, not deleted.
        clear: () => {
            dropDraft(key);
            takeFiles(key);
        },
        addFiles: attach.add,
        pasteFiles: pasteInto,
    };
}
