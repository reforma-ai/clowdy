// @vitest-environment happy-dom

import { docMentions } from '@clowdy/components/RichInput';
import { toast } from '@clowdy/components/Toast';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type RootStore, RootStoreProvider } from '../../stores';
import { busyEnter } from './busyEnter';
import { Composer, type ComposerProps } from './Composer';
import { addAnnotationReference, annotationsOf, setAnnotations } from './composerAnnotations';
import { useDraftSender } from './composerBridge';
import { setReplyQuote } from './composerQuotes';
import { modelStore } from './modelTestKit';

import type {
    BrowserAnnotation,
    Chat,
    ChatWorkspace,
    CommandResult,
    DocsTree,
    ProjectFolder,
    Run,
    SkillEntry,
    Task,
} from '@clowdy/protocol';
import type { Editor } from '@tiptap/core';
import type { CommandInput } from '../../daemon/transport';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const newChat = (id: string): Chat => ({
    id,
    projectId: 'p',
    title: 'New chat',
    mode: 'autopilot',
    createdAt: 0,
    updatedAt: 0,
});
const runWith = (status: Run['status']) => ({ id: 'r-1', status }) as Run;
const accepted: CommandResult = { ok: true, requestId: 'request-1', data: {} };
const refused: CommandResult = {
    ok: false,
    requestId: 'request-1',
    error: { code: 'unavailable', message: 'The daemon cannot be reached' },
};
const comment = (chatId: string, id: string): BrowserAnnotation => ({
    version: 1,
    id,
    owner: { projectId: 'p', draftId: chatId },
    comment: `Comment ${id}`,
    page: {
        url: 'https://example.com',
        document: { kind: 'opaque', generation: '12345678-1234-4123-8123-123456789abc' },
        frame: { kind: 'opaque', generation: '12345678-1234-4123-8123-123456789abc' },
    },
    viewport: { width: 800, height: 600 },
    target: { kind: 'regions', rects: [{ x: 1, y: 2, width: 3, height: 4 }] },
    screenshotId: `image-${id}`,
});

const tasks = [
    { id: 't-24', number: 24, key: 'CAR-24', title: 'Rebuild the form as one view', statusId: 'done' },
] as Task[];
const otherChat = { ...newChat('other'), title: 'Review the auth architecture' };
const FOLDERS: ProjectFolder[] = [{ id: 'fld_p', path: '/work/p' }];
const docs: DocsTree = [
    {
        folderId: 'fld_p',
        sources: [
            {
                id: 'documents',
                label: 'Documents',
                root: '.clowdy/docs',
                nodes: [
                    {
                        path: 'decisions',
                        name: 'decisions',
                        kind: 'dir',
                        children: [{ path: 'decisions/pricing.md', name: 'pricing.md', kind: 'file' }],
                    },
                ],
            },
        ],
    },
];
const skill = (name: string, source: SkillEntry['source']): SkillEntry => ({
    id: `${source}:${name}`,
    name,
    source,
    description: `${name} skill`,
    enabled: true,
    tokens: 20,
    engines: [],
});
const skills = [skill('clowdy:orchestrate', 'system'), skill('user:review', 'user')];

let container: HTMLDivElement;
let root: Root;
let sent: CommandInput[];
// Drafts are remembered per chat for the whole session, so each test gets a chat of its own.
let chat: Chat;
let chatNumber = 0;

/** What the pick lists read: the project's tasks, and the daemon's documents, files and skills. */
const findFiles = async (_projectId: string, query: string) =>
    ['src/booking/index.tsx', 'src/booking/price.ts']
        .filter(path => path.includes(query))
        .map(path => ({ folderId: 'fld_p', path }));
const transport = {
    getAnnotationDraftState: vi.fn(async (_project: string, key: string) => ({
        revision: 0,
        annotations: [...annotationsOf(key)],
    })),
    getPromptSuggestion: vi.fn(async () => ({ finishedAt: 123, text: 'Check the result' })),
    getDocsTree: vi.fn(async (): Promise<DocsTree> => docs),
    getProjectFiles: vi.fn(findFiles),
    getSkills: vi.fn(async () => ({ entries: skills, tokens: 0, warnings: [] })),
};

async function mount(
    result: CommandResult | Promise<CommandResult>,
    run?: Run,
    folders = FOLDERS,
    start?: ComposerProps['start'],
    suppressSuggestions = false,
    extra?: React.ReactNode
) {
    const command = vi.fn(async (input: CommandInput) => {
        sent.push(input);
        const response = await result;
        if (input.type === 'chat.send' && input.annotations?.length) {
            const current = annotationsOf(input.chatId);
            const submitted = input.annotations;
            setAnnotations(
                input.chatId,
                response.ok
                    ? current.filter(item => !submitted.some(sent => sent.id === item.id))
                    : [...submitted.filter(item => !current.some(other => other.id === item.id)), ...current]
            );
        }
        return response;
    });
    const store = {
        command,
        transport,
        skillsRevision: 0,
        selectedProject: {
            project: { id: 'p', folders },
            taskList: tasks,
            chatList: [chat, otherChat],
            taskOfKey: (key: string) => tasks.find(task => task.key === key),
            statuses: [{ id: 'done', name: 'Done', category: 'done' }],
        },
        ...(await modelStore()),
    };

    await act(async () => {
        root.render(
            <RootStoreProvider value={store as unknown as RootStore}>
                <Composer
                    chat={start ? undefined : chat}
                    run={run}
                    start={start}
                    suppressSuggestions={suppressSuggestions}
                />
                {extra}
            </RootStoreProvider>
        );
    });
}

const field = () => container.querySelector<HTMLElement>('[contenteditable="true"]')!;
const editor = () => (field() as HTMLElement & { editor: Editor }).editor;
const text = () => editor().getText();
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

function type(value: string) {
    act(() => {
        editor().commands.insertContent(value);
    });
}

/** A space as the editor gets it from any keyboard, also one on the screen that sends no usable keydown. */
function typeSpace() {
    act(() => {
        const { view } = editor();
        const { from, to } = view.state.selection;
        const insert = () => view.state.tr.insertText(' ', from, to);
        if (!view.someProp('handleTextInput', handle => handle(view, from, to, ' ', insert))) view.dispatch(insert());
    });
}

