import { type RichInputHandle } from '@clowdy/components/RichInput';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useMemo, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState } from '../../stores';
import { isQuestionPending } from '../../stream/questionDrafts';
import { normalizeQuestions, type QuestionBody } from '../../stream/questionModel';
import { chatPlace } from '../sidePanel/currentPlace';
import { AnswerField } from './AnswerField';
import { registerAnswerBox } from './answerBoxes';
import { draftOf, dropDraft, messageOf, useDraftHasWords } from './composerDrafts';
import { takeFiles } from './composerFiles';
import { pasteFiles } from './pastedFiles';
import { useComposerFiles } from './useComposerFiles';

import type { Chat, Run } from '@clowdy/protocol';
import type { OwnAnswer } from '../../stream/ownAnswer';

const MAX_QUESTIONS = 4;

/**
 * The key a question's own answer is kept under, for its words (`draftOf`) and its files (`composerFiles`) alike, as `editDraftKey` does for the edit of a
 * message: under the chat's own key it would share the draft and the files with the message box, which is hidden while the question waits. Question drafts
 * survive reloads, including when a cancelled question cannot move its draft into an occupied message box.
 */
export function questionAnswerKey(chatId: string, questionId: string, subQuestionId?: string): string {
    return subQuestionId ? `question:${chatId}:${questionId}:${subQuestionId}` : `question:${chatId}:${questionId}`;
}

/** A trailing separator reserves the note's draft without using a sub-question id. */
export const questionNoteKey = (chatId: string, questionId: string): string =>
    `${questionAnswerKey(chatId, questionId)}:`;

export interface OwnAnswerBox extends OwnAnswer {
    uploading: boolean;
    /** Adds files to the answer, as if they were picked with the attach button. */
    addFiles: (files: readonly File[]) => void;
    /** Takes files pasted on the page: the ones that are in the project's folders become chips in the words, and the rest are added as `addFiles` does. */
    pasteFiles: (files: readonly File[]) => void;
}

export interface OwnQuestionsResult {
    own: OwnAnswerBox;
    forQuestion: (subQuestionId: string) => OwnAnswerBox;
    note: OwnAnswerBox;
    uploading: boolean;
}

function useOwnAnswerSlot(
    chat: Chat,
    run: Run | undefined,
    questionId: string | undefined,
    key: string,
    active: boolean,
    onFocusActive?: () => void
): OwnAnswerBox {
    const transport = usePlaceTransport();
    const field = useRef<RichInputHandle>(null);
    const pasteVersion = useRef(0);
    const attach = useComposerFiles(key, chat.projectId);
    const { folders } = useProjectState().project;
    const place = chatPlace(folders, chat);
    // The draft is read when the panel asks; the panel is told that there are words, or that there are none, here.
    const hasWords = useDraftHasWords(key);

    const words = () => messageOf(draftOf(key), run?.engine);
    const addFiles = (files: readonly File[]) => {
        if (!isQuestionPending(questionId)) return attach.add(files);
    };
    const pasteInto = (files: readonly File[]) => {
        if (isQuestionPending(questionId)) return;

        const version = pasteVersion.current;
        void pasteFiles(files, {
            folders,
            place,
            transport,
            mention: chips => {
                if (version === pasteVersion.current) field.current?.insertMentions(chips);
            },
            attach: files => {
                if (version === pasteVersion.current) addFiles(files);
            },
        });
    };
    const latest = useRef({ addFiles, pasteFiles: pasteInto });

    latest.current = { addFiles, pasteFiles: pasteInto };

    useEffect(
        () =>
            !active
                ? undefined
                : registerAnswerBox(chat.id, {
                      addFiles: files => latest.current.addFiles(files),
                      pasteFiles: files => latest.current.pasteFiles(files),
                  }),
        [chat.id, active]
    );

    return {
        uploading: attach.uploading,
        render: controls => (
            <AnswerField
                draftKey={key}
                chatId={chat.id}
                place={place}
                field={field}
                attach={{ ...attach, add: addFiles }}
                paste={pasteInto}
                controls={{
                    ...controls,
                    onFocus: () => {
                        onFocusActive?.();
                        controls.onFocus();
                    },
                }}
            />
        ),
        empty: !hasWords && attach.files.length === 0,
        blocked: attach.uploading
            ? m.desktop_conversation_wait_until_the_files_are_uploaded()
            : attach.failed
              ? m.desktop_conversation_retry_or_remove_the_file_that_did_not_upload()
              : undefined,
        focus: () => field.current?.focus(),
        take: () => {
            const answer = words();
            const ids = attach.files.flatMap(file => (file.attachment ? [file.attachment.id] : []));

            if (answer === '' && ids.length === 0) return undefined;

            return { answer, ...(ids.length > 0 && { attachmentIds: ids }) };
        },
        invalidatePaste: () => {
            pasteVersion.current += 1;
        },
        // The files went with the answer and the daemon has them: they are taken off the box, not deleted.
        clear: () => {
            dropDraft(key);
            takeFiles(key);
        },
        addFiles,
        pasteFiles: pasteInto,
    };
}

