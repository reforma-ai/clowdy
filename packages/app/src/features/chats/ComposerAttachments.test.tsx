// @vitest-environment happy-dom
import { docMentions } from '@clowdy/components/RichInput';
import { MAX_ATTACHMENT_BYTES } from '@clowdy/protocol';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TransportError } from '../../daemon/transport';
import { ATTACHMENT_DRAG_TYPE } from '../../shared/attachmentDrag';
import { type RootStore, RootStoreProvider } from '../../stores';
import { Composer } from './Composer';
import { annotationsOf } from './composerAnnotations';
import { draftOf, saveDraft } from './composerDrafts';
import { filesOf, setFiles } from './composerFiles';
import { modelStore } from './modelTestKit';

import type { Attachment, Chat, CommandResult } from '@clowdy/protocol';
import type { Editor } from '@tiptap/core';
import type { CommandInput } from '../../daemon/transport';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const accepted: CommandResult = { ok: true, requestId: 'request-1', data: {} };
const refused: CommandResult = {
    ok: false,
    requestId: 'request-1',
    error: { code: 'unavailable', message: 'The daemon cannot be reached' },
};

let container: HTMLDivElement;
let root: Root;
let sent: CommandInput[];
// Drafts are remembered per chat for the whole session, so each test gets a chat of its own.
let chat: Chat;
let chatNumber = 0;
let uploads: ReturnType<typeof vi.fn>;
let deletions: ReturnType<typeof vi.fn>;
let reads: ReturnType<typeof vi.fn>;

const sentFile = (file: File, id: string): Attachment => ({
    id,
    name: file.name,
    mediaType: file.type,
    size: file.size,
});

async function mount(
    result: CommandResult | Promise<CommandResult> = accepted,
    page: 'chat' | { projectId: string } = 'chat'
) {
    const transport = {
        uploadAttachment: uploads,
        deleteAttachment: deletions,
        getAttachment: reads,
        getAnnotationDraftState: vi.fn(async (_project: string, key: string) => ({
            revision: 0,
            annotations: [...annotationsOf(key)],
        })),
        getDocsTree: vi.fn(async () => []),
        getProjectFiles: vi.fn(async () => []),
        getSkills: vi.fn(async () => ({ entries: [], tokens: 0, warnings: [] })),
    };
    const command = vi.fn(async (input: CommandInput) => {
        sent.push(input);

        return result;
    });
    const store = {
        command,
        transport,
        skillsRevision: 0,
        selectedProject: { project: { id: 'p', folders: [{ id: 'f1', path: '/Users/dev/web' }] }, taskList: [] },
        ...(await modelStore()),
    };

    await act(async () => {
        root.render(
            <RootStoreProvider value={store as unknown as RootStore}>
                {page === 'chat' ? (
                    <Composer chat={chat} run={undefined} />
                ) : (
                    <Composer
                        chat={undefined}
                        run={undefined}
                        start={{ projectId: page.projectId, onStarted: () => undefined }}
                    />
                )}
            </RootStoreProvider>
        );
    });
}

const field = () => container.querySelector<HTMLElement>('[contenteditable="true"]')!;
const editor = () => (field() as HTMLElement & { editor: Editor }).editor;
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const tiles = () => [...container.querySelectorAll('[data-slot="attachments"] > *')];
/** The line in the card that says why the message is not going. */
const status = async () => {
    const trigger =
        container.querySelector<HTMLElement>('[role="button"][aria-disabled][aria-label="Send"]') ?? button('Send')!;
    await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
        trigger.focus();
    });
    await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
    const text = document.querySelector('[role="tooltip"]')?.textContent;
    act(() => trigger.blur());
    return text;
};

function drag(type: string, transfer: DataTransfer, clientX = 0): DragEvent {
    const event = new DragEvent(type, { bubbles: true, cancelable: true, clientX });
    Object.defineProperties(event, { dataTransfer: { value: transfer }, clientX: { value: clientX } });
    return event;
}

async function pick(...files: File[]) {
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;

    Object.defineProperty(input, 'files', { value: files, configurable: true });
    await act(async () => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
    });
}

beforeEach(() => {
    sent = [];
    chat = {
        id: `c-files-${++chatNumber}`,
        projectId: 'p',
        title: 'New chat',
        mode: 'autopilot',
        createdAt: 0,
        updatedAt: 0,
    };
    uploads = vi.fn(async (_projectId: string, file: File) => sentFile(file, `a-${file.name}`));
    deletions = vi.fn(async () => undefined);
    reads = vi.fn(async () => new Blob(['a']));
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setFiles(chat.id, []);
});

