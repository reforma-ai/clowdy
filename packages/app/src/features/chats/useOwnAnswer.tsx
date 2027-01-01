import { type RichInputHandle } from '@clowdy/components/RichInput';
import * as m from '@clowdy/i18n/messages';
import { reaction } from 'mobx';
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState } from '../../stores';
import { isQuestionPending } from '../../stream/questionDrafts';
import { normalizeQuestions, type QuestionBody } from '../../stream/questionModel';
import { chatPlace, type Place } from '../sidePanel/currentPlace';
import { AnswerField } from './AnswerField';
import { type AnswerBoxFiles, registerAnswerBox } from './answerBoxes';
import { draftOf, dropDraft, hasDraftWords, messageOf, subscribeDrafts, useDraftRevision } from './composerDrafts';
import { filesOf, subscribeDraftFiles, takeFiles, useDraftFilesRevision } from './composerFiles';
import { pasteFiles } from './pastedFiles';
import { rememberSentQuestionNote, unsentQuestionNoteKeys } from './questionDraftStatus';
import { addDraftFiles, useComposerFiles } from './useComposerFiles';

import type { Chat, Run, StreamItem } from '@clowdy/protocol';
import type { RunStream } from '../../stores/StreamStore';
import type { OwnAnswer, OwnAnswerControls } from '../../stream/ownAnswer';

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

/** Per-question note draft key, distinguished from the sub-question answer by a trailing separator. */
export const questionSubNoteKey = (chatId: string, questionId: string, subQuestionId: string): string =>
    `${questionAnswerKey(chatId, questionId, subQuestionId)}:`;

export function useSentQuestionNotes(chatId: string, engine: string | undefined, stream: RunStream | undefined): void {
    const transport = usePlaceTransport();
    useDraftRevision();
    useDraftFilesRevision();
    const noteKeys = stream ? unsentQuestionNoteKeys(chatId).join('\0') : '';

    useEffect(() => {
        if (!stream || !noteKeys) return;

        const read = new AbortController();
        let searchedOlderPages = false;
        const recordNotes = (items: readonly StreamItem[], missing: Set<string>) => {
            for (const { body } of items) {
                if (body.kind !== 'question') continue;
                const key = questionNoteKey(chatId, body.questionId);
                if (missing.delete(key) && body.answer !== undefined && body.note) {
                    rememberSentQuestionNote(key, body.note, engine);
                }
                if (body.answer !== undefined && body.answers) {
                    for (const [subId, entry] of Object.entries(body.answers)) {
                        const subKey = questionSubNoteKey(chatId, body.questionId, subId);
                        if (missing.delete(subKey) && entry.note) {
                            rememberSentQuestionNote(subKey, entry.note, engine);
                        }
                    }
                }
            }
        };

        // Look up older notes without inserting pages into the conversation or moving its scroll position.
        const readOlderNotes = async (before: number, missing: Set<string>) => {
            if (!transport.getHistory) return;
            let next: number | undefined = before;
            while (next !== undefined && missing.size && !read.signal.aborted) {
                const page = await transport.getHistory(stream.runId, next, read.signal);
                if (read.signal.aborted) return;
                recordNotes(page.items, missing);
                next = page.before !== undefined && page.before < next ? page.before : undefined;
            }
        };

        const stop = reaction(
            () => ({ items: stream.items, before: stream.status === 'ready' ? stream.olderBefore : undefined }),
            ({ items, before }) => {
                const missing = new Set(noteKeys.split('\0'));
                recordNotes(items, missing);
                if (before !== undefined && missing.size && !searchedOlderPages) {
                    searchedOlderPages = true;
                    // An unavailable history page leaves the draft indicator visible.
                    void readOlderNotes(before, missing).catch(() => undefined);
                }
            },
            { fireImmediately: true }
        );
        return () => {
            stop();
            read.abort();
        };
    }, [chatId, engine, stream, transport, noteKeys]);
}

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
    noteForQuestion: (subQuestionId: string) => OwnAnswerBox;
    note: OwnAnswerBox;
    uploading: boolean;
}

interface SlotState {
    field: RefObject<RichInputHandle | null>;
    pasteVersion: number;
}

