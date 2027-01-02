// @vitest-environment happy-dom
import { plainTextToDoc } from '@clowdy/components/RichInput';
import { classifyBackendWorkspaceRoute } from '@clowdy/protocol';
import { reaction } from 'mobx';
import { act, useEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TransportError } from '../../daemon/transport';
import { type RootStore, RootStoreProvider } from '../../stores';
import { NewChatDrafts } from '../../stores/NewChatDrafts';
import { StreamStore } from '../../stores/StreamStore';
import { Composer } from './Composer';
import { annotationsOf } from './composerAnnotations';
import { saveDraft } from './composerDrafts';
import { filesOf, patchFile, setFiles } from './composerFiles';
import { modelStore } from './modelTestKit';

import type { Attachment, Chat, CommandResult } from '@clowdy/protocol';
import type { Editor } from '@tiptap/core';
import type { CommandInput, Transport } from '../../daemon/transport';
import type { KeyValueStorage } from '../../stores/storage';

/*
 * Sending from the message box when something stands in the way: the new-chat page over the real draft store (`NewChatDrafts`, as `DraftChat` wires
 * it), the checks the box runs with the daemon before a message goes, and the reasons it shows when the message cannot go.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const toasts = vi.hoisted(() => ({
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    show: vi.fn(),
}));
vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));

const made: Chat = { id: 'c-new', projectId: 'p', title: 'New chat', mode: 'autopilot', createdAt: 0, updatedAt: 0 };
const accepted = (data: unknown = {}): CommandResult => ({ ok: true, requestId: 'request-1', data });
/** The daemon could not be reached: nothing says the command did not arrive, so the same request is tried again. */
const unsent: CommandResult = {
    ok: false,
    requestId: 'unsent',
    error: { code: 'unavailable', message: 'The daemon cannot be reached' },
};

let container: HTMLDivElement;
let root: Root;
let sent: CommandInput[];
let started: string[];
let opened: string[];
let uploads: ReturnType<typeof vi.fn>;
let reads: ReturnType<typeof vi.fn>;
let answer: (input: CommandInput) => CommandResult | Promise<CommandResult>;

