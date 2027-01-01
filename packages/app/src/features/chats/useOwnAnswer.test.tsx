// @vitest-environment happy-dom
import { plainTextToDoc } from '@clowdy/components/RichInput';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type RootStore, RootStoreProvider } from '../../stores';
import { OwnAnswerContext, QuestionCard } from '../../stream';
import { answerBoxOf } from './answerBoxes';
import { draftOf, dropDraft, messageOf } from './composerDrafts';
import { filesOf, setFiles } from './composerFiles';
import { composerDraftSync } from './draftSync';
import { questionAnswerKey, questionNoteKey, questionSubNoteKey, useOwnAnswer, useOwnQuestions } from './useOwnAnswer';

import type { Attachment, Chat, Run, StreamItemBody } from '@clowdy/protocol';
import type { Editor } from '@tiptap/core';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Question = Extract<StreamItemBody, { kind: 'question' }>;

const question: Question = {
    kind: 'question',
    questionId: 'q1',
    title: 'Who can export orders?',
    description: 'My pick: Admins only.',
    options: [
        { id: 'admins', label: 'Admins only' },
        { id: 'everyone', label: 'Everyone who sees orders' },
    ],
    recommended: 'admins',
};
const run = { id: 'r1', engine: 'claude' } as Run;

let container: HTMLDivElement;
let root: Root;
// The words and the files of an answer are kept per chat and question for the whole session, so each test gets a chat of its own.
let chat: Chat;
let chatNumber = 0;
let uploads: ReturnType<typeof vi.fn>;
let onAnswer: ReturnType<typeof vi.fn<(answer: string, attachmentIds?: string[]) => Promise<void>>>;

/** The chat page's part: the hook, and the context through which the card of the question in the stream takes the field. */
function Answering() {
    const own = useOwnAnswer(chat, run, question.questionId);

    return (
        <OwnAnswerContext value={{ questionId: question.questionId, own }}>
            <QuestionCard question={question} at={0} onAnswer={onAnswer} />
        </OwnAnswerContext>
    );
}

const draw = () => {
    const transport = {
        uploadAttachment: uploads,
        deleteAttachment: vi.fn(async () => undefined),
        getDocsTree: vi.fn(async () => []),
        getProjectFiles: vi.fn(async () => []),
        getSkills: vi.fn(async () => ({ entries: [], tokens: 0, warnings: [] })),
    };
    const store = {
        command: vi.fn(),
        transport,
        skillsRevision: 0,
        selectedProject: { project: { id: 'p', folders: [{ id: 'f1', path: '/Users/dev/web' }] }, taskList: [] },
    };

    return act(async () => {
        root.render(
            <RootStoreProvider value={store as unknown as RootStore}>
                <Answering />
            </RootStoreProvider>
        );
    });
};
const leave = async () => {
    await act(async () => root.unmount());
    root = createRoot(container);
};