function AnswerFieldSlot({
    draftKey,
    chatId,
    projectId,
    questionId,
    place,
    field,
    paste,
    controls,
}: {
    draftKey: string;
    chatId: string;
    projectId: Chat['projectId'];
    questionId: string | undefined;
    place: Place;
    field: RefObject<RichInputHandle | null>;
    paste: (files: readonly File[]) => void;
    controls: OwnAnswerControls;
}) {
    const attach = useComposerFiles(draftKey, projectId);
    const addFiles = (files: readonly File[]) => {
        if (!isQuestionPending(questionId)) return attach.add(files);
    };

    return (
        <AnswerField
            draftKey={draftKey}
            chatId={chatId}
            place={place}
            field={field}
            attach={{ ...attach, add: addFiles }}
            paste={paste}
            controls={controls}
        />
    );
}

function useOwnAnswerSlots(
    chat: Chat,
    run: Run | undefined,
    questionId: string | undefined,
    keys: readonly string[],
    activeKey: string | undefined,
    onFocusKey?: (key: string) => void
): (key: string) => OwnAnswerBox {
    const transport = usePlaceTransport();
    const { folders } = useProjectState().project;
    const place = chatPlace(folders, chat);
    const slotStates = useRef(new Map<string, SlotState>());
    const keysSignature = keys.join('\0');

    useEffect(() => {
        const live = new Set(keys);
        for (const key of slotStates.current.keys()) {
            if (!live.has(key)) slotStates.current.delete(key);
        }
    }, [keysSignature]);

    const subscribeSlots = useCallback((listener: () => void) => {
        const unsubDrafts = subscribeDrafts(listener);
        const unsubFiles = subscribeDraftFiles(listener);
        return () => {
            unsubDrafts();
            unsubFiles();
        };
    }, []);

    // The drafts are read when the panel asks; re-render here only when emptiness or file upload state changes.
    useSyncExternalStore(subscribeSlots, () =>
        keys
            .map(key => {
                const files = filesOf(key);
                const hasWords = hasDraftWords(draftOf(key));
                const uploading = files.some(file => file.status === 'uploading');
                const failed = files.some(file => file.status === 'error');
                const readyCount = files.filter(file => Boolean(file.attachment)).length;
                return `${key}:${hasWords ? 1 : 0}:${files.length}:${uploading ? 1 : 0}:${failed ? 1 : 0}:${readyCount}`;
            })
            .join('|')
    );

    const getSlotState = (key: string): SlotState => {
        let state = slotStates.current.get(key);
        if (!state) {
            state = { field: { current: null }, pasteVersion: 0 };
            slotStates.current.set(key, state);
        }
        return state;
    };

    const slotFor = (key: string): OwnAnswerBox => {
        const state = getSlotState(key);
        const files = filesOf(key);
        const hasWords = hasDraftWords(draftOf(key));
        const uploading = files.some(file => file.status === 'uploading');
        const failed = files.some(file => file.status === 'error');
        const words = () => messageOf(draftOf(key), run?.engine);

        const addFiles = (incoming: readonly File[]) => {
            if (!isQuestionPending(questionId)) addDraftFiles(key, incoming, chat.projectId, transport);
        };

        const pasteInto = (incoming: readonly File[]) => {
            if (isQuestionPending(questionId)) return;

            const version = state.pasteVersion;
            void pasteFiles(incoming, {
                folders,
                place,
                transport,
                mention: chips => {
                    if (version === state.pasteVersion) state.field.current?.insertMentions(chips);
                },
                attach: accepted => {
                    if (version === state.pasteVersion) addFiles(accepted);
                },
            });
        };

        return {
            uploading,
            render: controls => (
                <AnswerFieldSlot
                    key={key}
                    draftKey={key}
                    chatId={chat.id}
                    projectId={chat.projectId}
                    questionId={questionId}
                    place={place}
                    field={state.field}
                    paste={pasteInto}
                    controls={{
                        ...controls,
                        onFocus: () => {
                            onFocusKey?.(key);
                            controls.onFocus();
                        },
                    }}
                />
            ),
            empty: !hasWords && files.length === 0,
            blocked: uploading
                ? m.desktop_conversation_wait_until_the_files_are_uploaded()
                : failed
                  ? m.desktop_conversation_retry_or_remove_the_file_that_did_not_upload()
                  : undefined,
            focus: () => state.field.current?.focus(),
            take: () => {
                const answer = words();
                const ids = filesOf(key).flatMap(file => (file.attachment ? [file.attachment.id] : []));

                if (answer === '' && ids.length === 0) return undefined;

                return { answer, ...(ids.length > 0 && { attachmentIds: ids }) };
            },
            invalidatePaste: () => {
                state.pasteVersion += 1;
            },
            // The files went with the answer and the daemon has them: they are taken off the box, not deleted.
            clear: () => {
                dropDraft(key);
                takeFiles(key);
            },
            addFiles,
            pasteFiles: pasteInto,
        };
    };

    const activeSlot = activeKey !== undefined ? slotFor(activeKey) : undefined;
    const latestActive = useRef<AnswerBoxFiles>({
        addFiles: () => undefined,
        pasteFiles: () => undefined,
    });
    latestActive.current = {
        addFiles: files => activeSlot?.addFiles(files),
        pasteFiles: files => activeSlot?.pasteFiles(files),
    };

    useEffect(
        () =>
            activeKey === undefined
                ? undefined
                : registerAnswerBox(chat.id, {
                      addFiles: files => latestActive.current.addFiles(files),
                      pasteFiles: files => latestActive.current.pasteFiles(files),
                  }),
        [chat.id, activeKey !== undefined]
    );

    return slotFor;
}