function memory(): KeyValueStorage {
    const data = new Map<string, string>();
    return { getItem: key => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
}

const fileOf = (file: File, id: string): Attachment => ({ id, name: file.name, mediaType: file.type, size: file.size });

function store() {
    const transport = {
        getAnnotationDraft: vi.fn<Transport['getAnnotationDraft']>().mockResolvedValue({ state: 'unbound' }),
        getAnnotationCaptureStatus: vi.fn(async () => 'active' as const),
        getAnnotationDraftState: vi.fn<Transport['getAnnotationDraftState']>(async (_project, key) => ({
            revision: 0,
            annotations: [...annotationsOf(key)],
        })),
        getDocsTree: vi.fn(async () => []),
        getProjectFiles: vi.fn(async () => []),
        getSkills: vi.fn(async () => ({ entries: [], tokens: 0, warnings: [] })),
        deleteAttachment: vi.fn(async () => undefined),
        getAttachment: reads,
        uploadAttachment: uploads,
        getItems: vi.fn(async () => []),
    };
    return {
        command: vi.fn(async (input: CommandInput) => {
            sent.push(input);
            return answer(input);
        }),
        transport,
        streams: new StreamStore(transport as never),
        skillsRevision: 0,
        selectedProject: { project: { id: 'p', folders: [{ id: 'f1', path: '/Users/dev/web' }] }, taskList: [] },
    };
}

/** The new-chat page as `DraftChat` makes it: the draft is opened by the first edit or file, and the chat by the first message. */
function DraftPage({
    drafts,
    initialId,
    waiting,
    scopeId,
    rekeyBound = false,
}: {
    drafts: NewChatDrafts;
    initialId?: string;
    waiting?: string;
    scopeId: string;
    rekeyBound?: boolean;
}) {
    const [, redraw] = useState(0);
    useEffect(
        () =>
            reaction(
                () => drafts.drafts,
                () => redraw(count => count + 1)
            ),
        [drafts]
    );
    const id = useRef(initialId);
    const [draftId, setDraftId] = useState(initialId);
    const keyOf = (draft: string) => `@new-chat:${scopeId}:${draft}`;
    const open = () => {
        if (!id.current) {
            id.current = drafts.createOrOpen(null, null).id;
            setDraftId(id.current);
        }
        return id.current;
    };
    const journalFor = (draft: string) => ({
        key: keyOf(draft),
        get: () => drafts.get(draft),
        set: (
            operation: Parameters<NewChatDrafts['updateOperation']>[1],
            chat?: Chat,
            firstMessage?: Parameters<NewChatDrafts['updateOperation']>[3],
            attachments?: readonly Attachment[],
            reply?: Parameters<NewChatDrafts['updateOperation']>[5]
        ) => drafts.updateOperation(draft, operation, chat, firstMessage, attachments, reply),
        clearRefused: () => drafts.clearRefused(draft),
        setReply: (reply?: Parameters<NewChatDrafts['updateReply']>[1]) => drafts.updateReply(draft, reply),
    });
    const saved = draftId ? drafts.get(draftId) : undefined;

    return (
        <Composer
            chat={undefined}
            run={undefined}
            start={{
                projectId: 'p',
                draftScopeProjectId: scopeId,
                ...(draftId && { draftKey: keyOf(draftId), draftDoc: saved?.doc, journal: journalFor(draftId) }),
                ensureJournal: () => journalFor(open()),
                onDraftChange: doc => {
                    const draft = open();
                    saveDraft(keyOf(draft), doc);
                    drafts.updateDoc(draft, doc);
                },
                waiting,
                onOpenBoundChat: chatId => opened.push(chatId),
                ...(rekeyBound && {
                    onRekeyBoundDraft: (boundKey: string) => {
                        const oldId = boundKey.slice(`@new-chat:${scopeId}:`.length);
                        const next = oldId ? drafts.rekey(oldId) : undefined;
                        if (!next) return undefined;
                        id.current = next.id;
                        setDraftId(next.id);
                        return { key: keyOf(next.id), journal: journalFor(next.id) };
                    },
                }),
                onStarted: (chatId, key) => {
                    const draft = key?.slice(`@new-chat:${scopeId}:`.length) ?? draftId;
                    if (draft && !drafts.remove(draft)) return false;
                    started.push(chatId);
                    return true;
                },
            }}
        />
    );
}

async function mountPage(
    drafts: NewChatDrafts,
    initialId?: string,
    waiting?: string,
    scopeId = 'p',
    setup?: (root: ReturnType<typeof store>) => void,
    rekeyBound = false
) {
    const root$ = { ...store(), ...(await modelStore()) };
    setup?.(root$);
    await act(async () => {
        root.render(
            <RootStoreProvider value={root$ as unknown as RootStore}>
                <DraftPage
                    drafts={drafts}
                    initialId={initialId}
                    waiting={waiting}
                    scopeId={scopeId}
                    rekeyBound={rekeyBound}
                />
            </RootStoreProvider>
        );
    });
    return root$;
}

async function mountChat(chat: Chat, setup?: (root: ReturnType<typeof store>) => void) {
    const root$ = { ...store(), ...(await modelStore()) };
    setup?.(root$);
    await act(async () => {
        root.render(
            <RootStoreProvider value={root$ as unknown as RootStore}>
                <Composer chat={chat} run={undefined} />
            </RootStoreProvider>
        );
    });
}

// The field is read only while a first message is checked or waits to be sent again, so it is found either way.
const field = () => container.querySelector<HTMLElement>('[contenteditable]')!;
const editor = () => (field() as HTMLElement & { editor: Editor }).editor;
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const tiles = () => [...container.querySelectorAll('[data-slot="attachments"] > *')];
const status = () => container.querySelector('[role="status"]:not([hidden])')?.textContent ?? '';
async function sendTooltip() {
    const trigger =
        container.querySelector<HTMLElement>('[role="button"][aria-disabled][aria-label="Send"]') ?? button('Send')!;
    await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
        trigger.focus();
    });
    await settle();
    const text = document.querySelector('[role="tooltip"]')?.textContent;
    act(() => trigger.blur());
    return text;
}
/** Lets every answer that is already there arrive, as the next turn of the event loop does. */
const settle = () => act(async () => new Promise(resolve => setTimeout(resolve, 0)));

function type(value: string) {
    act(() => {
        editor().commands.insertContent(value);
    });
}