function transfer(): DataTransfer {
    const data = new Map<string, string>();
    return {
        types: [ATTACHMENT_DRAG_TYPE],
        setData: (type: string, value: string) => data.set(type, value),
        getData: (type: string) => data.get(type) ?? '',
        effectAllowed: 'all',
        dropEffect: 'none',
    } as unknown as DataTransfer;
}

describe('Composer files', () => {
    it('keeps six restored attachments from issuing concurrent reads and aborts on unmount', async () => {
        const files = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => {
            const attachment = { id, name: `${id}.txt`, mediaType: 'text/plain', size: 1 };
            return { key: id, ...attachment, status: 'ready' as const, attachment };
        });
        setFiles(chat.id, files);
        let signal: AbortSignal | undefined;
        reads.mockImplementation((_project, _id, next: AbortSignal) => {
            signal = next;
            return new Promise<Blob>((_resolve, reject) =>
                next.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
            );
        });
        await mount();
        expect(reads).toHaveBeenCalledTimes(1);
        await act(async () => root.unmount());
        expect(signal?.aborted).toBe(true);
        expect(reads).toHaveBeenCalledTimes(1);
    });

    it('bounds restored-file checks and cancels an abandoned read', async () => {
        const files = ['a', 'b', 'c'].map(id => {
            const attachment = { id, name: `${id}.txt`, mediaType: 'text/plain', size: 1 };
            return { key: id, ...attachment, status: 'ready' as const, attachment };
        });
        setFiles(chat.id, files);
        let firstSignal: AbortSignal | undefined;
        reads.mockImplementationOnce((_project, _id, signal: AbortSignal) => {
            firstSignal = signal;
            return new Promise<Blob>((_resolve, reject) =>
                signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
            );
        });
        await mount();
        expect(reads).toHaveBeenCalledTimes(1);
        await act(async () => button('Remove a.txt')!.click());
        expect(firstSignal?.aborted).toBe(true);
        expect(reads).toHaveBeenCalledTimes(3);
        expect(filesOf(chat.id).map(file => file.key)).toEqual(['b', 'c']);
    });

    it('shows a loading tile until a restored picture is retrieved', async () => {
        const picture = { id: 'picture', name: 'picture.png', mediaType: 'image/png', size: 1 };
        let finish!: (blob: Blob) => void;
        reads.mockImplementationOnce(() => new Promise<Blob>(resolve => (finish = resolve)));
        setFiles(chat.id, [{ key: 'picture', ...picture, status: 'ready', attachment: picture }]);

        await mount();
        expect(container.querySelector('[data-slot="attachment"]')?.getAttribute('aria-busy')).toBe('true');

        await act(async () => finish(new Blob(['a'], { type: 'image/png' })));
        expect(container.querySelector('[data-slot="attachment"]')?.hasAttribute('aria-busy')).toBe(false);
    });

    it('allows a restored picture to be removed while its preview is still loading', async () => {
        const picture = { id: 'picture', name: 'picture.png', mediaType: 'image/png', size: 1 };
        let finish!: (blob: Blob) => void;
        reads.mockImplementationOnce(() => new Promise<Blob>(resolve => (finish = resolve)));
        setFiles(chat.id, [{ key: 'picture', ...picture, status: 'ready', attachment: picture }]);

        await mount();
        await act(async () => button('Remove picture.png')!.click());
        await act(async () => finish(new Blob(['a'], { type: 'image/png' })));

        expect([tiles().length, deletions.mock.calls.length]).toEqual([0, 1]);
    });

    it('keeps a restored picture removable if its preview cannot be retrieved', async () => {
        const picture = { id: 'picture', name: 'picture.png', mediaType: 'image/png', size: 1 };
        let fail!: (error: Error) => void;
        reads.mockImplementationOnce(() => new Promise<Blob>((_resolve, reject) => (fail = reject)));
        setFiles(chat.id, [{ key: 'picture', ...picture, status: 'ready', attachment: picture }]);

        await mount();
        await act(async () => fail(new Error('offline')));
        expect(container.querySelector('[data-slot="attachment"]')?.hasAttribute('aria-busy')).toBe(false);
        await act(async () => button('Remove picture.png')!.click());
        expect(tiles().length).toBe(0);
    });

    it('keeps the daemon file if its removal cannot be saved', async () => {
        await mount();
        await pick(new File(['a'], 'a.txt', { type: 'text/plain' }));
        const failure = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
            throw new Error('quota');
        });
        try {
            await act(async () => button('Remove a.txt')!.click());
            expect([filesOf(chat.id), deletions.mock.calls]).toEqual([[], []]);
        } finally {
            failure.mockRestore();
        }
    });

    it('retains a restored file when its availability check is temporarily unavailable', async () => {
        const attachment = { id: 'a-1', name: 'a.txt', mediaType: 'text/plain', size: 1 };
        setFiles(chat.id, [{ key: 'one', ...attachment, status: 'ready', attachment }]);
        reads.mockRejectedValueOnce(new TransportError('Unavailable', 503));
        await mount();
        expect(filesOf(chat.id).map(file => file.status)).toEqual(['ready']);
        expect(deletions).not.toHaveBeenCalled();
    });

    it('keeps a file when the availability check temporarily fails', async () => {
        await mount();
        await pick(new File(['a'], 'a.txt', { type: 'text/plain' }));
        reads.mockRejectedValueOnce(new Error('Offline'));
        await act(async () => button('Send')!.click());
        expect([sent, filesOf(chat.id).map(file => file.status)]).toEqual([[], ['ready']]);
        await act(async () => button('Send')!.click());
        expect(sent).toHaveLength(1);
    });

    it('keeps an attachment that expired after upload as a failed tile to retry, with the message in the draft', async () => {
        await mount();
        await pick(new File(['a'], 'a.txt', { type: 'text/plain' }));
        act(() => editor().commands.insertContent('Keep this message'));
        reads.mockRejectedValueOnce(new TransportError('Missing', 404));
        await act(async () => button('Send')!.click());
        expect([sent, filesOf(chat.id).map(file => [file.status, file.error]), field().textContent]).toEqual([
            [],
            [['error', 'The file is no longer on the server']],
            'Keep this message',
        ]);
        expect(button('Send')!.disabled).toBe(true);
        expect(await status()).toBe('Retry or remove the file that did not upload');
        await act(async () => button('Retry a.txt')!.click());
        await act(async () => button('Send')!.click());
        expect(sent[0]).toMatchObject({ text: 'Keep this message', attachmentIds: ['a-a.txt'] });
    });
    it('marks a missing restored file failed, without touching the other files', async () => {
        const missing = { id: 'missing', name: 'missing.txt', mediaType: 'text/plain', size: 1 };
        const present = { id: 'present', name: 'present.txt', mediaType: 'text/plain', size: 1 };
        setFiles(chat.id, [
            { key: 'missing', ...missing, status: 'ready', attachment: missing },
            { key: 'present', ...present, status: 'ready', attachment: present },
        ]);
        reads.mockRejectedValueOnce(new TransportError('Missing', 404));
        await mount();
        expect(filesOf(chat.id).map(file => [file.key, file.status])).toEqual([
            ['missing', 'error'],
            ['present', 'ready'],
        ]);
        expect(deletions).not.toHaveBeenCalled();
        // Nothing to upload it from again: the tile can only be removed, and the box says so.
        expect(button('Retry missing.txt')).toBeNull();
        expect(await status()).toBe('Remove the file that is no longer available, or attach it again');
        await act(async () => button('Remove missing.txt')!.click());
        await act(async () => button('Send')!.click());
        expect(sent[0]).toMatchObject({ attachmentIds: ['present'] });
    });
    it('keeps an interrupted upload restored without its source as a failed tile to remove', async () => {
        setFiles(chat.id, [{ key: 'interrupted', name: 'a.txt', mediaType: 'text/plain', size: 1, status: 'error' }]);
        await mount();
        expect(tiles()).toHaveLength(1);
        expect(tiles()[0]!.getAttribute('data-error')).toBe('true');
        expect(button('Send')!.disabled).toBe(true);
        await act(async () => button('Remove a.txt')!.click());
        expect([filesOf(chat.id), tiles()]).toEqual([[], []]);
    });
    it('keeps later files when the pending message succeeds', async () => {
        let finish!: (result: CommandResult) => void;
        await mount(
            new Promise<CommandResult>(resolve => {
                finish = resolve;
            })
        );
        await pick(new File(['a'], 'first.txt', { type: 'text/plain' }));
        await act(async () => button('Send')!.click());
        await pick(new File(['b'], 'later.txt', { type: 'text/plain' }));
        await act(async () => finish(accepted));
        expect(filesOf(chat.id).map(file => file.attachment?.id)).toEqual(['a-later.txt']);
        expect(sent).toEqual([
            {
                type: 'chat.send',
                requestId: expect.any(String),
                chatId: chat.id,
                text: '',
                attachmentIds: ['a-first.txt'],
                annotationRevision: 0,
                mode: 'steer',
            },
        ]);
    });

    it('restores refused files before files added while sending and retains them after reopening', async () => {
        let finish!: (result: CommandResult) => void;
        await mount(
            new Promise<CommandResult>(resolve => {
                finish = resolve;
            })
        );
        await pick(new File(['a'], 'first.txt', { type: 'text/plain' }));
        act(() => editor().commands.insertContent('first'));
        await act(async () => button('Send')!.click());
        await pick(new File(['b'], 'later.txt', { type: 'text/plain' }));
        act(() => editor().commands.insertContent('later'));
        await act(async () => finish(refused));
        expect(filesOf(chat.id).map(file => file.attachment?.id)).toEqual(['a-first.txt', 'a-later.txt']);
        expect(editor().getText()).toContain('first');
        expect(editor().getText()).toContain('later');
        await act(async () => root.render(null));
        await mount();
        expect(filesOf(chat.id).map(file => file.attachment?.id)).toEqual(['a-first.txt', 'a-later.txt']);
        expect(sent).toHaveLength(1);
    });

    it('keeps a reordered pending upload in order after reopening and sending', async () => {
        let finish!: (attachment: Attachment) => void;
        const slow = new File(['a'], 'slow.txt', { type: 'text/plain' });
        uploads.mockImplementationOnce(
            () =>
                new Promise<Attachment>(resolve => {
                    finish = resolve;
                })
        );
        await mount();
        await pick(slow, new File(['bb'], 'fast.txt', { type: 'text/plain' }));
        const data = transfer();
        const [first, second] = tiles();
        await act(async () => {
            first.dispatchEvent(drag('dragstart', data));
            second.dispatchEvent(drag('drop', data, 1));
            finish(sentFile(slow, 'a-slow.txt'));
        });
        await act(async () => root.render(null));
        await mount();
        await act(async () => button('Send')!.click());
        expect(sent[0]).toMatchObject({ attachmentIds: ['a-fast.txt', 'a-slow.txt'] });
    });

    it('sends a dropped reference to the same file after reordering and reopening', async () => {
        uploads.mockImplementation(async (_projectId: string, file: File) =>
            sentFile(file, file.name === 'first.txt' ? 'att_first' : 'att_second')
        );
        await mount();
        await pick(
            new File(['a'], 'first.txt', { type: 'text/plain' }),
            new File(['bb'], 'second.txt', { type: 'text/plain' })
        );
        const reference = transfer();
        await act(async () => {
            tiles()[0].dispatchEvent(drag('dragstart', reference));
            field().dispatchEvent(drag('drop', reference));
        });
        const reorder = transfer();
        await act(async () => {
            tiles()[0].dispatchEvent(drag('dragstart', reorder));
            tiles()[1].dispatchEvent(drag('drop', reorder, 1));
        });
        await act(async () => root.render(null));
        await mount();
        await act(async () => button('Send')!.click());
        expect(sent[0]).toMatchObject({
            text: '`attachment:att_first:Attachment 1`',
            attachmentIds: ['att_second', 'att_first'],
        });
    });

    it('removes the reference when its attachment is removed', async () => {
        await mount();
        await pick(new File(['a'], 'first.txt', { type: 'text/plain' }));
        const reference = transfer();
        await act(async () => {
            tiles()[0].dispatchEvent(drag('dragstart', reference));
            field().dispatchEvent(drag('drop', reference));
        });
        await act(async () => button('Remove first.txt')!.click());
        expect([filesOf(chat.id).length, editor().getText().trim()]).toEqual([0, '']);
    });

    it('copies a dragged attachment into another chat text and removes the reference with its copy', async () => {
        uploads.mockImplementation(async (projectId: string, file: File) =>
            sentFile(file, projectId === 'p-source' ? 'att_source' : 'att_copy')
        );
        await mount(accepted, { projectId: 'p-source' });
        await pick(new File(['a'], 'one.txt', { type: 'text/plain' }));
        const data = transfer();
        act(() => tiles()[0].dispatchEvent(drag('dragstart', data)));
        await mount(accepted, { projectId: 'p-target' });
        await act(async () => field().dispatchEvent(drag('drop', data)));
        expect([
            filesOf('@new-chat:p-source').length,
            filesOf('@new-chat:p-target').length,
            docMentions(editor().getJSON()).map(mention => ({ id: mention.id, label: mention.label })),
        ]).toEqual([1, 1, [{ id: filesOf('@new-chat:p-target')[0].key, label: 'Attachment 1' }]]);
        await act(async () => button('Remove one.txt')!.click());
        expect([
            filesOf('@new-chat:p-source').length,
            filesOf('@new-chat:p-target').length,
            editor().getText().trim(),
        ]).toEqual([1, 0, '']);
        setFiles('@new-chat:p-source', []);
        setFiles('@new-chat:p-target', []);
    });

    it('sends the copied file id in the target message and leaves the source attached', async () => {
        uploads.mockImplementation(async (projectId: string, file: File) =>
            sentFile(file, projectId === 'p-source-send' ? 'att_source' : 'att_copy')
        );
        await mount(accepted, { projectId: 'p-source-send' });
        await pick(new File(['a'], 'one.txt', { type: 'text/plain' }));
        const data = transfer();
        act(() => tiles()[0].dispatchEvent(drag('dragstart', data)));
        await mount();
        await act(async () => field().dispatchEvent(drag('drop', data)));
        await act(async () => button('Send')!.click());
        expect([filesOf('@new-chat:p-source-send').length, sent[0]]).toEqual([
            1,
            expect.objectContaining({ text: '`attachment:att_copy:Attachment 1`', attachmentIds: ['att_copy'] }),
        ]);
        setFiles('@new-chat:p-source-send', []);
    });

    it('inserts the chip when the target creates its first new-chat journal', async () => {
        await mount(accepted, { projectId: 'p-source-journal' });
        await pick(new File(['a'], 'one.txt', { type: 'text/plain' }));
        const data = transfer();
        act(() => tiles()[0].dispatchEvent(drag('dragstart', data)));
        const targetKey = '@new-chat:p-target-journal:draft';
        const journal = { key: targetKey, get: () => undefined, set: () => true };
        const store = {
            command: vi.fn(async () => accepted),
            transport: {
                uploadAttachment: uploads,
                deleteAttachment: deletions,
                getAttachment: reads,
                getAnnotationDraftState: vi.fn(async (_project: string, key: string) => ({
                    revision: 0,
                    annotations: [...annotationsOf(key)],
                })),
                getDocsTree: vi.fn(async () => []),
                getProjectFiles: vi.fn(async () => []),
                getSkills: vi.fn(async () => ({ entries: [], tokens: 0, warnings: [] })),
            },
            selectedProject: { project: { id: 'p', folders: [{ id: 'f1', path: '/fixture' }] }, taskList: [] },
            ...(await modelStore()),
        };
        function NewDraft() {
            const [created, setCreated] = useState(false);
            return (
                <Composer
                    chat={undefined}
                    run={undefined}
                    start={{
                        projectId: 'p-target-journal',
                        onStarted: () => undefined,
                        ...(created && { draftKey: targetKey, draftDoc: draftOf(targetKey), journal }),
                        ensureJournal: () => {
                            setCreated(true);
                            return journal;
                        },
                        onDraftChange: doc => saveDraft(targetKey, doc),
                    }}
                />
            );
        }
        await act(async () =>
            root.render(
                <RootStoreProvider value={store as unknown as RootStore}>
                    <NewDraft />
                </RootStoreProvider>
            )
        );
        await act(async () => field().dispatchEvent(drag('drop', data)));
        expect([filesOf(targetKey).length, docMentions(editor().getJSON()).map(mention => mention.id)]).toEqual([
            1,
            [filesOf(targetKey)[0].key],
        ]);
        setFiles('@new-chat:p-source-journal', []);
        setFiles(targetKey, []);
    });

    it('does not insert a chip if saving the copied file fails', async () => {
        await mount(accepted, { projectId: 'p-source-storage' });
        await pick(new File(['a'], 'one.txt', { type: 'text/plain' }));
        const data = transfer();
        act(() => tiles()[0].dispatchEvent(drag('dragstart', data)));
        await mount(accepted, { projectId: 'p-target-storage' });
        const failure = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
            throw new Error('storage full');
        });
        await act(async () => field().dispatchEvent(drag('drop', data)));
        failure.mockRestore();
        expect([
            filesOf('@new-chat:p-source-storage').length,
            filesOf('@new-chat:p-target-storage')[0]?.status,
            docMentions(editor().getJSON()),
        ]).toEqual([1, 'error', []]);
        setFiles('@new-chat:p-source-storage', []);
        setFiles('@new-chat:p-target-storage', []);
    });

    it('does not insert a chip if the source read fails', async () => {
        await mount(accepted, { projectId: 'p-source-failure' });
        await pick(new File(['a'], 'one.txt', { type: 'text/plain' }));
        const sourceKey = '@new-chat:p-source-failure';
        setFiles(
            sourceKey,
            filesOf(sourceKey).map(file => ({ ...file, source: undefined }))
        );
        const data = transfer();
        act(() => tiles()[0].dispatchEvent(drag('dragstart', data)));
        await mount(accepted, { projectId: 'p-target-failure' });
        reads.mockRejectedValueOnce(new Error('offline'));
        await act(async () => field().dispatchEvent(drag('drop', data)));
        expect([
            filesOf(sourceKey).length,
            filesOf('@new-chat:p-target-failure').length,
            docMentions(editor().getJSON()),
        ]).toEqual([1, 0, []]);
        setFiles(sourceKey, []);
        setFiles('@new-chat:p-target-failure', []);
    });

    it('keeps a failed upload tied to its chip until the failed file is removed', async () => {
        let fail!: (error: Error) => void;
        uploads.mockImplementation((projectId: string, file: File) =>
            projectId === 'p-source-slow'
                ? Promise.resolve(sentFile(file, 'att_source'))
                : new Promise<Attachment>((_resolve, reject) => {
                      fail = reject;
                  })
        );
        await mount(accepted, { projectId: 'p-source-slow' });
        await pick(new File(['a'], 'one.txt', { type: 'text/plain' }));
        const data = transfer();
        act(() => tiles()[0].dispatchEvent(drag('dragstart', data)));
        await mount(accepted, { projectId: 'p-target-slow' });
        await act(async () => field().dispatchEvent(drag('drop', data)));
        expect(docMentions(editor().getJSON())).toHaveLength(1);
        await act(async () => fail(new Error('offline')));
        expect([filesOf('@new-chat:p-target-slow')[0]?.status, docMentions(editor().getJSON()).length]).toEqual([
            'error',
            1,
        ]);
        await act(async () => button('Remove one.txt')!.click());
        expect([
            filesOf('@new-chat:p-source-slow').length,
            filesOf('@new-chat:p-target-slow').length,
            docMentions(editor().getJSON()),
            deletions.mock.calls,
        ]).toEqual([1, 0, [], []]);
        setFiles('@new-chat:p-source-slow', []);
        setFiles('@new-chat:p-target-slow', []);
    });

    it('does not insert a reference when the copied file is already present', async () => {
        await mount(accepted, { projectId: 'p-source-duplicate' });
        await pick(new File(['a'], 'one.txt', { type: 'text/plain' }));
        const data = transfer();
        act(() => tiles()[0].dispatchEvent(drag('dragstart', data)));
        await mount(accepted, { projectId: 'p-target-duplicate' });
        await pick(new File(['a'], 'one.txt', { type: 'text/plain' }));
        await act(async () => field().dispatchEvent(drag('drop', data)));
        expect([filesOf('@new-chat:p-target-duplicate').length, editor().getText().trim()]).toEqual([1, '']);
        setFiles('@new-chat:p-source-duplicate', []);
        setFiles('@new-chat:p-target-duplicate', []);
    });

    it('does not copy into a different chat when a delayed source read finishes', async () => {
        let finish!: (blob: Blob) => void;
        reads.mockImplementation(() => new Promise<Blob>(resolve => (finish = resolve)));
        await mount(accepted, { projectId: 'p-source-delay' });
        await pick(new File(['a'], 'one.txt', { type: 'text/plain' }));
        const sourceKey = '@new-chat:p-source-delay';
        setFiles(
            sourceKey,
            filesOf(sourceKey).map(file => ({ ...file, source: undefined }))
        );
        const data = transfer();
        act(() => tiles()[0].dispatchEvent(drag('dragstart', data)));
        await mount(accepted, { projectId: 'p-target-delay' });
        await act(async () => field().dispatchEvent(drag('drop', data)));
        await mount(accepted, { projectId: 'p-other-delay' });
        await act(async () => finish(new Blob(['a'])));
        expect([
            filesOf('@new-chat:p-target-delay').length,
            filesOf('@new-chat:p-other-delay').length,
            editor().getText().trim(),
        ]).toEqual([0, 0, '']);
        setFiles(sourceKey, []);
        setFiles('@new-chat:p-target-delay', []);
        setFiles('@new-chat:p-other-delay', []);
    });

    it('does not create a target copy when the composer unmounts during a source read', async () => {
        let finish!: (blob: Blob) => void;
        reads.mockImplementation(() => new Promise<Blob>(resolve => (finish = resolve)));
        await mount(accepted, { projectId: 'p-source-unmount' });
        await pick(new File(['a'], 'one.txt', { type: 'text/plain' }));
        const sourceKey = '@new-chat:p-source-unmount';
        setFiles(
            sourceKey,
            filesOf(sourceKey).map(file => ({ ...file, source: undefined }))
        );
        const data = transfer();
        act(() => tiles()[0].dispatchEvent(drag('dragstart', data)));
        await mount(accepted, { projectId: 'p-target-unmount' });
        await act(async () => field().dispatchEvent(drag('drop', data)));
        await act(async () => root.render(null));
        await act(async () => finish(new Blob(['a'])));
        expect([filesOf(sourceKey).length, filesOf('@new-chat:p-target-unmount').length]).toEqual([1, 0]);
        setFiles(sourceKey, []);
        setFiles('@new-chat:p-target-unmount', []);
    });

    it('copies a dragged attachment to another project without removing the original', async () => {
        await mount(accepted, { projectId: 'p-copy-one' });
        await pick(new File(['a'], 'one.txt', { type: 'text/plain' }));
        const data = transfer();
        act(() => tiles()[0].dispatchEvent(drag('dragstart', data)));
        await mount(accepted, { projectId: 'p-copy-two' });
        await act(async () => {
            container.querySelector('[data-chat-composer]')!.dispatchEvent(drag('drop', data));
        });
        expect([
            filesOf('@new-chat:p-copy-one').map(file => file.name),
            filesOf('@new-chat:p-copy-two').map(file => file.name),
            deletions.mock.calls,
        ]).toEqual([['one.txt'], ['one.txt'], []]);
        expect(uploads.mock.calls.map(call => call[0])).toEqual(['p-copy-one', 'p-copy-two']);
        setFiles('@new-chat:p-copy-one', []);
        setFiles('@new-chat:p-copy-two', []);
    });

    it('uploads what is picked at once and shows a tile for each', async () => {
        await mount();
        await pick(new File(['a'], 'a.txt', { type: 'text/plain' }), new File(['bb'], 'b.log', { type: 'text/plain' }));

        expect(uploads).toHaveBeenCalledTimes(2);
        expect(uploads.mock.calls.map(call => (call[1] as File).name)).toEqual(['a.txt', 'b.log']);
        expect(tiles()).toHaveLength(2);
        expect(filesOf(chat.id).map(file => file.status)).toEqual(['ready', 'ready']);
    });

    it('sends the files with no text, and empties the box', async () => {
        await mount();

        expect(button('Send')!.disabled).toBe(true);

        await pick(new File(['a'], 'a.txt', { type: 'text/plain' }));

        expect(button('Send')!.disabled).toBe(false);

        await act(async () => button('Send')!.click());

        expect(sent).toEqual([
            {
                type: 'chat.send',
                requestId: expect.any(String),
                chatId: chat.id,
                text: '',
                attachmentIds: ['a-a.txt'],
                annotationRevision: 0,
                mode: 'steer',
            },
        ]);
        expect(tiles()).toHaveLength(0);
    });

    it('sends the files with the text', async () => {
        await mount();
        await pick(new File(['a'], 'a.txt', { type: 'text/plain' }));
        act(() => {
            editor().commands.insertContent('Look at this');
        });
        await act(async () => button('Send')!.click());

        expect(sent).toEqual([
            {
                type: 'chat.send',
                requestId: expect.any(String),
                chatId: chat.id,
                text: 'Look at this',
                attachmentIds: ['a-a.txt'],
                annotationRevision: 0,
                mode: 'steer',
            },
        ]);
    });

    it('holds the message back while a file is going up, and says why', async () => {
        let finish: (attachment: Attachment) => void = () => undefined;
        const file = new File(['a'], 'slow.txt', { type: 'text/plain' });

        uploads.mockImplementationOnce(
            () =>
                new Promise<Attachment>(resolve => {
                    finish = resolve;
                })
        );
        await mount();
        await pick(file);

        expect(button('Send')!.disabled).toBe(true);
        expect(filesOf(chat.id)[0]?.status).toBe('uploading');
        // A disabled button takes no pointer, so the reason sits on a stand-in that does (and that the keyboard reaches).
        expect(container.querySelector('[role="button"][aria-label="Send"]')).not.toBeNull();

        await act(async () => finish(sentFile(file, 'a-slow')));

        expect(button('Send')!.disabled).toBe(false);
        expect(container.querySelector('[role="button"][aria-label="Send"]')).toBeNull();
    });

    it('keeps a file that did not upload as a tile to retry or remove, and holds the message until then', async () => {
        const file = new File(['a'], 'bad.txt', { type: 'text/plain' });

        uploads.mockRejectedValueOnce(new Error('The file is over the limit'));
        await mount();
        await pick(file);

        expect(filesOf(chat.id)[0]).toMatchObject({ status: 'error', error: 'The file is over the limit' });
        expect(button('Send')!.disabled).toBe(true);

        await act(async () => button('Retry bad.txt')?.click());

        expect(uploads).toHaveBeenCalledTimes(2);
        expect(filesOf(chat.id)[0]?.status).toBe('ready');
        expect(button('Send')!.disabled).toBe(false);
    });

    it('takes a tile off, and tells the daemon to drop a file it holds', async () => {
        await mount();
        await pick(new File(['a'], 'a.txt', { type: 'text/plain' }));
        await act(async () => button('Remove a.txt')!.click());

        expect(tiles()).toHaveLength(0);
        expect(deletions).toHaveBeenCalledWith('p', 'a-a.txt');
    });

    it('does not take a file over the limit, nor the same file twice', async () => {
        const big = new File(['x'], 'big.bin');

        Object.defineProperty(big, 'size', { value: MAX_ATTACHMENT_BYTES + 1 });
        await mount();
        await pick(big, new File(['a'], 'a.txt'));
        await pick(new File(['a'], 'a.txt'));

        expect(uploads).toHaveBeenCalledTimes(1);
        expect(tiles()).toHaveLength(1);
    });

    it('gives the files back when the daemon refuses the message', async () => {
        await mount(refused);
        await pick(new File(['a'], 'a.txt', { type: 'text/plain' }));
        await act(async () => button('Send')!.click());

        expect(sent).toHaveLength(1);
        expect(filesOf(chat.id).map(file => file.name)).toEqual(['a.txt']);
        expect(tiles()).toHaveLength(1);
    });

    it('takes a file pasted into the message box before the text that came with it', async () => {
        await mount();

        const file = new File(['a'], 'copied.png', { type: 'image/png' });
        const paste = new Event('paste', { bubbles: true, cancelable: true });

        // What Finder puts on the clipboard for a copied file: the file, and its name as text.
        Object.defineProperty(paste, 'clipboardData', {
            value: {
                files: [file],
                items: [],
                types: ['Files', 'text/plain'],
                getData: (type: string) => (type === 'text/plain' ? 'copied.png' : ''),
            },
        });
        await act(async () => void field().dispatchEvent(paste));

        expect(paste.defaultPrevented).toBe(true);
        expect(uploads).toHaveBeenCalledTimes(1);
        expect(tiles()).toHaveLength(1);
        expect(editor().getText()).toBe('');
    });

    it("cites a file pasted from the project's folder by its path, and attaches one from anywhere else", async () => {
        await mount();

        window.desktop = {
            platform: 'darwin',
            readClipboardFiles: async () => [
                { path: '/Users/dev/web/src/a.ts', name: 'a.ts', kind: 'file' },
                { path: '/Users/dev/Downloads/report.pdf', name: 'report.pdf', kind: 'file' },
            ],
        } as unknown as typeof window.desktop;

        try {
            const paste = new Event('paste', { bubbles: true, cancelable: true });

            Object.defineProperty(paste, 'clipboardData', {
                value: {
                    files: [new File(['a'], 'a.ts'), new File(['r'], 'report.pdf')],
                    items: [],
                    types: ['Files'],
                    getData: () => '',
                },
            });
            await act(async () => void field().dispatchEvent(paste));

            // A text node has no attrs, so a mention is read only where the node can carry them.
            const chips = (editor().getJSON().content ?? [])
                .flatMap(block => block.content ?? [])
                .flatMap(node => ('attrs' in node && node.type === 'composerMention' ? [node.attrs?.data] : []));

            expect(chips).toEqual([{ path: 'src/a.ts' }]);
            expect(uploads.mock.calls.map(call => (call[1] as File).name)).toEqual(['report.pdf']);
            expect(tiles()).toHaveLength(1);
        } finally {
            delete window.desktop;
        }
    });

    it('keeps the files of the new-chat page per project, because a file belongs to the project it was uploaded to', async () => {
        await mount(accepted, { projectId: 'p-one' });
        await pick(new File(['a'], 'one.txt', { type: 'text/plain' }));

        expect(tiles()).toHaveLength(1);

        await mount(accepted, { projectId: 'p-two' });

        expect(tiles()).toHaveLength(0);

        await pick(new File(['b'], 'two.txt', { type: 'text/plain' }));

        expect(uploads.mock.calls.map(call => [call[0], (call[1] as File).name])).toEqual([
            ['p-one', 'one.txt'],
            ['p-two', 'two.txt'],
        ]);

        await mount(accepted, { projectId: 'p-one' });

        expect(tiles()).toHaveLength(1);
        expect(filesOf('@new-chat:p-one').map(file => file.name)).toEqual(['one.txt']);
        setFiles('@new-chat:p-one', []);
        setFiles('@new-chat:p-two', []);
    });

    it('keeps the files of a chat for when it is shown again', async () => {
        await mount();
        await pick(new File(['a'], 'a.txt', { type: 'text/plain' }));
        act(() => root.unmount());
        root = createRoot(container);
        await mount();

        expect(tiles()).toHaveLength(1);
    });

    it('lets you step through all attached images in the lightbox', async () => {
        await mount();
        await pick(
            new File(['a'], 'first.png', { type: 'image/png' }),
            new File(['b'], 'second.png', { type: 'image/png' }),
            new File(['c'], 'notes.txt', { type: 'text/plain' })
        );

        await act(async () => button('first.png')!.click());

        const thumbs = () => [...document.body.querySelectorAll<HTMLButtonElement>('[data-slot="lightbox-thumb"]')];
        expect(thumbs().map(item => item.getAttribute('aria-label'))).toEqual(['first.png', 'second.png']);
        expect(thumbs()[0]?.getAttribute('aria-current')).toBe('true');

        await act(async () => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        });

        expect(thumbs()[1]?.getAttribute('aria-current')).toBe('true');

        await act(async () => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
    });
});