/**
 * The person's own answer to the question of this chat's orchestrator as a small message box: its words, mentions and files, kept as a draft until the question
 * is answered. The card of the question in the stream draws the field (`OwnAnswerContext`) and asks it what to send. With no question open nothing is
 * kept under this hook's key and nothing is registered; files dropped on the chat or pasted on the page while one waits go into the answer (`answerBoxes`).
 */
export function useOwnAnswer(chat: Chat, run: Run | undefined, questionId: string | undefined): OwnAnswerBox {
    const key = questionAnswerKey(chat.id, questionId ?? '');
    const keys = useMemo(() => [key], [key]);
    const slotFor = useOwnAnswerSlots(chat, run, questionId, keys, questionId !== undefined ? key : undefined);
    return slotFor(key);
}

/** Manages rich answer fields for each question in a pending card. */
export function useOwnQuestions(chat: Chat, run: Run | undefined, asked: QuestionBody | undefined): OwnQuestionsResult {
    const normalized = useMemo(() => (asked ? normalizeQuestions(asked) : []), [asked]);
    const questionId = asked?.questionId;
    const questionKeys = useMemo(() => {
        if (!asked) return [questionAnswerKey(chat.id, '')];
        if (normalized.length <= 1) return [questionAnswerKey(chat.id, asked.questionId)];
        return normalized.map(q => questionAnswerKey(chat.id, asked.questionId, q.id));
    }, [chat.id, asked, normalized]);
    const subNoteKeys = useMemo(() => {
        if (!asked) return [questionSubNoteKey(chat.id, '', '')];
        return normalized.map(q => questionSubNoteKey(chat.id, asked.questionId, q.id));
    }, [chat.id, asked, normalized]);
    const noteKey = questionNoteKey(chat.id, questionId ?? '');
    const allKeys = useMemo(() => [...questionKeys, ...subNoteKeys, noteKey], [questionKeys, subNoteKeys, noteKey]);
    const [activeKey, setActiveKey] = useState<string | undefined>(undefined);

    useEffect(() => {
        setActiveKey(undefined);
    }, [questionId]);

    const resolvedActiveKey =
        asked === undefined
            ? undefined
            : activeKey !== undefined && allKeys.includes(activeKey)
              ? activeKey
              : questionKeys[0];

    const slotFor = useOwnAnswerSlots(chat, run, questionId, allKeys, resolvedActiveKey, setActiveKey);
    const questionSlots = questionKeys.map(slotFor);
    const subNoteSlots = subNoteKeys.map(slotFor);
    const own = questionSlots[0]!;
    const note = slotFor(noteKey);

    return {
        own,
        forQuestion: (subId: string) => {
            const index = normalized.findIndex(q => q.id === subId);
            return (index >= 0 ? questionSlots[index] : undefined) ?? own;
        },
        noteForQuestion: (subId: string) => {
            const index = normalized.findIndex(q => q.id === subId);
            return (index >= 0 ? subNoteSlots[index] : undefined) ?? subNoteSlots[0]!;
        },
        note,
        uploading: questionSlots.some(slot => slot.uploading) || subNoteSlots.some(slot => slot.uploading),
    };
}