async function press(key: string, shiftKey = false, metaKey = false) {
    await act(async () => {
        field().dispatchEvent(
            new KeyboardEvent('keydown', { key, shiftKey, metaKey, bubbles: true, cancelable: true })
        );
    });
}

beforeEach(() => {
    transport.getProjectFiles.mockImplementation(findFiles);
    transport.getDocsTree.mockImplementation(async () => docs);
    sent = [];
    chat = newChat(`c-${++chatNumber}`);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('Composer', () => {
    it('offers collapse from eight rendered lines, not six or seven', async () => {
        vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{} as DOMRect] as unknown as DOMRectList);
        const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(120);
        await mount(accepted);
        type('Six lines');
        await act(async () => {});
        expect(button('Collapse composer')).toBeNull();

        height.mockReturnValue(140);
        type(' Seven');
        await act(async () => {});
        expect(button('Collapse composer')).toBeNull();

        height.mockReturnValue(160);
        type(' Eight');
        await act(async () => {});
        expect(button('Collapse composer')).not.toBeNull();
        vi.restoreAllMocks();
    });

    it('collapses a long draft and restores it without changing the text', async () => {
        vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{} as DOMRect] as unknown as DOMRectList);
        vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(160);
        await mount(accepted);
        type('A long draft');
        await act(async () => {});

        expect(button('Collapse composer')).not.toBeNull();
        await act(async () => button('Collapse composer')!.click());
        expect(button('Expand composer')?.getAttribute('aria-expanded')).toBe('false');
        expect(text()).toBe('A long draft');
        await act(async () => button('Expand composer')!.click());
        expect(button('Collapse composer')?.getAttribute('aria-expanded')).toBe('true');
        expect(text()).toBe('A long draft');
        vi.restoreAllMocks();
    });

    it('removes the collapse control after a collapsed draft becomes short', async () => {
        vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{} as DOMRect] as unknown as DOMRectList);
        const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(160);
        await mount(accepted);
        type('A long draft');
        await act(async () => {});
        await act(async () => button('Collapse composer')!.click());

        height.mockReturnValue(20);
        await act(async () => {
            editor().commands.clearContent();
        });

        expect(button('Expand composer')).toBeNull();
        expect(button('Collapse composer')).toBeNull();
        expect(text()).toBe('');
        vi.restoreAllMocks();
    });

    it('measures the draft without counting the editor minimum height', async () => {
        vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{} as DOMRect] as unknown as DOMRectList);
        vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
            return this.style.minHeight === '0px' ? (this.textContent ? 160 : 20) : 200;
        });
        await mount(accepted);
        field().style.minHeight = '200px';
        type('A long draft');
        await act(async () => {});
        await act(async () => button('Collapse composer')!.click());
        await act(async () => {
            editor().commands.clearContent();
        });

        expect(button('Collapse composer')).toBeNull();
        expect(button('Expand composer')).toBeNull();
        expect(field().style.minHeight).toBe('200px');
        vi.restoreAllMocks();
    });

    it('focuses the composer when an existing chat opens', async () => {
        chat.orchestratorRunId = 'r-1';
        await mount(accepted, runWith('succeeded'));
        await act(async () => new Promise(requestAnimationFrame));

        expect(document.activeElement).toBe(field());
    });

    it('keeps focus on a control selected immediately after opening a chat', async () => {
        chat.orchestratorRunId = 'r-1';
        const elsewhere = document.body.appendChild(document.createElement('button'));
        await mount(accepted, runWith('succeeded'));
        elsewhere.focus();
        await act(async () => new Promise(requestAnimationFrame));

        expect(document.activeElement).toBe(elsewhere);
        elsewhere.remove();
    });

    it('keeps a selection made immediately after opening a chat', async () => {
        chat.orchestratorRunId = 'r-1';
        await mount(accepted, runWith('succeeded'));
        type('Hello world');
        act(() => editor().commands.setTextSelection({ from: 1, to: 6 }));
        await act(async () => new Promise(requestAnimationFrame));

        expect({
            focus: document.activeElement,
            from: editor().state.selection.from,
            to: editor().state.selection.to,
        }).toEqual({ focus: field(), from: 1, to: 6 });
    });

    it('accepts a completed turn prediction with Tab without sending it', async () => {
        await mount(accepted, runWith('running'));
        await mount(accepted, { ...runWith('succeeded'), finishedAt: 123 });
        expect(container.querySelector('[data-rich-input-suggestion] [data-hotkey]')?.textContent).toBe('Tab');
        await press('Tab');
        expect({
            text: text(),
            sent,
            key: container.querySelector('[data-rich-input-suggestion] [data-hotkey]'),
        }).toEqual({ text: 'Check the result', sent: [], key: null });
    });

    it('accepts a prediction with a typed space, and types a normal space after it', async () => {
        await mount(accepted, runWith('running'));
        await mount(accepted, { ...runWith('succeeded'), finishedAt: 123 });
        typeSpace();
        expect({ text: text(), sent }).toEqual({ text: 'Check the result', sent: [] });
        typeSpace();
        expect({ text: text(), sent }).toEqual({ text: 'Check the result ', sent: [] });
    });

    it('names Space instead of Tab in the hint on a touch screen', async () => {
        vi.spyOn(window, 'matchMedia').mockImplementation(
            query =>
                ({ matches: query === '(pointer: coarse)', addEventListener() {}, removeEventListener() {} }) as never
        );
        await mount(accepted, runWith('running'));
        await mount(accepted, { ...runWith('succeeded'), finishedAt: 123 });
        expect(container.querySelector('[data-rich-input-suggestion] [data-hotkey]')?.textContent).toBe('Space');
        vi.restoreAllMocks();
    });

    it('types a normal space if no prediction is shown', async () => {
        await mount(accepted);
        typeSpace();
        expect({ text: text(), sent }).toEqual({ text: ' ', sent: [] });
    });

    it('does not offer a prediction when opening an already finished chat', async () => {
        await mount(accepted, { ...runWith('succeeded'), finishedAt: 123 });
        await press('Tab');
        expect({ text: text(), sent }).toEqual({ text: '', sent: [] });
    });

    it('offers a prediction that arrives after the completed composer is already usable', async () => {
        let answer!: (value: { finishedAt: number; text: string }) => void;
        transport.getPromptSuggestion.mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    answer = resolve;
                })
        );
        await mount(accepted, runWith('running'));
        await mount(accepted, { ...runWith('succeeded'), finishedAt: 123 });
        expect(text()).toBe('');
        await act(async () => answer({ finishedAt: 123, text: 'Late prediction' }));
        await press('Tab');
        expect({ text: text(), sent }).toEqual({ text: 'Late prediction', sent: [] });
    });

    it('allows a new message while a prediction is pending and ignores its later arrival', async () => {
        let answer!: (value: { finishedAt: number; text: string }) => void;
        transport.getPromptSuggestion.mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    answer = resolve;
                })
        );
        await mount(accepted, runWith('running'));
        await mount(accepted, { ...runWith('succeeded'), finishedAt: 123 });

        type('My message');
        await press('Enter');
        await act(async () => answer({ finishedAt: 123, text: 'Too late' }));
        await press('Tab');
        expect({ text: text(), sent }).toEqual({
            text: '',
            sent: [
                {
                    type: 'chat.send',
                    annotationRevision: 0,
                    requestId: expect.any(String),
                    chatId: chat.id,
                    text: 'My message',
                    mode: 'steer',
                },
            ],
        });
    });

    it('ignores a late prediction after leaving the chat', async () => {
        let answer!: (value: { finishedAt: number; text: string }) => void;
        transport.getPromptSuggestion.mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    answer = resolve;
                })
        );
        await mount(accepted, runWith('running'));
        await mount(accepted, { ...runWith('succeeded'), finishedAt: 123 });
        chat = newChat('different-chat');
        await mount(accepted, { ...runWith('succeeded'), id: 'different-run', finishedAt: 123 });
        await act(async () => answer({ finishedAt: 123, text: 'Too late' }));
        await press('Tab');
        expect({ text: text(), sent }).toEqual({ text: '', sent: [] });
    });

    it('lets normal Tab navigation work if no prediction is shown', async () => {
        await mount(accepted);
        const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
        await act(async () => {
            field().dispatchEvent(tab);
        });
        expect({ prevented: tab.defaultPrevented, text: text(), sent }).toEqual({
            prevented: false,
            text: '',
            sent: [],
        });
    });

    it('dismisses the prediction when the history editor opens', async () => {
        await mount(accepted, runWith('running'));
        await mount(accepted, { ...runWith('succeeded'), finishedAt: 123 });
        await mount(accepted, { ...runWith('succeeded'), finishedAt: 123 }, FOLDERS, undefined, true);
        await mount(accepted, { ...runWith('succeeded'), finishedAt: 123 });
        await press('Tab');
        expect({ text: text(), sent }).toEqual({ text: '', sent: [] });
    });

    it('never restores a dismissed prediction after typing and deleting text', async () => {
        await mount(accepted, runWith('running'));
        await mount(accepted, { ...runWith('succeeded'), finishedAt: 123 });
        type('Own message');
        act(() => editor().commands.clearContent());
        await press('Tab');
        expect({ text: text(), sent }).toEqual({ text: '', sent: [] });
    });

    it('sends the trimmed text to the chat on Enter and empties the field', async () => {
        await mount(accepted);
        type('  Add a cancel button  ');
        await press('Enter');

        expect(sent).toEqual([
            {
                type: 'chat.send',
                annotationRevision: 0,
                requestId: expect.any(String),
                chatId: chat.id,
                text: 'Add a cancel button',
                mode: 'steer',
            },
        ]);
        expect(text()).toBe('');
    });

    it('does not send on Shift+Enter', async () => {
        await mount(accepted);
        type('first line');
        await press('Enter', true);

        expect(sent).toEqual([]);
        expect(text()).toContain('first line');
    });

    it('sends nothing for an empty or blank message', async () => {
        await mount(accepted);
        await press('Enter');
        type('   ');
        await press('Enter');

        expect(sent).toEqual([]);
    });

    it('sends comments without text or mention chips', async () => {
        const first = comment(chat.id, 'first');
        setAnnotations(chat.id, [first]);
        await mount(accepted);
        await press('Enter');
        expect(sent).toMatchObject([
            { type: 'chat.send', annotationRevision: 0, chatId: chat.id, text: '', annotations: [first] },
        ]);
        expect(annotationsOf(chat.id)).toEqual([]);
    });

    it('sends the matching draft through the browser footer action', async () => {
        const first = comment(chat.id, 'footer');
        setAnnotations(chat.id, [first]);
        function Footer() {
            const submit = useDraftSender(chat.id);
            const other = useDraftSender('other-chat');
            return (
                <button type="button" disabled={!submit || !!other} onClick={submit}>
                    Browser send
                </button>
            );
        }
        await mount(accepted, undefined, FOLDERS, undefined, false, <Footer />);
        type('Additional instruction');
        await act(async () => {
            [...container.querySelectorAll('button')].find(node => node.textContent === 'Browser send')!.click();
        });
        expect(sent).toMatchObject([
            { type: 'chat.send', chatId: chat.id, text: 'Additional instruction', annotations: [first] },
        ]);
        expect(annotationsOf(chat.id)).toEqual([]);
    });

    it('keeps the comment when its inline chip is removed and sends the other reference', async () => {
        const chatA = chat;
        const chatB = newChat(chat.id + '-other');
        const first = comment(chat.id, 'first');
        const second = comment(chat.id, 'second');
        setAnnotations(chat.id, [first, second]);
        await mount(accepted);
        await act(async () => {
            addAnnotationReference(chat.id, first);
            addAnnotationReference(chat.id, second);
        });
        expect(docMentions(editor().getJSON()).map(item => item.id)).toEqual(['annotation:first', 'annotation:second']);
        await act(async () => {
            editor().commands.setContent({ type: 'doc', content: [{ type: 'paragraph' }] });
            addAnnotationReference(chat.id, second);
        });
        expect(annotationsOf(chat.id)).toEqual([first, second]);
        chat = chatB;
        const third = comment(chatB.id, 'third');
        setAnnotations(chatB.id, [third]);
        await mount(accepted);
        await act(async () => addAnnotationReference(chatB.id, third));
        expect(docMentions(editor().getJSON()).map(item => item.id)).toEqual(['annotation:third']);
        chat = chatA;
        await mount(accepted);
        expect(docMentions(editor().getJSON()).map(item => item.id)).toEqual(['annotation:second']);
        await press('Enter');
        chat = chatB;
        await mount(accepted);
        await press('Enter');
        expect(sent).toMatchObject([
            { type: 'chat.send', chatId: chatA.id, text: '`browser-comment:second`', annotations: [first, second] },
            { type: 'chat.send', chatId: chatB.id, text: '`browser-comment:third`', annotations: [third] },
        ]);
    });

    it('restores refused comments alongside comments added during the send', async () => {
        let finish!: (result: CommandResult) => void;
        const pending = new Promise<CommandResult>(resolve => {
            finish = resolve;
        });
        const first = comment(chat.id, 'first');
        const later = comment(chat.id, 'later');
        setAnnotations(chat.id, [first]);
        await mount(pending);
        await press('Enter');
        act(() => {
            setAnnotations(chat.id, [later]);
        });
        await act(async () => finish(refused));
        expect(annotationsOf(chat.id)).toEqual([first, later]);
    });

    it('puts the words back when the daemon refuses the message', async () => {
        await mount(refused);
        type('Add a cancel button');
        await press('Enter');

        expect(sent).toHaveLength(1);
        expect(text()).toBe('Add a cancel button');
    });

    it('keeps both the refused words and what was typed since', async () => {
        let refuse!: (result: CommandResult) => void;
        const pending = new Promise<CommandResult>(resolve => {
            refuse = resolve;
        });

        await mount(pending);
        type('first try');
        await press('Enter');
        type('second try');
        await act(async () => refuse(refused));

        expect(text()).toContain('first try');
        expect(text()).toContain('second try');
    });

    it('retries the same pending request after reopening and preserves later text', async () => {
        const uncertain: CommandResult = {
            ok: false,
            requestId: 'unsent',
            error: { code: 'unavailable', message: 'Offline' },
        };
        await mount(uncertain);
        type('first message');
        await press('Enter');
        type('later text');
        const original = sent[0];
        await act(async () => root.render(null));
        await mount(accepted);
        expect(sent).toEqual([original, original]);
        expect(text()).toBe('later text');
        await act(async () => root.render(null));
        await mount(accepted);
        expect(sent).toEqual([original, original]);
        expect(text()).toBe('later text');
    });

    it('does not clear or send when preparation cannot be saved', async () => {
        await mount(accepted);
        type('keep this');
        const failure = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
            throw new Error('quota');
        });
        try {
            await press('Enter');
            expect([text(), sent]).toEqual(['keep this', []]);
        } finally {
            failure.mockRestore();
        }
    });

    it('retries the pending request if saving its successful result fails', async () => {
        let finish!: (result: CommandResult) => void;
        await mount(
            new Promise<CommandResult>(resolve => {
                finish = resolve;
            })
        );
        type('sent once');
        await press('Enter');
        type('later');
        const failure = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
            throw new Error('quota');
        });
        await act(async () => finish(accepted));
        failure.mockRestore();
        const original = sent[0];
        await act(async () => root.render(null));
        await mount(accepted);
        expect(sent).toEqual([original, original]);
        expect(text()).toBe('later');
    });

    it('keeps the attempted reply in the recovered draft after a refusal', async () => {
        setReplyQuote(chat.id, { role: 'assistant', text: 'Earlier message' });
        await mount(refused);
        type('My reply');
        await press('Enter');
        await act(async () => root.render(null));
        await mount(accepted);
        expect(container.querySelector('[role="group"][aria-label^="Replying to"]')?.textContent).toContain(
            'Earlier message'
        );
        expect(text()).toBe('My reply');
        expect(sent).toHaveLength(1);
    });

    it('restores a refusal only once after its first local save fails', async () => {
        let finish!: (result: CommandResult) => void;
        await mount(
            new Promise<CommandResult>(resolve => {
                finish = resolve;
            })
        );
        type('first');
        await press('Enter');
        type('later');
        const failure = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
            throw new Error('quota');
        });
        await act(async () => finish(refused));
        failure.mockRestore();
        await act(async () => root.render(null));
        await mount(refused);
        expect(text()).toBe('first\n\nlater');
        expect(sent).toHaveLength(2);
        await act(async () => root.render(null));
        await mount(refused);
        expect(text()).toBe('first\n\nlater');
        expect(sent).toHaveLength(2);
    });

    it('sends bold text as markdown', async () => {
        await mount(accepted);
        act(() => {
            editor().commands.insertContent([
                { type: 'text', text: 'Make the ' },
                { type: 'text', text: 'title', marks: [{ type: 'bold' }] },
                { type: 'text', text: ' bigger' },
            ]);
        });

        expect(text()).toBe('Make the title bigger');

        await press('Enter');

        expect(sent).toEqual([
            {
                type: 'chat.send',
                annotationRevision: 0,
                requestId: expect.any(String),
                chatId: chat.id,
                text: 'Make the **title** bigger',
                mode: 'steer',
            },
        ]);
    });

    it('sends with the send button and keeps it off while the field is empty', async () => {
        await mount(accepted);

        expect(button('Send')!.disabled).toBe(true);

        type('Hello');
        expect(button('Send')!.disabled).toBe(false);

        await act(async () => button('Send')!.click());

        expect(sent).toEqual([
            {
                type: 'chat.send',
                annotationRevision: 0,
                requestId: expect.any(String),
                chatId: chat.id,
                text: 'Hello',
                mode: 'steer',
            },
        ]);
    });

    it('puts the caret back in the field after the send button, which is off by then', async () => {
        const elsewhere = document.body.appendChild(document.createElement('input'));

        await mount(accepted);
        // The editor takes the caret a moment after it mounts; let that pass before moving it away.
        await act(async () => {
            await new Promise(requestAnimationFrame);
        });
        type('Hello');
        elsewhere.focus();

        expect(document.activeElement).toBe(elsewhere);

        await act(async () => button('Send')!.click());
        elsewhere.remove();

        expect(document.activeElement).toBe(field());
    });

    it('keeps an unsent draft for the chat when it is shown again', async () => {
        await mount(accepted);
        type('half a thought');
        act(() => root.unmount());
        root = createRoot(container);
        await mount(accepted);

        expect(text()).toBe('half a thought');
    });

    describe('mentions', () => {
        const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
        const optionTexts = () => options().map(option => option.textContent ?? '');

        /** Types into the field and waits for the pick list the text opens. */
        const open = async (typed: string) => {
            await act(async () => {
                editor().commands.focus();
                editor().commands.insertContent(typed);
                await new Promise(requestAnimationFrame);
            });
        };

        const choose = async (label: string) => {
            const option = options().find(candidate => candidate.textContent?.includes(label))!;
            const pointer = {
                bubbles: true,
                cancelable: true,
                pointerId: 1,
                pointerType: 'mouse',
                button: 0,
                width: 1,
                height: 1,
                pressure: 0.5,
                detail: 1,
            };

            await act(async () => {
                option.dispatchEvent(new PointerEvent('pointerdown', pointer));
                option.dispatchEvent(new PointerEvent('pointerup', pointer));
                option.dispatchEvent(
                    new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail: 1 })
                );
            });
        };

        it('lists tasks, chats and files after @, and sends a chosen task as its key', async () => {
            await mount(accepted);
            await open('Do @');

            expect(optionTexts()).toEqual([
                expect.stringContaining('CAR-24'),
                expect.stringContaining(otherChat.title),
                expect.stringContaining('index.tsx'),
                expect.stringContaining('price.ts'),
            ]);

            await choose('CAR-24');
            expect(container.querySelector('[data-chip]')?.getAttribute('data-tone')).toBe('success');
            expect(container.querySelector<HTMLElement>('[data-chip]')?.tabIndex).toBe(-1);
            await press('Enter');

            expect(sent).toEqual([
                {
                    type: 'chat.send',
                    annotationRevision: 0,
                    requestId: expect.any(String),
                    chatId: chat.id,
                    text: 'Do CAR-24',
                    mode: 'steer',
                },
            ]);
        });

        it('finds another chat by title, shows its chip, and sends the stable chat reference', async () => {
            await mount(accepted);
            await open('Continue from @auth');

            expect(optionTexts()).toEqual([otherChat.title]);
            await choose(otherChat.title);
            expect(container.querySelector('[data-chip]')?.textContent).toBe(otherChat.title);
            await press('Enter');

            expect(sent).toEqual([
                {
                    type: 'chat.send',
                    annotationRevision: 0,
                    requestId: expect.any(String),
                    chatId: chat.id,
                    text: 'Continue from `other`',
                    mode: 'steer',
                },
            ]);
        });

        it('narrows the list as the person types and sends a file as @path', async () => {
            await mount(accepted);
            await open('Look at @price');

            expect(optionTexts()).toEqual([expect.stringContaining('price.ts')]);

            await choose('price.ts');
            await press('Enter');

            expect(sent).toEqual([
                {
                    type: 'chat.send',
                    annotationRevision: 0,
                    requestId: expect.any(String),
                    chatId: chat.id,
                    text: 'Look at @src/booking/price.ts',
                    mode: 'steer',
                },
            ]);
        });

        it('sends a file under .clowdy/docs as @path from the project folder', async () => {
            transport.getProjectFiles.mockImplementation(async () => [
                { folderId: 'fld_p', path: '.clowdy/docs/decisions/pricing.md' },
            ]);
            await mount(accepted);
            await open('Follow @decisions');
            await choose('pricing.md');
            await press('Enter');

            expect(sent).toEqual([
                {
                    type: 'chat.send',
                    annotationRevision: 0,
                    requestId: expect.any(String),
                    chatId: chat.id,
                    text: 'Follow @.clowdy/docs/decisions/pricing.md',
                    mode: 'steer',
                },
            ]);
        });

        it("lists the files of every folder, sends another folder's by its absolute path, and names the folder in the suggestion", async () => {
            transport.getProjectFiles.mockImplementation(async () => [
                { folderId: 'fld_api', path: 'src/routes/price.ts' },
                { folderId: 'fld_p', path: 'src/booking/price.ts' },
            ]);
            await mount(accepted, undefined, [...FOLDERS, { id: 'fld_api', path: '/work/api' }]);
            await open('Compare @price');

            expect(optionTexts()).toEqual([
                expect.stringMatching(/price\.ts.*api\/src\/routes/),
                expect.stringMatching(/price\.ts.*p\/src\/booking/),
            ]);

            await choose('api/src/routes');
            // A chosen mention is followed by a space.
            type('and ');
            await open('@');
            await choose('p/src/booking');
            await press('Enter');

            expect(sent).toEqual([
                {
                    type: 'chat.send',
                    annotationRevision: 0,
                    requestId: expect.any(String),
                    chatId: chat.id,
                    text: 'Compare @/work/api/src/routes/price.ts and @src/booking/price.ts',
                    mode: 'steer',
                },
            ]);
        });

        describe('in a worktree', () => {
            const worktree = (folderId: string, ready = true): ChatWorkspace => ({
                id: 'wks_1',
                folderId,
                path: `/Users/dev/Clowdy/workspaces/p/ab12cd34/${folderId}`,
                branch: 'clowdy/ab12cd34',
                managed: true,
                ready,
            });

            it("lists the files of the chat's worktree, and sends a path from there, which is the agent's working directory", async () => {
                chat = { ...chat, workspace: worktree('fld_p') };
                transport.getProjectFiles.mockClear();
                await mount(accepted);
                await open('Look at @price');

                expect(transport.getProjectFiles).toHaveBeenCalledWith('p', 'price', 20, 'wks_1');

                await choose('price.ts');
                await press('Enter');

                expect(sent).toEqual([
                    {
                        type: 'chat.send',
                        annotationRevision: 0,
                        requestId: expect.any(String),
                        chatId: chat.id,
                        text: 'Look at @src/booking/price.ts',
                        mode: 'steer',
                    },
                ]);
            });

            it("lists no file while the worktree is not made yet, whatever the folder's own checkout has, and still the tasks", async () => {
                chat = { ...chat, workspace: worktree('fld_p', false) };
                transport.getProjectFiles.mockClear();
                await mount(accepted);
                await open('Do @');

                expect(optionTexts()).toEqual([
                    expect.stringContaining('CAR-24'),
                    expect.stringContaining(otherChat.title),
                ]);
                expect(transport.getProjectFiles).not.toHaveBeenCalled();
            });

            describe('of the new-chat page', () => {
                const page = (workspaceRow?: ChatWorkspace): ComposerProps['start'] => ({
                    projectId: 'p',
                    folderId: 'fld_p',
                    workspace: { mode: 'existing', path: '/work/p-feature' },
                    ...(workspaceRow && { workspaceRow }),
                    onStarted: () => undefined,
                });
                const found: ChatWorkspace = {
                    id: 'wks_found',
                    folderId: 'fld_p',
                    path: '/work/p-feature',
                    branch: 'feature',
                    managed: false,
                    ready: true,
                };

                it('lists the files of the worktree it chose once its row is there, the same place the chat will have', async () => {
                    transport.getProjectFiles.mockClear();
                    await mount(accepted, undefined, FOLDERS, page(found));
                    await open('Look at @price');

                    expect(transport.getProjectFiles).toHaveBeenCalledWith('p', 'price', 20, 'wks_found');
                });

                it("lists the folder's own checkout until the row is there, and for a worktree that is not made yet", async () => {
                    transport.getProjectFiles.mockClear();
                    await mount(accepted, undefined, FOLDERS, page());
                    await open('Look at @price');

                    expect(transport.getProjectFiles).toHaveBeenCalledWith('p', 'price', 20, undefined);
                });
            });

            it("asks for the folder's own checkout for a chat that has no worktree, with no workspace named", async () => {
                transport.getProjectFiles.mockClear();
                await mount(accepted);
                await open('Look at @price');

                expect(transport.getProjectFiles).toHaveBeenCalledWith('p', 'price', 20, undefined);
            });

            it("cites a file of the folder the chat works in from there, and the main folder's by its absolute path, when the chat is in another folder of the project", async () => {
                chat = { ...chat, folderId: 'fld_api', workspace: worktree('fld_api') };
                transport.getProjectFiles.mockImplementation(async () => [
                    { folderId: 'fld_api', path: 'src/routes/price.ts' },
                    { folderId: 'fld_p', path: 'src/booking/price.ts' },
                ]);
                await mount(accepted, undefined, [...FOLDERS, { id: 'fld_api', path: '/work/api' }]);
                await open('Compare @price');
                await choose('api/src/routes');
                type('and ');
                await open('@');
                await choose('p/src/booking');
                await press('Enter');

                expect(sent).toEqual([
                    {
                        type: 'chat.send',
                        annotationRevision: 0,
                        requestId: expect.any(String),
                        chatId: chat.id,
                        text: 'Compare @src/routes/price.ts and @/work/p/src/booking/price.ts',
                        mode: 'steer',
                    },
                ]);
            });
        });

        it('still lists the rest when one source is down', async () => {
            transport.getProjectFiles.mockRejectedValue(new Error('offline'));
            await mount(accepted);
            await open('Do @');

            expect(optionTexts()).toEqual([
                expect.stringContaining('CAR-24'),
                expect.stringContaining(otherChat.title),
            ]);
        });

        it("lists the person's skills after /, not the system ones, and sends the chosen one as the agent's own command", async () => {
            await mount(accepted);
            await open('/');

            expect(optionTexts()).toEqual([expect.stringContaining('/review')]);

            await choose('/review');
            await type('the diff');
            await press('Enter');

            expect(sent).toEqual([
                {
                    type: 'chat.send',
                    annotationRevision: 0,
                    requestId: expect.any(String),
                    chatId: chat.id,
                    text: '/review the diff',
                    mode: 'steer',
                },
            ]);
        });

        it('sends the chosen skill as $name to Codex, which reads skills that way', async () => {
            chat = { ...chat, engine: 'codex' };
            await mount(accepted);
            await open('/');
            await choose('/review');
            await type('the diff');
            await press('Enter');

            expect(sent).toEqual([
                {
                    type: 'chat.send',
                    annotationRevision: 0,
                    requestId: expect.any(String),
                    chatId: chat.id,
                    text: '$review the diff',
                    mode: 'steer',
                },
            ]);
        });

        it('asks for the skills again after a read that failed, not once the skills change', async () => {
            transport.getSkills.mockRejectedValueOnce(new Error('offline'));
            await mount(accepted);
            await open('/');
            await open('r');

            expect(optionTexts()).toEqual([expect.stringContaining('/review')]);
        });

        it('sends the message on Enter when the list found nothing, text after the @ included', async () => {
            await mount(accepted);
            await open('Mail me@home or @zzz');

            expect(options()).toEqual([]);

            await press('Enter');

            expect(sent).toEqual([
                {
                    type: 'chat.send',
                    annotationRevision: 0,
                    requestId: expect.any(String),
                    chatId: chat.id,
                    text: 'Mail me@home or @zzz',
                    mode: 'steer',
                },
            ]);
        });

        it('keeps a mention in the draft when the chat is shown again', async () => {
            await mount(accepted);
            await open('Do @');
            await choose('CAR-24');
            act(() => root.unmount());
            root = createRoot(container);
            await mount(accepted);
            await press('Enter');

            expect(sent).toEqual([
                {
                    type: 'chat.send',
                    annotationRevision: 0,
                    requestId: expect.any(String),
                    chatId: chat.id,
                    text: 'Do CAR-24',
                    mode: 'steer',
                },
            ]);
        });
    });

    describe('pressing the card', () => {
        const mouseDown = async (target: Element) => {
            const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });

            await act(async () => {
                target.dispatchEvent(event);
            });

            return event;
        };
        // The button row has gaps between its controls: space that is not a control.
        const space = () => button('Send')!.parentElement!.parentElement!;

        it("puts the caret in the text when the press lands on the card's own space", async () => {
            await mount(accepted);
            (document.activeElement as HTMLElement | null)?.blur();

            const event = await mouseDown(space());

            expect(event.defaultPrevented).toBe(true);
            expect(document.activeElement).toBe(field());
        });

        it('leaves a press on a control to the control', async () => {
            await mount(accepted, runWith('running'));

            expect((await mouseDown(button('Agent mode')!)).defaultPrevented).toBe(false);
            expect((await mouseDown(button('Stop')!)).defaultPrevented).toBe(false);
        });
    });

    describe('while the orchestrator works', () => {
        it('lets Autopilot change, which applies from the next message', async () => {
            await mount(accepted, runWith('running'));

            expect(button('Agent mode')!.disabled).toBe(false);

            await act(async () => {
                button('Agent mode')!.dispatchEvent(
                    new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })
                );
            });

            expect(sent).toEqual([
                {
                    type: 'chat.setAutopilot',
                    chatId: chat.id,
                    policy: expect.objectContaining({ level: 'off', lastActiveLevel: 'safe' }),
                },
            ]);
        });

        it('updates Autopilot while running without spamming toasts', async () => {
            const info = vi.spyOn(toast, 'info').mockReturnValue('toast-key');

            try {
                await mount(accepted, runWith('running'));
                await act(async () => {
                    button('Agent mode')!.dispatchEvent(
                        new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })
                    );
                });
                expect(info).not.toHaveBeenCalled();

                await act(async () => button('Agent mode')!.click());

                const fullButton = [
                    ...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
                ].find(btn => btn.textContent === 'Autopilot')!;
                await act(async () => fullButton.click());
                expect(info).not.toHaveBeenCalled();
            } finally {
                info.mockRestore();
            }
        });

        it('applies Autopilot slider clicks optimistically while chat.setAutopilot is in flight and rolls back on refusal', async () => {
            let resolveCommand!: (result: CommandResult) => void;
            const pending = new Promise<CommandResult>(resolve => {
                resolveCommand = resolve;
            });
            await mount(pending, runWith('running'));

            await act(async () => button('Agent mode')!.click());
            const popover = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
            const range = popover.querySelector<HTMLElement>('[role="slider"]')!;
            vi.spyOn(range, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 270 } as DOMRect);
            range.setPointerCapture = vi.fn();
            range.hasPointerCapture = vi.fn(() => true);
            range.releasePointerCapture = vi.fn();

            // Click the right stop (Autopilot) and release before the daemon responds.
            await act(async () => {
                range.dispatchEvent(
                    new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: 255 })
                );
            });
            await act(async () => {
                range.dispatchEvent(
                    new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1, clientX: 255 })
                );
            });

            // Heading, slider value, and pill stay on Autopilot instead of snapping back to Copilot.
            expect(popover.querySelector('h3')?.textContent).toBe('Autopilot mode');
            expect(range.getAttribute('aria-valuenow')).toBe('2');
            expect(button('Agent mode')?.textContent).toContain('Autopilot');

            // Refusal rolls the optimistic state back to Copilot.
            await act(async () => {
                resolveCommand(refused);
            });
            expect(popover.querySelector('h3')?.textContent).toBe('Copilot mode');
            expect(range.getAttribute('aria-valuenow')).toBe('1');
            expect(button('Agent mode')?.textContent).toContain('Copilot');
        });

        it('keeps the latest Autopilot pick across rapid out-of-order responses', async () => {
            const resolvers: Array<(result: CommandResult) => void> = [];
            const command = vi.fn((input: CommandInput) => {
                sent.push(input);
                return new Promise<CommandResult>(resolve => {
                    resolvers.push(resolve);
                });
            });
            const store = {
                command,
                transport,
                skillsRevision: 0,
                selectedProject: {
                    project: { id: 'p', folders: FOLDERS },
                    taskList: tasks,
                    chatList: [chat, otherChat],
                    taskOfKey: (key: string) => tasks.find(task => task.key === key),
                    statuses: [{ id: 'done', name: 'Done', category: 'done' }],
                },
                ...(await modelStore()),
            };
            const renderChat = async (currentChat: Chat) => {
                await act(async () => {
                    root.render(
                        <RootStoreProvider value={store as unknown as RootStore}>
                            <Composer chat={currentChat} run={runWith('running')} />
                        </RootStoreProvider>
                    );
                });
            };
            await renderChat(chat);

            await act(async () => button('Agent mode')!.click());
            const popover = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
            const stopButton = (label: string) =>
                [...popover.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent === label)!;

            // Rapidly switch Copilot -> Autopilot -> Manual before either command resolves.
            await act(async () => stopButton('Autopilot').click());
            expect(popover.querySelector('h3')?.textContent).toBe('Autopilot mode');

            await act(async () => stopButton('Manual').click());
            expect(popover.querySelector('h3')?.textContent).toBe('Manual mode');

            // Earlier command resolving or failing must not clobber the newer Manual pick.
            await act(async () => {
                resolvers.shift()?.(accepted);
            });
            expect(popover.querySelector('h3')?.textContent).toBe('Manual mode');

            // Settling the final command and receiving the store update, then an external revert, follows the store.
            await act(async () => {
                resolvers.shift()?.(accepted);
            });
            await renderChat({ ...chat, mode: 'default' });
            expect(popover.querySelector('h3')?.textContent).toBe('Manual mode');

            await renderChat({ ...chat, mode: 'autopilot' });
            expect(popover.querySelector('h3')?.textContent).toBe('Copilot mode');
        });

        it('lets Autopilot change when it is not working', async () => {
            await mount(accepted, runWith('succeeded'));

            expect(button('Agent mode')!.disabled).toBe(false);
        });

        it('turns the send button into Stop while nothing is typed, and Stop cancels the run', async () => {
            await mount(accepted, runWith('running'));

            expect(button('Send')).toBeNull();

            await act(async () => button('Stop')!.click());

            expect(sent).toEqual([{ type: 'run.cancel', runId: 'r-1' }]);
        });

        it('is Send again once something is typed, so a message still reaches the orchestrator', async () => {
            await mount(accepted, runWith('running'));
            type('Use the blue one');

            expect(button('Stop')).toBeNull();

            await act(async () => button('Send')!.click());

            expect(sent).toEqual([
                {
                    type: 'chat.send',
                    annotationRevision: 0,
                    requestId: expect.any(String),
                    chatId: chat.id,
                    text: 'Use the blue one',
                    mode: 'steer',
                },
            ]);
        });

        it('has no Stop for a run that is over', async () => {
            await mount(accepted, runWith('succeeded'));

            expect(button('Stop')).toBeNull();
            expect(button('Send')).not.toBeNull();
        });

        it('stops a run waiting for background work', async () => {
            await mount(accepted, runWith('waiting_background'));

            await act(async () => button('Stop')!.click());

            expect(sent).toEqual([{ type: 'run.cancel', runId: 'r-1' }]);
        });

        it('stays usable while the session waits for background work, offers Stop with nothing typed, and sends a message at once', async () => {
            await mount(accepted, runWith('waiting_background'));

            expect(button('Stop')).not.toBeNull();

            type('How is the test run going?');

            expect(button('Send')).not.toBeNull();

            await act(async () => button('Send')!.click());

            expect(sent).toEqual([
                {
                    type: 'chat.send',
                    annotationRevision: 0,
                    requestId: expect.any(String),
                    chatId: chat.id,
                    text: 'How is the test run going?',
                    mode: 'steer',
                },
            ]);
            expect(text()).toBe('');
        });
    });

    describe('how a message waits for a busy orchestrator', () => {
        const placeholder = () => field().querySelector('[data-placeholder]')?.getAttribute('data-placeholder');

        afterEach(() => busyEnter.setMode('steer'));

        it('steers the running turn on Enter and queues the message for the next turn on Cmd+Enter, by default', async () => {
            await mount(accepted, runWith('running'));
            type('Use the blue one');
            await press('Enter');
            type('Then the footer');
            await press('Enter', false, true);

            expect(sent).toEqual([
                {
                    type: 'chat.send',
                    annotationRevision: 0,
                    requestId: expect.any(String),
                    chatId: chat.id,
                    text: 'Use the blue one',
                    mode: 'steer',
                },
                {
                    type: 'chat.send',
                    annotationRevision: 0,
                    requestId: expect.any(String),
                    chatId: chat.id,
                    text: 'Then the footer',
                    mode: 'queue',
                },
            ]);
            expect(text()).toBe('');
        });

        it('queues on Enter and steers on Cmd+Enter when the setting says to queue', async () => {
            busyEnter.setMode('queue');
            await mount(accepted, runWith('waiting_user'));
            type('Later');
            await press('Enter');
            type('Now');
            await press('Enter', false, true);

            expect(sent.map(input => input.type === 'chat.send' && input.mode)).toEqual(['queue', 'steer']);
        });

        it('sends with the send button the way Enter does', async () => {
            busyEnter.setMode('queue');
            await mount(accepted, runWith('running'));
            type('Later');
            await act(async () => button('Send')!.click());

            expect(sent).toEqual([
                {
                    type: 'chat.send',
                    annotationRevision: 0,
                    requestId: expect.any(String),
                    chatId: chat.id,
                    text: 'Later',
                    mode: 'queue',
                },
            ]);
        });

        const openSendMenu = () => {
            const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
            act(() => void button('Send')!.dispatchEvent(event));

            return event.defaultPrevented;
        };
        const choice = (label: string) =>
            [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item =>
                item.textContent?.startsWith(label)
            );

        it.each([
            { setting: 'steer', pick: 'Add to queue', mode: 'queue' },
            { setting: 'steer', pick: 'Steer', mode: 'steer' },
            { setting: 'queue', pick: 'Steer', mode: 'steer' },
            { setting: 'queue', pick: 'Add to queue', mode: 'queue' },
        ] as const)(
            'sends with "$pick" of the menu of Send when Enter says $setting',
            async ({ setting, pick, mode }) => {
                busyEnter.setMode(setting);
                await mount(accepted, runWith('running'));
                type('Use the blue one');
                expect(openSendMenu()).toBe(true);
                expect(sent).toEqual([]);
                await act(async () => choice(pick)!.click());

                expect(sent).toMatchObject([{ type: 'chat.send', text: 'Use the blue one', mode }]);
                expect(busyEnter.mode).toBe(setting);
                expect(choice(pick)).toBeUndefined();
            }
        );

        const focusedRow = () => document.querySelector('[role="menuitem"][data-focused]');

        it.each([
            { setting: 'steer', metaKey: false, mode: 'steer' },
            { setting: 'steer', metaKey: true, mode: 'queue' },
            { setting: 'queue', metaKey: false, mode: 'queue' },
            { setting: 'queue', metaKey: true, mode: 'steer' },
        ] as const)(
            'keeps the keys of the message box in the menu of Send: $setting, Cmd $metaKey',
            async ({ setting, metaKey, mode }) => {
                busyEnter.setMode(setting);
                await mount(accepted, runWith('running'));
                type('Use the blue one');
                openSendMenu();
                const key = { key: 'Enter', code: 'Enter', metaKey, bubbles: true, cancelable: true };
                await act(async () => {
                    await vi.waitFor(() => expect(focusedRow()).not.toBeNull());
                });
                await act(async () => {
                    const row = focusedRow()!;
                    row.dispatchEvent(new KeyboardEvent('keydown', key));
                    row.dispatchEvent(new KeyboardEvent('keyup', key));
                });

                expect(sent).toMatchObject([{ type: 'chat.send', text: 'Use the blue one', mode }]);
            }
        );

        it('has no menu on Send while the orchestrator is at rest, and closes an open one when the turn ends', async () => {
            await mount(accepted, runWith('running'));
            type('Use the blue one');
            openSendMenu();
            expect(choice('Steer')).toBeDefined();

            await mount(accepted, runWith('succeeded'));
            expect(choice('Steer')).toBeUndefined();
            expect(openSendMenu()).toBe(false);

            await mount(accepted, runWith('running'));
            expect(choice('Steer')).toBeUndefined();
        });

        it('says the message will wait while the orchestrator works, and not while it waits for background work', async () => {
            await mount(accepted, runWith('running'));

            expect(placeholder()).toBe('Queue another message…');

            await mount(accepted, runWith('waiting_background'));

            expect(placeholder()).toBe('Write a message…');
        });
    });
});