const own = () => container.querySelector<HTMLElement>('[data-own-answer]') as HTMLElement;
const field = () => container.querySelector<HTMLElement>('[data-own-answer] [contenteditable="true"]') as HTMLElement;
const editor = () => (field() as HTMLElement & { editor: Editor }).editor;
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const tiles = () => [...container.querySelectorAll('[data-slot="attachments"] > *')];
const key = () => questionAnswerKey(chat.id, question.questionId);
const pickOwn = () =>
    act(async () => {
        own().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
const write = (text: string) =>
    act(() => {
        editor().commands.insertContent(text);
    });
const pick = async (...files: File[]) => {
    const input = container.querySelector<HTMLInputElement>('[data-own-answer] input[type="file"]') as HTMLInputElement;

    Object.defineProperty(input, 'files', { value: files, configurable: true });
    await act(async () => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
    });
};
const text = (name: string) => new File(['a'], name, { type: 'text/plain' });

beforeEach(() => {
    chat = {
        id: `c-answer-${++chatNumber}`,
        projectId: 'p',
        title: 'New chat',
        mode: 'default',
        createdAt: 0,
        updatedAt: 0,
    };
    uploads = vi.fn(
        async (_projectId: string, file: File): Promise<Attachment> => ({
            id: `a-${file.name}`,
            name: file.name,
            mediaType: file.type,
            size: file.size,
        })
    );
    onAnswer = vi.fn(async () => undefined);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setFiles(key(), []);
    dropDraft(key());
});

describe('useOwnAnswer: the own answer of the question a chat waits on', () => {
    it('is a message box with an attach button in place of a plain field', async () => {
        await draw();

        expect(field()).not.toBeNull();
        expect(own().querySelector('textarea')).toBeNull();
        expect(button('Attach files')).toBeNull();
        await pickOwn();
        expect(button('Attach files')).not.toBeNull();
    });

    it('sends the words as Markdown, with the ids of the files that went up with them', async () => {
        await draw();
        await pickOwn();
        await write('Only **admins**');
        await pick(text('plan.txt'));

        expect(uploads).toHaveBeenCalledTimes(1);
        expect(tiles()).toHaveLength(1);

        await act(async () => button('Next')?.click());

        expect(onAnswer).toHaveBeenCalledWith('Only **admins**', ['a-plan.txt']);
        // The daemon has the files now: they are off the box, and nothing of the answer is kept.
        expect(filesOf(key())).toHaveLength(0);
        expect(messageOf(draftOf(key()))).toBe('');
    });

    it('sends the whole custom answer on Enter after typing in successive edits', async () => {
        await draw();
        await write('П');
        await write('олный ответ');

        await act(async () => {
            field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        });

        expect(onAnswer).toHaveBeenCalledExactlyOnceWith('Полный ответ');
    });

    it('sends the files alone, and picks the answer when a file is put in it', async () => {
        await draw();

        expect(own().dataset.selected).toBeUndefined();

        await pick(text('plan.txt'));

        expect(own().dataset.selected).toBe('true');
        expect(button('Next')?.disabled).toBe(false);

        await act(async () => button('Next')?.click());

        expect(onAnswer).toHaveBeenCalledWith('', ['a-plan.txt']);
    });

    it('does not send an option with the files that were put in the box: the option is sent alone', async () => {
        await draw();
        await pick(text('plan.txt'));
        await act(async () => container.querySelector<HTMLElement>('[role="row"]')?.click());
        await act(async () => button('Next')?.click());

        expect(onAnswer).toHaveBeenCalledWith('Admins only');
    });

    it('waits for a file that is still going up: nothing is sent until it is up', async () => {
        let finish: (attachment: Attachment) => void = () => undefined;

        uploads.mockImplementationOnce(() => new Promise<Attachment>(resolve => (finish = resolve)));
        await draw();
        await pick(text('slow.txt'));

        expect(button('Next')?.disabled).toBe(true);

        await act(async () => finish({ id: 'a-slow', name: 'slow.txt', mediaType: 'text/plain', size: 1 }));

        expect(button('Next')?.disabled).toBe(false);

        await act(async () => button('Next')?.click());

        expect(onAnswer).toHaveBeenCalledWith('', ['a-slow']);
    });

    it('keeps the words and the files when the chat is left and opened again', async () => {
        await draw();
        await pickOwn();
        await write('A half done answer');
        await pick(text('plan.txt'));
        await leave();
        await draw();

        expect(field().textContent).toContain('A half done answer');
        expect(tiles()).toHaveLength(1);
        expect(own().dataset.selected).toBe('true');
        expect(uploads).toHaveBeenCalledTimes(1);
    });

    it('takes the files dropped on the chat while the question waits, and only then', async () => {
        expect(answerBoxOf(chat.id)).toBeUndefined();

        await draw();

        await act(async () => answerBoxOf(chat.id)?.addFiles([text('dropped.txt')]));

        expect(uploads.mock.calls.map(call => (call[1] as File).name)).toEqual(['dropped.txt']);
        expect(tiles()).toHaveLength(1);

        await act(async () => root.unmount());

        expect(answerBoxOf(chat.id)).toBeUndefined();
        root = createRoot(container);
    });

    it('syncs ask_user answer drafts on blur/file/submit and hydrates remote updates safely when unfocused', async () => {
        const upserts: Array<{ key: string; text: string; fileIds: string[] }> = [];
        const deletes: string[] = [];
        let revision = 0;
        const syncTransport = {
            upsertComposerDraft: vi.fn(
                async (
                    projectId: string,
                    draftKey: string,
                    body: {
                        chatId: string;
                        doc: import('@clowdy/protocol').SyncedComposerDoc;
                        files: import('@clowdy/protocol').SyncedDraftFile[];
                    }
                ) => {
                    upserts.push({
                        key: draftKey,
                        text: messageOf(body.doc),
                        fileIds: body.files.map(file => file.attachment.id),
                    });
                    return { key: draftKey, projectId, ...body, revision: ++revision, updatedAt: 100 };
                }
            ),
            deleteComposerDraft: vi.fn(async (_projectId: string, draftKey: string) => {
                deletes.push(draftKey);
            }),
        } as unknown as import('../../daemon/transport').Transport;
        const unregister = composerDraftSync.registerAdapter({
            resolveTarget: targetChatId =>
                targetChatId === chat.id ? { daemonId: 'local', projectId: 'p', transport: syncTransport } : undefined,
        });

        try {
            await draw();
            await pickOwn();

            // Focus, type, and verify remote update does NOT clobber active dirty input.
            await act(async () => {
                field().dispatchEvent(new FocusEvent('focus', { bubbles: true }));
            });
            await write('Local answer');
            expect(
                composerDraftSync.applyRemoteDraft({
                    key: key(),
                    projectId: 'p',
                    chatId: chat.id,
                    doc: plainTextToDoc('Remote clobber') as import('@clowdy/protocol').SyncedComposerDoc,
                    files: [],
                    revision: 1,
                    updatedAt: 150,
                })
            ).toBe(false);
            expect(field().textContent).toContain('Local answer');

            // Blur flushes immediately to the daemon.
            revision = 1;
            await act(async () => {
                field().dispatchEvent(new FocusEvent('blur', { bubbles: true, relatedTarget: null }));
            });
            await vi.waitFor(() => expect(upserts).toHaveLength(1));
            expect(upserts[0]).toEqual({ key: key(), text: 'Local answer', fileIds: [] });

            // Remote update hydrates live into AnswerField when unfocused and clean.
            await act(async () => {
                composerDraftSync.applyRemoteDraft({
                    key: key(),
                    projectId: 'p',
                    chatId: chat.id,
                    doc: plainTextToDoc('Synced from web') as import('@clowdy/protocol').SyncedComposerDoc,
                    files: [],
                    revision: 3,
                    updatedAt: 200,
                });
            });
            expect(field().textContent).toContain('Synced from web');

            // Attaching a file flushes when upload completes, and submitting sends DELETE.
            await pick(text('notes.txt'));
            await vi.waitFor(() => expect(upserts).toHaveLength(2));
            expect(upserts[1]).toEqual({ key: key(), text: 'Synced from web', fileIds: ['a-notes.txt'] });

            await act(async () => button('Next')?.click());
            await vi.waitFor(() => expect(deletes).toContain(key()));
        } finally {
            unregister();
        }
    });
});

describe('useOwnQuestions: per-question rich inputs for multi-question cards', () => {
    it('keeps each answer and the independent note with their attachments when a submission fails', async () => {
        const multi: Question = {
            kind: 'question',
            questionId: 'q-multi',
            title: 'First?',
            options: [],
            acceptsNote: true,
            questions: [
                { id: 'q1', prompt: 'First?', options: [{ id: 'a', label: 'A' }] },
                { id: 'q2', prompt: 'Second?', options: [{ id: 'b', label: 'B' }] },
            ],
        };
        let finish!: (accepted: boolean) => void;
        const firstSubmission = new Promise<boolean>(resolve => {
            finish = resolve;
        });
        const onAnswerQuestions = vi.fn(async () => true).mockImplementationOnce(() => firstSubmission);

        function MultiAnswering() {
            const ownQuestions = useOwnQuestions(chat, run, multi);

            return (
                <OwnAnswerContext
                    value={{
                        questionId: multi.questionId,
                        own: ownQuestions.own,
                        forQuestion: ownQuestions.forQuestion,
                        note: ownQuestions.note,
                        uploading: ownQuestions.uploading,
                    }}
                >
                    <QuestionCard question={multi} at={0} onAnswerQuestions={onAnswerQuestions} />
                </OwnAnswerContext>
            );
        }

        const transport = {
            uploadAttachment: uploads,
            deleteAttachment: vi.fn(async () => undefined),
            getDocsTree: vi.fn(async () => []),
            getProjectFiles: vi.fn(async () => []),
            getSkills: vi.fn(async () => ({ entries: [], tokens: 0, warnings: [] })),
        };
        const store = {
            command: vi.fn(),
            transport,
            skillsRevision: 0,
            selectedProject: { project: { id: 'p', folders: [{ id: 'f1', path: '/Users/dev/web' }] }, taskList: [] },
        };

        const drawMulti = () =>
            act(async () => {
                root.render(
                    <RootStoreProvider value={store as unknown as RootStore}>
                        <MultiAnswering />
                    </RootStoreProvider>
                );
            });
        await drawMulti();

        const ownBoxes = [...container.querySelectorAll<HTMLElement>('[data-own-answer]')];
        const inputs = [...container.querySelectorAll<HTMLInputElement>('[data-own-answer] input[type="file"]')];

        expect(ownBoxes).toHaveLength(2);

        await act(async () => {
            container.querySelector<HTMLElement>('[role="row"]')?.click();
        });
        await act(async () => {
            ownBoxes[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        });
        const editors = [...container.querySelectorAll<HTMLElement>('[data-own-answer] [contenteditable="true"]')];
        await act(() => {
            (editors[1] as HTMLElement & { editor: Editor }).editor.commands.insertContent('Custom note');
        });
        Object.defineProperty(inputs[1]!, 'files', { value: [text('spec.txt')], configurable: true });
        await act(async () => {
            inputs[1]!.dispatchEvent(new Event('change', { bubbles: true }));
        });

        const addNote = [...container.querySelectorAll('button')].find(item => item.textContent === 'Add a note')!;
        await act(async () => addNote.click());
        const noteField = () =>
            container.querySelector<HTMLElement>('[contenteditable][aria-label="Additional note"]')!;
        let note = noteField();
        await vi.waitFor(() => expect(document.activeElement).toBe(note));
        const noteEditor = (note as HTMLElement & { editor: Editor }).editor;
        await act(() => noteEditor.commands.insertContent('One more'));
        const noteInput = [...container.querySelectorAll<HTMLInputElement>('input[type="file"]')].at(-1)!;
        Object.defineProperty(noteInput, 'files', { value: [text('details.txt')], configurable: true });
        await act(async () => {
            noteInput.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await act(() => noteEditor.commands.insertContent(' thought'));
        const submit = () =>
            act(async () => {
                note.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            });
        await submit();

        const expectedAnswers = { q1: { answer: 'A' }, q2: { answer: 'Custom note', attachmentIds: ['a-spec.txt'] } };
        const expectedNote = { text: 'One more thought', attachmentIds: ['a-details.txt'] };
        expect(onAnswerQuestions).toHaveBeenCalledExactlyOnceWith(expectedAnswers, expectedNote);
        expect(note.closest('[inert]')).not.toBeNull();
        expect(editors[1]?.closest('[inert]')).not.toBeNull();
        await act(async () => {
            answerBoxOf(chat.id)?.addFiles([text('late-drop.txt')]);
            answerBoxOf(chat.id)?.pasteFiles([text('late-paste.txt')]);
            Object.defineProperty(noteInput, 'files', { value: [text('late-pick.txt')], configurable: true });
            noteInput.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await submit();

        await leave();
        await drawMulti();
        note = noteField();
        expect(note.closest('[inert]')).not.toBeNull();
        await act(async () => answerBoxOf(chat.id)?.addFiles([text('drop-after-returning.txt')]));
        await submit();
        expect(onAnswerQuestions).toHaveBeenCalledTimes(1);
        expect(uploads).toHaveBeenCalledTimes(2);

        const noteKey = questionNoteKey(chat.id, multi.questionId);
        await act(async () => finish(false));
        expect(note.closest('[inert]')).toBeNull();
        expect(messageOf(draftOf(noteKey))).toBe(expectedNote.text);
        expect(filesOf(noteKey).map(file => file.attachment?.id)).toEqual(expectedNote.attachmentIds);
        await submit();
        expect(onAnswerQuestions).toHaveBeenCalledTimes(2);
        expect(onAnswerQuestions).toHaveBeenLastCalledWith(expectedAnswers, expectedNote);
        expect(messageOf(draftOf(noteKey))).toBe('');
        expect(filesOf(noteKey)).toHaveLength(0);
    });

    it('keeps each Other field and dropped files isolated when a card has more than four questions', async () => {
        const many: Question = {
            kind: 'question',
            questionId: 'q-many',
            title: 'Question 1?',
            options: [],
            questions: Array.from({ length: 7 }, (_, index) => ({
                id: `q${index + 1}`,
                prompt: `Question ${index + 1}?`,
                options: [{ id: `opt-${index + 1}`, label: `Option ${index + 1}` }],
            })),
        };
        const onAnswerQuestions = vi.fn(async () => true);

        function ManyAnswering() {
            const ownQuestions = useOwnQuestions(chat, run, many);

            return (
                <OwnAnswerContext
                    value={{
                        questionId: many.questionId,
                        own: ownQuestions.own,
                        forQuestion: ownQuestions.forQuestion,
                        note: ownQuestions.note,
                        uploading: ownQuestions.uploading,
                    }}
                >
                    <QuestionCard question={many} at={0} onAnswerQuestions={onAnswerQuestions} />
                </OwnAnswerContext>
            );
        }

        const transport = {
            uploadAttachment: uploads,
            deleteAttachment: vi.fn(async () => undefined),
            getDocsTree: vi.fn(async () => []),
            getProjectFiles: vi.fn(async () => []),
            getSkills: vi.fn(async () => ({ entries: [], tokens: 0, warnings: [] })),
        };
        const store = {
            command: vi.fn(),
            transport,
            skillsRevision: 0,
            selectedProject: { project: { id: 'p', folders: [{ id: 'f1', path: '/Users/dev/web' }] }, taskList: [] },
        };

        await act(async () => {
            root.render(
                <RootStoreProvider value={store as unknown as RootStore}>
                    <ManyAnswering />
                </RootStoreProvider>
            );
        });

        const ownBoxes = [...container.querySelectorAll<HTMLElement>('[data-own-answer]')];
        const editors = [...container.querySelectorAll<HTMLElement>('[data-own-answer] [contenteditable="true"]')];
        expect(ownBoxes).toHaveLength(7);

        // Pick options for questions 1-6, and write a custom answer in question 7 (beyond the old 4-slot cap).
        const rows = [...container.querySelectorAll<HTMLElement>('[role="row"]')];
        for (let i = 0; i < 6; i++) {
            await act(async () => rows[i]!.click());
        }

        await act(async () => {
            ownBoxes[6]!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        });
        await act(() => {
            (editors[6] as HTMLElement & { editor: Editor }).editor.commands.insertContent('Only for Q7');
        });
        await act(async () => answerBoxOf(chat.id)?.addFiles([text('q7.txt')]));

        for (let i = 0; i < 6; i++) {
            expect(editors[i]!.textContent).not.toContain('Only for Q7');
            expect(ownBoxes[i]!.dataset.selected).toBeUndefined();
            expect(filesOf(questionAnswerKey(chat.id, many.questionId, `q${i + 1}`))).toHaveLength(0);
        }
        expect(editors[6]!.textContent).toContain('Only for Q7');
        expect(ownBoxes[6]!.dataset.selected).toBe('true');

        await act(async () => button('Next')?.click());

        expect(onAnswerQuestions).toHaveBeenCalledExactlyOnceWith({
            q1: { answer: 'Option 1' },
            q2: { answer: 'Option 2' },
            q3: { answer: 'Option 3' },
            q4: { answer: 'Option 4' },
            q5: { answer: 'Option 5' },
            q6: { answer: 'Option 6' },
            q7: { answer: 'Only for Q7', attachmentIds: ['a-q7.txt'] },
        });
        for (let i = 0; i < 7; i++) {
            const subKey = questionAnswerKey(chat.id, many.questionId, `q${i + 1}`);
            expect(messageOf(draftOf(subKey))).toBe('');
            expect(filesOf(subKey)).toHaveLength(0);
        }
    });

    it('keeps per-question rich notes and attachments isolated and clears them on submit', async () => {
        const multi: Question = {
            kind: 'question',
            questionId: 'q-subnotes',
            title: 'First?',
            options: [],
            acceptsNote: true,
            acceptsQuestionNotes: true,
            questions: [
                { id: 'q1', prompt: 'First?', options: [{ id: 'a', label: 'Alpha' }] },
                { id: 'q2', prompt: 'Second?', options: [{ id: 'b', label: 'Beta' }] },
            ],
        };
        const onAnswerQuestions = vi.fn(async () => true);

        function SubNotesAnswering() {
            const ownQuestions = useOwnQuestions(chat, run, multi);

            return (
                <OwnAnswerContext
                    value={{
                        questionId: multi.questionId,
                        own: ownQuestions.own,
                        forQuestion: ownQuestions.forQuestion,
                        noteForQuestion: ownQuestions.noteForQuestion,
                        note: ownQuestions.note,
                        uploading: ownQuestions.uploading,
                    }}
                >
                    <QuestionCard question={multi} at={0} onAnswerQuestions={onAnswerQuestions} />
                </OwnAnswerContext>
            );
        }

        const transport = {
            uploadAttachment: uploads,
            deleteAttachment: vi.fn(async () => undefined),
            getDocsTree: vi.fn(async () => []),
            getProjectFiles: vi.fn(async () => []),
            getSkills: vi.fn(async () => ({ entries: [], tokens: 0, warnings: [] })),
        };
        const store = {
            command: vi.fn(),
            transport,
            skillsRevision: 0,
            selectedProject: { project: { id: 'p', folders: [{ id: 'f1', path: '/Users/dev/web' }] }, taskList: [] },
        };

        await act(async () => {
            root.render(
                <RootStoreProvider value={store as unknown as RootStore}>
                    <SubNotesAnswering />
                </RootStoreProvider>
            );
        });

        const rows = [...container.querySelectorAll<HTMLElement>('[role="row"]')];
        await act(async () => rows[0]!.click());
        await act(async () => rows[1]!.click());

        const trays = [...container.querySelectorAll<HTMLElement>('[data-question-note-tray]')];
        expect(trays).toHaveLength(2);
        // Attach button stays hidden while the inline note is empty.
        expect(container.querySelectorAll('[data-question-note-tray] button')).toHaveLength(0);

        const noteEditor = trays[0]!.querySelector<HTMLElement>('[contenteditable="true"]') as
            | (HTMLElement & { editor: Editor })
            | null;
        expect(noteEditor).not.toBeNull();
        await act(() => {
            noteEditor!.editor.commands.insertContent('Caveat for Q1');
        });
        expect(trays[0]!.querySelectorAll('button')).toHaveLength(1);
        expect(trays[1]!.querySelectorAll('button')).toHaveLength(0);
        const fileInput = trays[0]!.querySelector<HTMLInputElement>('input[type="file"]')!;
        Object.defineProperty(fileInput, 'files', { value: [text('q1-note.txt')], configurable: true });
        await act(async () => {
            fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        });

        await act(async () => button('Next')?.click());

        expect(onAnswerQuestions).toHaveBeenCalledExactlyOnceWith({
            q1: {
                answer: 'Alpha',
                note: { text: 'Caveat for Q1', attachmentIds: ['a-q1-note.txt'] },
            },
            q2: { answer: 'Beta' },
        });
        const q1NoteKey = questionSubNoteKey(chat.id, multi.questionId, 'q1');
        expect(messageOf(draftOf(q1NoteKey))).toBe('');
        expect(filesOf(q1NoteKey)).toHaveLength(0);
    });
});