async function pick(...files: File[]) {
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    await act(async () => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();
}

const pressEnter = () =>
    act(async () => {
        field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((done, fail) => {
        resolve = done;
        reject = fail;
    });
    return { promise, resolve, reject };
}

let chatNumber = 0;
const nextChat = (): Chat => ({
    id: `c-recovery-${++chatNumber}`,
    projectId: 'p',
    title: 'Chat',
    mode: 'autopilot',
    createdAt: 0,
    updatedAt: 0,
});

beforeEach(() => {
    sent = [];
    started = [];
    opened = [];
    for (const toast of Object.values(toasts)) toast.mockClear();
    uploads = vi.fn(async (_projectId: string, file: File) => fileOf(file, `a-${file.name}`));
    reads = vi.fn(async () => new Blob(['a']));
    answer = input => (input.type === 'chat.create' ? accepted({ chat: made }) : accepted());
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('the first message of a new chat, over the stored draft', () => {
    it('binds a linked Space’s draft under the destination project while keeping its local journal', async () => {
        const scopeId = '["cloud","backend","user","space"]';
        const drafts = new NewChatDrafts(scopeId, memory());
        const { id } = drafts.createOrOpen(null, null);
        const { transport } = await mountPage(drafts, id, undefined, scopeId, ({ transport }) => {
            transport.getAnnotationDraftState.mockImplementation(async (projectId, draftId) => {
                const url = `/v1/projects/${projectId}/annotation-draft-state?draftId=${encodeURIComponent(draftId)}`;
                if (projectId !== 'p' || !classifyBackendWorkspaceRoute('GET', url, 'http'))
                    throw new TransportError('Unsupported remote workspace route', 400);
                return { revision: 0, annotations: [] };
            });
        });
        type('First message on the other device');
        await pressEnter();
        await settle();
        expect(sent[0]).toMatchObject({
            type: 'chat.create',
            projectId: 'p',
            annotationDraft: { draftId: `@new-chat:p:${id}`, screenshotIds: [] },
        });
        expect(transport.getAnnotationDraftState).toHaveBeenCalledWith('p', `@new-chat:p:${id}`);
        expect(started).toEqual(['c-new']);
        expect(drafts.get(id)).toBeUndefined();
    });

    it.each(['discarded', 'bound'] as const)('keeps unsent text when another window has %s the draft', async state => {
        const drafts = new NewChatDrafts('sidebar', memory());
        const { id } = drafts.createOrOpen(null, null);
        const { transport } = await mountPage(drafts, id, undefined, 'sidebar');
        transport.getAnnotationDraft.mockResolvedValue(state === 'bound' ? { state, chatId: 'c-other' } : { state });
        answer = request =>
            request.type === 'chat.create' && request.annotationDraft
                ? {
                      ok: false,
                      requestId: 'request-1',
                      error: { code: 'conflict', message: 'Draft no longer unbound' },
                  }
                : accepted({ chat: made });
        type('Keep this unsent text');
        await pressEnter();
        await settle();

        expect(sent).toHaveLength(1);
        expect(drafts.get(id)?.operation).toBeUndefined();
        expect(started).toEqual([]);
        expect(editor().getText()).toBe('Keep this unsent text');
    });

    it('opens the chat already created by another window and keeps the unsent draft', async () => {
        const drafts = new NewChatDrafts('p', memory());
        const { id } = drafts.createOrOpen(null, null);
        drafts.updateDoc(id, plainTextToDoc('Still unsent'));
        await mountPage(drafts, id, undefined, 'p', ({ transport }) => {
            transport.getAnnotationDraftState.mockResolvedValue({
                revision: 1,
                annotations: [],
                boundChatId: 'c-other',
            });
        });
        await act(async () => button('Open chat')!.click());
        expect({ opened, sent, draft: drafts.get(id)?.doc }).toEqual({
            opened: ['c-other'],
            sent: [],
            draft: plainTextToDoc('Still unsent'),
        });
    });

    it('rekeys a bound draft without browser comments into a fresh draft so Send keeps working', async () => {
        const drafts = new NewChatDrafts('p', memory());
        const { id } = drafts.createOrOpen(null, null);
        drafts.updateDoc(id, plainTextToDoc('Brand new message'));
        await mountPage(
            drafts,
            id,
            undefined,
            'p',
            ({ transport }) => {
                transport.getAnnotationDraftState.mockImplementation(async (_projectId, draftId) =>
                    draftId === `@new-chat:p:${id}`
                        ? { revision: 0, annotations: [], boundChatId: 'c-other' }
                        : { revision: 0, annotations: [] }
                );
            },
            true
        );
        await settle();

        expect(button('Open chat')).toBeNull();
        expect(button('Send')).not.toBeNull();
        expect(drafts.get(id)).toBeUndefined();
        expect(drafts.drafts).toHaveLength(1);
        const freshId = drafts.drafts[0]!.id;
        expect(freshId).not.toBe(id);

        await act(async () => button('Send')!.click());
        await settle();

        expect(sent).toEqual([
            expect.objectContaining({
                type: 'chat.create',
                annotationDraft: { draftId: `@new-chat:p:${freshId}`, screenshotIds: [] },
            }),
            expect.objectContaining({ type: 'chat.send', chatId: 'c-new', text: 'Brand new message' }),
        ]);
        expect(started).toEqual(['c-new']);
        expect(opened).toEqual([]);
    });

    it('rekeys and sends in one press if a draft becomes bound before Send runs', async () => {
        const drafts = new NewChatDrafts('p', memory());
        const { id } = drafts.createOrOpen(null, null);
        let bound = false;
        await mountPage(
            drafts,
            id,
            undefined,
            'p',
            ({ transport }) => {
                transport.getAnnotationDraftState.mockImplementation(async (_projectId, draftId) =>
                    bound && draftId === `@new-chat:p:${id}`
                        ? { revision: 0, annotations: [], boundChatId: 'c-other' }
                        : { revision: 0, annotations: [] }
                );
            },
            true
        );
        type('Send right after mobile sent the old draft');
        bound = true;

        await pressEnter();
        await settle();

        expect(sent[0]).toMatchObject({ type: 'chat.create' });
        const create = sent[0] as Extract<CommandInput, { type: 'chat.create' }>;
        expect(create.annotationDraft?.draftId).not.toBe(`@new-chat:p:${id}`);
        expect(sent[1]).toMatchObject({
            type: 'chat.send',
            chatId: 'c-new',
            text: 'Send right after mobile sent the old draft',
        });
        expect(started).toEqual(['c-new']);
        expect(toasts.info).not.toHaveBeenCalled();
    });

    it('sends a file with no words, makes the chat and lets go of the draft', async () => {
        const drafts = new NewChatDrafts('p', memory());
        await mountPage(drafts);
        await pick(new File(['png'], 'photo.png', { type: 'image/png' }));
        const [draft] = drafts.drafts;
        expect(draft?.files?.map(file => file.attachment?.id)).toEqual(['a-photo.png']);

        await act(async () => button('Send')!.click());
        await settle();

        expect(sent).toEqual([
            expect.objectContaining({ type: 'chat.create', projectId: 'p' }),
            expect.objectContaining({ type: 'chat.send', chatId: 'c-new', text: '', attachmentIds: ['a-photo.png'] }),
        ]);
        expect(started).toEqual(['c-new']);
        expect(drafts.get(draft!.id)).toBeUndefined();
        expect(toasts.error).not.toHaveBeenCalled();
    });

    it('sends words with a file', async () => {
        const drafts = new NewChatDrafts('p', memory());
        await mountPage(drafts);
        type('Look at this');
        await pick(new File(['a'], 'notes.txt', { type: 'text/plain' }));

        await pressEnter();
        await settle();

        expect(sent).toEqual([
            expect.objectContaining({ type: 'chat.create' }),
            expect.objectContaining({
                type: 'chat.send',
                chatId: 'c-new',
                text: 'Look at this',
                attachmentIds: ['a-notes.txt'],
            }),
        ]);
        expect(started).toEqual(['c-new']);
    });

    it('sends a draft kept from an earlier session whose words were not touched in this one', async () => {
        const storage = memory();
        const before = new NewChatDrafts('p', storage);
        const { id } = before.createOrOpen(null, null);
        const attachment = { id: 'a-kept', name: 'kept.txt', mediaType: 'text/plain', size: 1 };
        before.updateDoc(id, plainTextToDoc('Kept words'));
        before.updateFiles(id, [{ key: 'kept', ...attachment, status: 'ready', attachment }]);
        // A new window reads the draft from storage: the words were never typed in it.
        const drafts = new NewChatDrafts('p', storage);
        await mountPage(drafts, id);
        await settle();

        await act(async () => button('Send')!.click());
        await settle();

        expect(sent).toEqual([
            expect.objectContaining({ type: 'chat.create' }),
            expect.objectContaining({ type: 'chat.send', text: 'Kept words', attachmentIds: ['a-kept'] }),
        ]);
        expect(started).toEqual(['c-new']);
    });

    it('spins while the files are checked, and a second press does not send the message twice', async () => {
        const drafts = new NewChatDrafts('p', memory());
        await mountPage(drafts);
        await pick(new File(['png'], 'photo.png', { type: 'image/png' }));
        const check = deferred<Blob>();
        reads.mockImplementationOnce(() => check.promise);
        const key = `@new-chat:p:${drafts.drafts[0]!.id}`;

        await act(async () => button('Send')!.click());
        expect(button('Send')!.hasAttribute('data-pending')).toBe(true);
        expect(field().getAttribute('contenteditable')).toBe('false');
        await act(async () => button('Send')!.click());
        // A preview that loads meanwhile is not a change of the message.
        act(() => void patchFile(key, filesOf(key)[0]!.key, { preview: 'blob:preview' }));
        await act(async () => check.resolve(new Blob(['png'])));
        await settle();

        expect(reads).toHaveBeenCalledTimes(1);
        expect(sent.map(input => input.type)).toEqual(['chat.create', 'chat.send']);
        expect(started).toEqual(['c-new']);
    });

    it('keeps a file the server lost as a failed tile with the words, and sends once it is uploaded again', async () => {
        const drafts = new NewChatDrafts('p', memory());
        await mountPage(drafts);
        type('With the file');
        await pick(new File(['a'], 'lost.txt', { type: 'text/plain' }));
        reads.mockRejectedValueOnce(new TransportError('Missing', 404));

        await act(async () => button('Send')!.click());
        await settle();

        expect(sent).toEqual([]);
        expect(editor().getText()).toBe('With the file');
        expect(tiles()).toHaveLength(1);
        expect(tiles()[0]!.getAttribute('data-error')).toBe('true');
        expect(await sendTooltip()).toBe('Retry or remove the file that did not upload');
        expect(status()).toBe('');
        expect(toasts.error).toHaveBeenCalledWith(
            expect.objectContaining({ title: 'lost.txt is no longer available' })
        );

        uploads.mockImplementationOnce(async (_projectId: string, file: File) => fileOf(file, 'a-again'));
        await act(async () => button('Retry lost.txt')!.click());
        await settle();
        expect(status()).toBe('');
        await act(async () => button('Send')!.click());
        await settle();

        expect(sent).toEqual([
            expect.objectContaining({ type: 'chat.create' }),
            expect.objectContaining({ type: 'chat.send', text: 'With the file', attachmentIds: ['a-again'] }),
        ]);
    });

    it('keeps the words and the file when the daemon cannot be reached, and the retry repeats the same request', async () => {
        const drafts = new NewChatDrafts('p', memory());
        await mountPage(drafts);
        type('Try me');
        await pick(new File(['a'], 'a.txt', { type: 'text/plain' }));
        const { id } = drafts.drafts[0]!;
        answer = input => (input.type === 'chat.create' ? accepted({ chat: made }) : unsent);

        await pressEnter();
        await settle();

        expect(started).toEqual([]);
        expect(editor().getText()).toBe('Try me');
        expect(tiles()).toHaveLength(1);
        const operation = drafts.get(id)?.operation;
        expect(operation).toMatchObject({ type: 'chat.send', chatId: 'c-new', attachmentIds: ['a-a.txt'] });
        expect(button('Try again')!.disabled).toBe(false);

        answer = () => accepted();
        await act(async () => button('Try again')!.click());
        await settle();

        expect(sent.map(input => input.type)).toEqual(['chat.create', 'chat.send', 'chat.send']);
        expect(sent[2]).toEqual(sent[1]);
        expect(sent[2]).toMatchObject({ requestId: (operation as { requestId: string }).requestId });
        expect(started).toEqual(['c-new']);
        expect(drafts.get(id)).toBeUndefined();
    });

    it('says why a first message waits, in the Send tooltip without adding a status row', async () => {
        const drafts = new NewChatDrafts('p', memory());
        await mountPage(drafts, undefined, "Wait until the folder's worktrees are read");
        expect(status()).toBe('');
        type('Start');
        expect(await sendTooltip()).toBe("Wait until the folder's worktrees are read");
        expect(status()).toBe('');

        await pressEnter();
        await settle();

        expect(sent).toEqual([]);
        expect(editor().getText()).toBe('Start');
    });

    it('says why the message waits for a file that is still going up', async () => {
        const drafts = new NewChatDrafts('p', memory());
        await mountPage(drafts);
        const upload = deferred<Attachment>();
        uploads.mockImplementationOnce(() => upload.promise);
        await pick(new File(['a'], 'slow.txt', { type: 'text/plain' }));

        expect(await sendTooltip()).toBe('Wait until the files are uploaded');
        expect(status()).toBe('');
        type('Send without the file');
        await act(async () => button('Remove slow.txt')!.click());
        expect(tiles()).toHaveLength(0);
        expect(button('Send')!.disabled).toBe(false);
        await act(async () => upload.resolve({ id: 'a-slow', name: 'slow.txt', mediaType: 'text/plain', size: 1 }));
        expect(tiles()).toHaveLength(0);
        await pressEnter();
        await settle();
        expect(sent[1]).toMatchObject({ type: 'chat.send', text: 'Send without the file' });
        expect(sent[1]).not.toHaveProperty('attachmentIds');
    });
});

describe('a message in a chat', () => {
    it('keeps both drafts when the chat changes during file validation', async () => {
        const first = nextChat();
        const second = nextChat();
        const root$ = { ...store(), ...(await modelStore()) };
        const show = (chat: Chat) =>
            root.render(
                <RootStoreProvider value={root$ as unknown as RootStore}>
                    <Composer chat={chat} run={undefined} />
                </RootStoreProvider>
            );
        await act(async () => show(first));
        type('First');
        await pick(new File(['a'], 'a.txt', { type: 'text/plain' }));
        const check = deferred<Blob>();
        reads.mockImplementationOnce(() => check.promise);
        await act(async () => button('Send')!.click());
        await act(async () => show(second));
        type('Second');
        await act(async () => check.resolve(new Blob(['a'])));
        await settle();
        expect(sent).toEqual([]);
        expect(editor().getText()).toBe('Second');
        expect(filesOf(first.id)).toHaveLength(1);
        await act(async () => show(first));
        expect(editor().getText()).toBe('First');
        setFiles(first.id, []);
    });

    it('sends a message once when Enter is pressed again while it is checked', async () => {
        const chat = nextChat();
        await mountChat(chat);
        type('Once');
        await pick(new File(['a'], 'a.txt', { type: 'text/plain' }));
        const check = deferred<Blob>();
        reads.mockImplementationOnce(() => check.promise);

        await pressEnter();
        expect(button('Send')!.hasAttribute('data-pending')).toBe(true);
        await pressEnter();
        await act(async () => check.resolve(new Blob(['a'])));
        await settle();

        expect(reads).toHaveBeenCalledTimes(1);
        expect(sent).toEqual([
            expect.objectContaining({ type: 'chat.send', text: 'Once', attachmentIds: ['a-a.txt'] }),
        ]);
        expect(editor().getText()).toBe('');
    });

    it('is not sent when the person changes it while its files are checked, and says so', async () => {
        const chat = nextChat();
        await mountChat(chat);
        type('First');
        await pick(new File(['a'], 'a.txt', { type: 'text/plain' }));
        const check = deferred<Blob>();
        reads.mockImplementationOnce(() => check.promise);

        await act(async () => button('Send')!.click());
        type(' and more');
        await act(async () => check.resolve(new Blob(['a'])));
        await settle();

        expect(sent).toEqual([]);
        expect(editor().getText()).toBe('First and more');
        expect(filesOf(chat.id)).toHaveLength(1);
        expect(toasts.info).toHaveBeenCalledWith({
            message: 'The message changed while it was being checked, so it was not sent',
        });

        await act(async () => button('Send')!.click());
        await settle();
        expect(sent).toEqual([
            expect.objectContaining({ type: 'chat.send', text: 'First and more', attachmentIds: ['a-a.txt'] }),
        ]);
        setFiles(chat.id, []);
    });

    it('keeps the message when the comment check cannot run, and says to send it again', async () => {
        const chat = nextChat();
        // The check of browser comments fails: the daemon did not answer.
        await mountChat(chat, root => root.transport.getAnnotationDraftState.mockRejectedValue(new Error('Offline')));
        type('Hello');

        await pressEnter();
        await settle();

        expect(sent).toEqual([]);
        expect(editor().getText()).toBe('Hello');
        expect(toasts.error).toHaveBeenCalledWith({
            message: "Couldn't check the browser comments, so the message was not sent. Send it again.",
        });
    });

    it('says a message that did not reach the daemon is waiting, and sends the same request again', async () => {
        const chat = nextChat();
        answer = () => unsent;
        await mountChat(chat);
        type('Are you there?');

        await pressEnter();
        await settle();

        expect(sent).toHaveLength(1);
        expect(await sendTooltip()).toBe('Your last message has not been sent yet; press Send to try again');
        expect(status()).toBe('');
        expect(button('Send')!.disabled).toBe(false);

        answer = () => accepted();
        await act(async () => button('Send')!.click());
        await settle();

        expect(sent).toHaveLength(2);
        expect(sent[1]).toEqual(sent[0]);
        expect(status()).toBe('');
    });
});