/**
 * The person's own answer to the question of this chat's orchestrator as a small message box: its words, mentions and files, kept as a draft until the question
 * is answered. The card of the question in the stream draws the field (`OwnAnswerContext`) and asks it what to send. With no question open nothing is
 * kept under this hook's key and nothing is registered; files dropped on the chat or pasted on the page while one waits go into the answer (`answerBoxes`).
 */
export function useOwnAnswer(chat: Chat, run: Run | undefined, questionId: string | undefined): OwnAnswerBox {
    return useOwnAnswerSlot(
        chat,
        run,
        questionId,
        questionAnswerKey(chat.id, questionId ?? ''),
        questionId !== undefined
    );
}

/** Manages rich answer fields for each question in a pending card. */
export function useOwnQuestions(chat: Chat, run: Run | undefined, asked: QuestionBody | undefined): OwnQuestionsResult {
    const normalized = useMemo(() => (asked ? normalizeQuestions(asked) : []), [asked]);
    const [activeIndex, setActiveIndex] = useState<number | 'note'>(0);

    useEffect(() => {
        setActiveIndex(0);
    }, [asked?.questionId]);

    const keyFor = (index: number) => {
        if (!asked) return questionAnswerKey(chat.id, '');
        if (normalized.length <= 1) return questionAnswerKey(chat.id, asked.questionId);
        const sub = normalized[index];
        return sub
            ? questionAnswerKey(chat.id, asked.questionId, sub.id)
            : questionAnswerKey(chat.id, asked.questionId, `slot-${index}`);
    };

    const clampedActive = activeIndex === 'note' || activeIndex < normalized.length ? activeIndex : 0;
    const questionId = asked?.questionId;
    const slot0 = useOwnAnswerSlot(chat, run, questionId, keyFor(0), asked !== undefined && clampedActive === 0, () =>
        setActiveIndex(0)
    );
    const slot1 = useOwnAnswerSlot(
        chat,
        run,
        questionId,
        keyFor(1),
        asked !== undefined && normalized.length > 1 && clampedActive === 1,
        () => setActiveIndex(1)
    );
    const slot2 = useOwnAnswerSlot(
        chat,
        run,
        questionId,
        keyFor(2),
        asked !== undefined && normalized.length > 2 && clampedActive === 2,
        () => setActiveIndex(2)
    );
    const slot3 = useOwnAnswerSlot(
        chat,
        run,
        questionId,
        keyFor(3),
        asked !== undefined && normalized.length > 3 && clampedActive === 3,
        () => setActiveIndex(3)
    );
    const slots = [slot0, slot1, slot2, slot3].slice(0, Math.max(1, Math.min(normalized.length, MAX_QUESTIONS)));
    const note = useOwnAnswerSlot(
        chat,
        run,
        questionId,
        questionNoteKey(chat.id, questionId ?? ''),
        asked !== undefined && clampedActive === 'note',
        () => setActiveIndex('note')
    );

    return {
        own: slot0,
        forQuestion: (subId: string) => {
            const index = normalized.findIndex(q => q.id === subId);
            return slots[index >= 0 ? index : 0] ?? slot0;
        },
        note,
        uploading: slots.some(slot => slot.uploading),
    };
}
