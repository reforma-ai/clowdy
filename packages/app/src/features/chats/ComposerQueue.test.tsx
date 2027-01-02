// @vitest-environment happy-dom
import { docMentions } from '@clowdy/components/RichInput';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type RootStore, RootStoreProvider } from '../../stores';
import { busyEnter } from './busyEnter';
import { Composer } from './Composer';
import { queuedLabel } from './ComposerQueue';
import { annotationsOf } from './composerAnnotations';
import { filesOf } from './composerFiles';
import { replyQuoteOf, setReplyQuote } from './composerQuotes';
import { modelStore } from './modelTestKit';

import type { Chat, CommandResult, QueuedMessage, Run, ThreadNotice } from '@clowdy/protocol';
import type { Editor } from '@tiptap/core';
import type { CommandInput } from '../../daemon/transport';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const accepted: CommandResult = { ok: true, requestId: 'request-1', data: {} };
const queued = (id: string, text: string, fields: Partial<QueuedMessage> = {}): QueuedMessage => ({
    id,
    mode: 'queue',
    text,
    content: text,
    createdAt: 0,
    ...fields,
});
const notes = { id: 'a-notes', name: 'notes.txt', mediaType: 'text/plain', size: 5 };
const daemonComments = new Map<string, import('@clowdy/protocol').BrowserAnnotation[]>();
const queuedComments = new Map<string, import('@clowdy/protocol').BrowserAnnotation[]>();
const transport = {
    getAnnotationDraftState: vi.fn(async (_project: string, _key: string) => ({
        revision: daemonComments.has(_key) ? 1 : 0,
        annotations: daemonComments.get(_key) ?? [],
    })),
    getAttachment: vi.fn(async () => new Blob(['file'])),
    getDocsTree: vi.fn(async () => []),
    getProjectFiles: vi.fn(async () => []),
    getSkills: vi.fn(async () => ({ entries: [], tokens: 0, warnings: [] })),
};

let container: HTMLDivElement;
let root: Root;
let sent: CommandInput[];
let chatNumber = 0;

async function mount(chat: Chat, status: Run['status'] = 'running', result: CommandResult = accepted) {
    for (const item of chat.queue ?? []) queuedComments.set(chat.id + ':' + item.id, item.annotations ?? []);
    const command = vi.fn(async (input: CommandInput) => {
        sent.push(input);
        if (result.ok && input.type === 'chat.removeQueued' && input.keepFiles) {
            daemonComments.set(chat.id, queuedComments.get(chat.id + ':' + input.itemId) ?? []);
        }

        return result;
    });
    const store = {
        command,
        transport,
        skillsRevision: 0,
        selectedProject: {
            project: { id: 'p', folders: [{ id: 'f1', path: '/Users/dev/web' }] },
            taskList: [],
            chats: new Map([
                ['c-t', { id: 'c-t', title: 'Fix login', orchestratorRunId: 'r-t' }],
                ['c-t2', { id: 'c-t2', title: 'Check rates', engine: 'codex', orchestratorRunId: 'r-t2' }],
                ['c-t3', { id: 'c-t3', title: 'Review copy', engine: 'claude', orchestratorRunId: 'r-t3' }],
                ['c-unstarted', { id: 'c-unstarted', title: 'Draft thread', engine: 'codex' }],
                ['cht_01MA638H34ZEZ9AB4WXR9ZATBY', { id: 'cht_01MA638H34ZEZ9AB4WXR9ZATBY', title: 'Provider icon' }],
                ['cht_blank', { id: 'cht_blank', title: '   ' }],
            ]),
            runs: new Map([
                ['r-t', { id: 'r-t', engine: 'codex' }],
                ['r-t2', { id: 'r-t2', engine: 'codex' }],
                ['r-t3', { id: 'r-t3', engine: 'claude' }],
            ]),
        },
        ...(await modelStore()),
    };

    await act(async () => {
        root.render(
            <RootStoreProvider value={store as unknown as RootStore}>
                <Composer chat={chat} run={{ id: 'r-1', status } as Run} />
            </RootStoreProvider>
        );
    });
}

function chatWith(queue: QueuedMessage[], fields: Partial<Chat> = {}): Chat {
    return {
        id: `c-queue-${++chatNumber}`,
        projectId: 'p',
        title: 'Chat',
        mode: 'autopilot',
        orchestratorRunId: 'r-1',
        queue,
        createdAt: 0,
        updatedAt: 0,
        ...fields,
    };
}

const previews = () => container.querySelectorAll<HTMLElement>('[aria-label^="Edit: "]');
const previewOf = (label: string) =>
    [...previews()].find(element => element.getAttribute('aria-label') === `Edit: ${label}`)!;
/** The row of a message: the preview is pressed to edit, and the row holds it with the status and the actions. */
const rowOf = (label: string) => previewOf(label).parentElement!;
const buttonIn = (scope: HTMLElement, name: string) =>
    [...scope.querySelectorAll<HTMLButtonElement>('button')].find(
        button => button.getAttribute('aria-label') === name || button.textContent === name
    );
const fieldText = () =>
    (
        container.querySelector<HTMLElement>('[contenteditable="true"]') as HTMLElement & { editor: Editor }
    ).editor.getText();

beforeEach(() => {
    sent = [];
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('the queue in the composer', () => {
    it('retries an uncertain queue removal after reopening and restores its entire message', async () => {
        const doc = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };
        const chat = chatWith([]);
        const annotation = {
            version: 1 as const,
            id: 'note',
            owner: { projectId: 'p', draftId: chat.id },
            comment: 'change',
            page: { url: 'https://example.com', document: doc, frame: doc },
            viewport: { width: 800, height: 600 },
            target: { kind: 'regions' as const, rects: [{ x: 1, y: 2, width: 3, height: 4 }] },
            screenshotId: 'image',
        };
        const attachment = { id: 'file-1', name: 'file.txt', mediaType: 'text/plain', size: 4 };
        const item = queued('q-1', 'Queued words `browser-comment:note`', {
            annotations: [annotation],
            attachments: [attachment],
        });
        await mount({ ...chat, queue: [item] }, 'running', {
            ok: false,
            requestId: 'unsent',
            error: { code: 'unavailable', message: 'Offline' },
        });
        const preview = previewOf('Queued words Comment 1: change');
        expect(preview.textContent).toBe('Queued words Comment 1: change');
        await act(async () => preview.click());
        const first = sent[0];
        expect(annotationsOf(chat.id)).toEqual([]);
        await act(async () => {
            (
                container.querySelector<HTMLElement>('[contenteditable="true"]') as HTMLElement & { editor: Editor }
            ).editor.commands.insertContent('New text');
        });
        act(() => root.unmount());
        root = createRoot(container);
        await mount({ ...chat, queue: [] });
        expect(sent[1]).toEqual(first);
        expect(fieldText()).toContain('Queued words');
        expect(fieldText()).toContain('New text');
        const editor = (
            container.querySelector<HTMLElement>('[contenteditable="true"]') as HTMLElement & { editor: Editor }
        ).editor;
        expect(docMentions(editor.getJSON()).map(item => item.id)).toEqual(['annotation:note']);
        expect(filesOf(chat.id)).toEqual([expect.objectContaining({ attachment })]);
        expect(annotationsOf(chat.id)).toEqual([annotation]);
    });

    it('returns a queued comment to the draft only when removal succeeds', async () => {
        const doc = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };
        const chat = chatWith([]);
        const annotation = {
            version: 1 as const,
            id: 'note',
            owner: { projectId: 'p', draftId: chat.id },
            comment: 'change',
            page: { url: 'https://example.com', document: doc, frame: doc },
            viewport: { width: 800, height: 600 },
            target: { kind: 'regions' as const, rects: [{ x: 1, y: 2, width: 3, height: 4 }] },
            screenshotId: 'image',
        };
        const refusal: CommandResult = {
            ok: false,
            requestId: 'request-1',
            error: { code: 'conflict', message: 'refused' },
        };
        await mount({ ...chat, queue: [queued('q-1', 'Queued', { annotations: [annotation] })] }, 'running', refusal);
        await act(async () => previewOf('Queued').click());
        expect(annotationsOf(chat.id)).toEqual([]);
        await mount({ ...chat, queue: [queued('q-1', 'Queued', { annotations: [annotation] })] });
        await act(async () => previewOf('Queued').click());
        expect(annotationsOf(chat.id)).toEqual([annotation]);
    });
    it('shows a paperclip before the text and uses an icon-only Steer action while busy', async () => {
        await mount(
            chatWith([
                queued('q-1', 'Use the blue one', { mode: 'steer' }),
                queued('q-2', 'Then the footer', { attachments: [notes] }),
                queued('q-3', '', { attachments: [notes, { ...notes, id: 'a-2' }] }),
            ])
        );

        expect(container.querySelector('[aria-label="Queued messages"]')).not.toBeNull();
        expect(previews()).toHaveLength(3);
        expect(rowOf('Use the blue one').textContent).toContain('Steering…');
        expect(buttonIn(rowOf('Use the blue one'), 'Steer')).toBeUndefined();
        const attached = previewOf('Then the footer');
        expect(attached.firstElementChild?.tagName).toBe('svg');
        expect(attached.textContent).toBe('Then the footer');
        expect(attached.getAttribute('aria-description')).toBe('1 file attached');
        const steer = buttonIn(rowOf('Then the footer'), 'Steer');
        expect(steer?.querySelector('svg')).not.toBeNull();
        expect(steer?.textContent).toBe('');
        // A message with only files shows the clip and keeps the count in its accessible name.
        expect(previewOf('2 files').children).toHaveLength(1);
        expect(previewOf('2 files').firstElementChild?.tagName).toBe('svg');
        expect(rowOf('Use the blue one').hasAttribute('data-first')).toBe(true);
        expect(rowOf('Then the footer').hasAttribute('data-first')).toBe(false);
    });

    it('normalizes attachments, chats, and file mentions to plain text in queued previews', async () => {
        const screenshot = {
            id: 'att_01MAA4RPCB8FP3052WSDP860MF',
            name: 'Screenshot.png',
            mediaType: 'image/png',
            size: 128,
        };
        const doc = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };
        const blankComment = {
            version: 1 as const,
            id: 'blank',
            owner: { projectId: 'p', draftId: 'c-queue' },
            comment: '   ',
            page: { url: 'https://example.com', document: doc, frame: doc },
            viewport: { width: 800, height: 600 },
            target: { kind: 'regions' as const, rects: [{ x: 1, y: 2, width: 3, height: 4 }] },
            screenshotId: 'image',
        };

        await mount(
            chatWith([
                queued(
                    'q-att',
                    'Check `attachment:att_01MAA4RPCB8FP3052WSDP860MF:Image 1` and `attachment:a-notes:Attachment 1`',
                    {
                        attachments: [screenshot, notes],
                    }
                ),
                queued(
                    'q-att-adjacent',
                    'Two `attachment:att_01MAA4RPCB8FP3052WSDP860MF:Image 1``attachment:a-notes:Attachment 1``cht_01MA638H34ZEZ9AB4WXR9ZATBY`',
                    {
                        attachments: [screenshot, notes],
                    }
                ),
                queued(
                    'q-att-adjacent-missing',
                    'Keep `` `attachment:att_01MAA4RPCB8FP3052WSDP860MF:Image 1` `` and `attachment:missing:Image 1``attachment:missing2:Image 2`',
                    {
                        attachments: [screenshot],
                    }
                ),
                queued(
                    'q-chat',
                    'Continue `cht_01MA638H34ZEZ9AB4WXR9ZATBY` with cht_01MA638H34ZEZ9AB4WXR9ZATBY, `cht_blank`, cht_blank, and cht_missing'
                ),
                queued(
                    'q-file',
                    'Read @src/booking/price.ts, @"notes/my plan.md", @"/Users/dev/My Folder", @"my docs", and (@src/components/).'
                ),
                queued('q-comment', 'See `browser-comment:blank` and `browser-comment:missing`', {
                    annotations: [blankComment],
                }),
                queued('q-quote', 'Check `quote:qt_1` and `quote:missing`', {
                    quotes: [
                        {
                            id: 'qt_1',
                            kind: 'terminal',
                            label: 'zsh',
                            terminalId: 'trm_1',
                            from: 548,
                            to: 552,
                            text: 'error: Module not found',
                        },
                    ],
                }),
                queued(
                    'q-raw',
                    'Leave `attachment:missing:Image 1`, `@src/a.ts`, ``@src/a.ts``, @"/", @" / ", @clowdy/components, a@b.c, and @decorator'
                ),
                queued('q-fence', '```\n@src/a.ts `cht_01MA638H34ZEZ9AB4WXR9ZATBY`\n```\nthen @src/b.ts'),
                queued('q-tilde', '~~~\n@src/a.ts\n~~~\nthen @src/b.ts'),
                queued('q-quote-fence', '> ```\n> @src/a.ts\n> ```\n\nReply @src/b.ts'),
            ])
        );

        expect(previewOf('Check Image 1 and Attachment 1').textContent).toBe('Check Image 1 and Attachment 1');
        expect(previewOf('Two Image 1 Attachment 1 Provider icon').textContent).toBe(
            'Two Image 1 Attachment 1 Provider icon'
        );
        expect(
            previewOf(
                'Keep `` `attachment:att_01MAA4RPCB8FP3052WSDP860MF:Image 1` `` and `attachment:missing:Image 1``attachment:missing2:Image 2`'
            ).textContent
        ).toBe(
            'Keep `` `attachment:att_01MAA4RPCB8FP3052WSDP860MF:Image 1` `` and `attachment:missing:Image 1``attachment:missing2:Image 2`'
        );
        expect(
            previewOf('Continue Provider icon with Provider icon, `cht_blank`, cht_blank, and cht_missing').textContent
        ).toBe('Continue Provider icon with Provider icon, `cht_blank`, cht_blank, and cht_missing');
        expect(previewOf('Read price.ts, my plan.md, My Folder, my docs, and (components).').textContent).toBe(
            'Read price.ts, my plan.md, My Folder, my docs, and (components).'
        );
        expect(previewOf('See Comment 1 and `browser-comment:missing`').textContent).toBe(
            'See Comment 1 and `browser-comment:missing`'
        );
        expect(previewOf('Check zsh (548-552) and `quote:missing`').textContent).toBe(
            'Check zsh (548-552) and `quote:missing`'
        );
        expect(
            previewOf(
                'Leave `attachment:missing:Image 1`, `@src/a.ts`, ``@src/a.ts``, @"/", @" / ", @clowdy/components, a@b.c, and @decorator'
            ).textContent
        ).toBe(
            'Leave `attachment:missing:Image 1`, `@src/a.ts`, ``@src/a.ts``, @"/", @" / ", @clowdy/components, a@b.c, and @decorator'
        );
        expect(previewOf('```\n@src/a.ts `cht_01MA638H34ZEZ9AB4WXR9ZATBY`\n```\nthen b.ts').textContent).toBe(
            '```\n@src/a.ts `cht_01MA638H34ZEZ9AB4WXR9ZATBY`\n```\nthen b.ts'
        );
        expect(previewOf('~~~\n@src/a.ts\n~~~\nthen b.ts').textContent).toBe('~~~\n@src/a.ts\n~~~\nthen b.ts');
        expect(previewOf('> ```\n> @src/a.ts\n> ```\n\nReply b.ts').textContent).toBe(
            '> ```\n> @src/a.ts\n> ```\n\nReply b.ts'
        );
    });

    it('draws nothing when nothing waits', async () => {
        await mount(chatWith([]));

        expect(container.querySelector('[aria-label="Queued messages"]')).toBeNull();
    });

    it('says why a paused queue holds and how to resume it', async () => {
        await mount(chatWith([queued('q-1', 'Later')], { queuePaused: 'stopped' }), 'cancelled');

        expect(container.querySelector('[role="status"]')?.textContent).toBe(
            'Queue paused after Stop. Use the up arrow on a message to resume.'
        );
        expect(buttonIn(rowOf('Later'), 'Send now')?.querySelector('svg')).not.toBeNull();

        await mount(chatWith([queued('q-1', 'Later')], { queuePaused: 'failed' }), 'failed');

        expect(container.querySelector('[role="status"]')?.textContent).toBe(
            'Queue paused: the reply failed. Use the up arrow on a message to resume.'
        );

        await mount(chatWith([queued('q-1', 'Later')]), 'running');

        expect(container.querySelector('[aria-label="Queued messages"] [role="status"]')).toBeNull();
    });

    it('steers with a queued message and removes one with its files', async () => {
        const chat = chatWith([queued('q-1', 'First'), queued('q-2', 'Second')]);

        await mount(chat);
        await act(async () => buttonIn(rowOf('Second'), 'Steer')!.click());
        await act(async () => buttonIn(rowOf('First'), 'Remove')!.click());

        expect(sent).toEqual([
            { type: 'chat.sendQueued', chatId: chat.id, itemId: 'q-2' },
            { type: 'chat.removeQueued', chatId: chat.id, itemId: 'q-1' },
        ]);
    });

    it('takes a message out to edit it: its words go back into the box and its files with them, uploaded already', async () => {
        const chat = chatWith([queued('q-1', 'Then the footer', { attachments: [notes] })]);

        await mount(chat);
        await act(async () => buttonIn(rowOf('Then the footer'), 'Edit')!.click());

        expect(sent).toEqual([
            {
                type: 'chat.removeQueued',
                requestId: expect.any(String),
                chatId: chat.id,
                itemId: 'q-1',
                keepFiles: true,
            },
        ]);
        expect(fieldText()).toBe('Then the footer');
        expect(filesOf(chat.id)).toEqual([
            expect.objectContaining({ name: 'notes.txt', status: 'ready', attachment: notes }),
        ]);
    });

    describe('the place of an edited message', () => {
        const three = () => [
            queued('q-0', 'Steer', { mode: 'steer' }),
            queued('q-1', 'One'),
            queued('q-2', 'Two'),
            queued('q-3', 'Three'),
        ];
        const edit = (label: string) => act(async () => buttonIn(rowOf(label), 'Edit')!.click());
        const type = (text: string) =>
            act(async () => {
                (
                    container.querySelector<HTMLElement>('[contenteditable="true"]') as HTMLElement & { editor: Editor }
                ).editor.commands.setContent(text);
            });
        const send = () => act(async () => buttonIn(container, 'Send')!.click());
        const sends = () => sent.filter(command => command.type === 'chat.send');

        beforeEach(() => busyEnter.setMode('queue'));
        afterEach(() => busyEnter.setMode('steer'));

        it('goes with the message when it is sent, and not with the one after it', async () => {
            await mount(chatWith(three()));
            await edit('Two');
            await send();
            expect(sends()).toMatchObject([{ text: 'Two', mode: 'queue', queueAfter: ['q-0', 'q-1'] }]);

            await type('Something new');
            await send();
            expect(sends()[1]).toMatchObject({ text: 'Something new' });
            expect(sends()[1]).not.toHaveProperty('queueAfter');
        });

        it('stays when the box is cleared to write the message anew, and goes when the chat is left with an empty box', async () => {
            const chat = chatWith(three());

            await mount(chat);
            await edit('Two');
            await type('');
            await type('Rewritten');
            await send();
            expect(sends()[0]).toMatchObject({ text: 'Rewritten', queueAfter: ['q-0', 'q-1'] });

            await edit('Three');
            await type('');
            await mount(chatWith([]));
            await mount(chat);
            await type('Much later');
            await send();
            expect(sends()[1]).toMatchObject({ text: 'Much later' });
            expect(sends()[1]).not.toHaveProperty('queueAfter');
        });

        it('comes back with the message when the send is refused', async () => {
            const chat = chatWith(three());
            const refusal: CommandResult = {
                ok: false,
                requestId: 'request-1',
                error: { code: 'unavailable', message: 'Not now' },
            };

            await mount(chat);
            await edit('Two');
            await mount(chat, 'running', refusal);
            await send();
            await mount(chat);
            await send();

            expect(sends()).toMatchObject([{ queueAfter: ['q-0', 'q-1'] }, { queueAfter: ['q-0', 'q-1'] }]);
        });
    });

    it('restores a queued reply and its source when editing', async () => {
        const reply = { chatId: 'source', itemId: 'message', role: 'assistant' as const, text: 'Original' };
        const chat = chatWith([queued('q-1', '> Original\n\nWhy?', { reply })]);
        await mount(chat);
        await act(async () => previews()[0].click());

        expect(sent).toEqual([
            {
                type: 'chat.removeQueued',
                requestId: expect.any(String),
                chatId: chat.id,
                itemId: 'q-1',
                keepFiles: true,
            },
        ]);
        expect(replyQuoteOf(chat.id)).toEqual(reply);
        expect(fieldText()).toBe('Why?');
    });

    it('keeps a queued reply in the queue when the composer already has a reply', async () => {
        const reply = { chatId: 'source', itemId: 'message', role: 'assistant' as const, text: 'Original' };
        const chat = chatWith([queued('q-1', '> Original\n\nWhy?', { reply })]);
        setReplyQuote(chat.id, { chatId: 'other', itemId: 'other-message', role: 'user', text: 'Existing' });
        await mount(chat);
        await act(async () => previews()[0].click());

        expect(sent).toEqual([]);
        expect(replyQuoteOf(chat.id)?.text).toBe('Existing');
    });

    it('restores a queued chat mention back into a chat chip when editing', async () => {
        const chat = chatWith([queued('q-1', '`cht_01MA638H34ZEZ9AB4WXR9ZATBY` - this chat runs alongside you')]);

        await mount(chat);
        await act(async () => buttonIn(rowOf('Provider icon - this chat runs alongside you'), 'Edit')!.click());

        const editor = (
            container.querySelector<HTMLElement>('[contenteditable="true"]') as HTMLElement & { editor: Editor }
        ).editor;
        expect(docMentions(editor.getJSON())).toMatchObject([
            {
                id: 'chat:cht_01MA638H34ZEZ9AB4WXR9ZATBY',
                kind: 'chat',
                label: 'Provider icon',
                data: { chatId: 'cht_01MA638H34ZEZ9AB4WXR9ZATBY', title: 'Provider icon' },
            },
        ]);
    });

    it('puts the words of an edited message in front of what is typed', async () => {
        const chat = chatWith([queued('q-1', 'Queued words')]);

        await mount(chat);
        act(() => {
            (
                container.querySelector<HTMLElement>('[contenteditable="true"]') as HTMLElement & { editor: Editor }
            ).editor.commands.insertContent('typed since');
        });
        await act(async () => container.querySelector<HTMLElement>('[aria-label="Edit: Queued words"]')!.click());

        expect(fieldText()).toBe('Queued words\n\ntyped since');
    });

    describe('a compact item', () => {
        const compact = queued('q-c', 'Compact the conversation', { command: 'compact', content: '/compact' });
        const compactRow = () =>
            [...container.querySelectorAll<HTMLElement>('[data-first], [class*="item"]')].find(row =>
                row.textContent?.startsWith('Compact the conversation')
            )!;
        const sendNow = () => buttonIn(compactRow(), 'Send now')!;

        it('reads "Compact the conversation", with nothing to edit, and can be removed', async () => {
            const chat = chatWith([compact, queued('q-1', 'Then this')]);

            await mount(chat);

            expect(compactRow()).toBeDefined();
            expect(container.querySelector('[aria-label="Edit: Compact the conversation"]')).toBeNull();
            expect(buttonIn(compactRow(), 'Edit')).toBeUndefined();
            expect(compactRow().textContent).not.toContain('Steering…');

            await act(async () => buttonIn(compactRow(), 'Remove')!.click());

            expect(sent).toEqual([{ type: 'chat.removeQueued', chatId: chat.id, itemId: 'q-c' }]);
        });

        /** The hint of the stand-in of a Send now that is off, as its tooltip shows it on focus. */
        async function sendNowHint() {
            await act(async () => {
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
                compactRow().querySelector<HTMLElement>('[role="button"][aria-disabled]')!.focus();
            });
            await act(async () => new Promise(resolve => setTimeout(resolve, 0)));

            return document.querySelector('[role="tooltip"]')?.textContent;
        }

        it('cannot be sent now while the orchestrator works, and says when it runs', async () => {
            await mount(chatWith([compact]), 'running');

            expect(sendNow().disabled).toBe(true);
            expect(compactRow().querySelector('[role="button"][aria-disabled]')?.getAttribute('aria-label')).toBe(
                'Send now'
            );
            expect(await sendNowHint()).toBe('Runs when the agent finishes');

            await act(async () => sendNow().click());

            expect(sent).toEqual([]);
        });

        it('in a held queue, says it is sent by hand once the orchestrator has finished', async () => {
            await mount(chatWith([compact], { queuePaused: 'stopped' }), 'running');

            expect(sendNow().disabled).toBe(true);
            expect(await sendNowHint()).toBe('Send it once the agent finishes');
        });

        it('is sent now from a held queue once the orchestrator has finished', async () => {
            const chat = chatWith([compact], { queuePaused: 'stopped' });

            await mount(chat, 'cancelled');

            expect(sendNow().disabled).toBe(false);

            await act(async () => sendNow().click());

            expect(sent).toEqual([{ type: 'chat.sendQueued', chatId: chat.id, itemId: 'q-c' }]);
        });
    });

    describe('a workflow that ended', () => {
        it('waits as one line after the outcome mark, with nothing to edit and none of the long message', async () => {
            await mount(
                chatWith([
                    queued('q-w', 'Workflow wfr_1 (review-change) succeeded after 3 min.\n\nResult: [...]', {
                        from: { kind: 'workflow', runId: 'wfr_1', name: 'review-change', state: 'succeeded' },
                    }),
                ])
            );

            const row = container.querySelector<HTMLElement>('[data-thread]')!;

            expect(row.textContent).toContain('Workflow review-change succeeded');
            expect(row.textContent).not.toContain('Result');
            expect(row.querySelector('svg')).not.toBeNull();
            expect(buttonIn(row, 'Edit')).toBeUndefined();
            expect(buttonIn(row, 'Remove')).toBeDefined();
        });
    });

    it('names the person who wrote an item, when it is somebody else', () => {
        const item = queued('q-a', 'Check it on Safari', { author: { userId: 'u-ana', name: 'Ana Petrova' } });
        const isMe = (userId: string) => userId === 'u-ana';

        expect(queuedLabel(item)).toBe('Ana Petrova: Check it on Safari');
        expect(queuedLabel(item, { isMe })).toBe('Check it on Safari');
    });

    describe('an item a thread sent', () => {
        const notice = queued('q-n', 'Thread "Fix login" finished', {
            from: {
                kind: 'threadNotice',
                threads: [{ chatId: 'c-t', title: 'Fix login', outcome: 'finished', text: 'Done' }],
            },
            // A daemon never puts files on one; the row would not show them anyway.
            attachments: [notes],
        });
        const noticeRow = () => container.querySelector<HTMLElement>('[data-thread]')!;

        it('reads its summary after the thread mark, has nothing to edit and never shows files', async () => {
            await mount(chatWith([notice, queued('q-1', 'Then this')]));

            expect(noticeRow().textContent).toContain('Thread "Fix login" finished');
            expect(noticeRow().querySelector('svg')).not.toBeNull();
            expect(noticeRow().textContent).not.toContain('1 file');
            expect(container.querySelector('[aria-label^="Edit: Thread"]')).toBeNull();
            expect(buttonIn(noticeRow(), 'Edit')).toBeUndefined();
            // The person's own message beside it keeps its Edit.
            expect(buttonIn(rowOf('Then this'), 'Edit')).toBeDefined();
        });

        it('is sent now or removed like any queued message', async () => {
            const chat = chatWith([notice]);

            await mount(chat);
            await act(async () => buttonIn(noticeRow(), 'Steer')!.click());
            await act(async () => buttonIn(noticeRow(), 'Remove')!.click());

            expect(sent).toEqual([
                { type: 'chat.sendQueued', chatId: chat.id, itemId: 'q-n' },
                { type: 'chat.removeQueued', chatId: chat.id, itemId: 'q-n' },
            ]);
        });

        it("draws a thread's message the same way, by its words and the title of the thread that wrote them", async () => {
            await mount(
                chatWith([
                    queued('q-m', 'Use the staging keys', {
                        from: { kind: 'thread', chatId: 'c-t', title: 'Fix login' },
                    }),
                ])
            );

            expect(noticeRow().textContent).toContain('Fix login: Use the staging keys');
            expect(buttonIn(noticeRow(), 'Edit')).toBeUndefined();
        });

        it('opens with the provider mark of a known thread or shared batch, falling back to the outcome when unknown or mixed', async () => {
            const stopped = (outcomes: ThreadNotice['outcome'][]) =>
                queued('q-n', 'Threads stopped', {
                    from: {
                        kind: 'threadNotice',
                        threads: outcomes.map((outcome, index) => ({ chatId: `c-${index}`, title: 'T', outcome })),
                    },
                });
            const markOf = () => noticeRow().querySelector('svg');

            await mount(
                chatWith([
                    queued('q-m', 'Use the keys', { from: { kind: 'thread', chatId: 'c-t', title: 'Fix login' } }),
                ])
            );

            // The chat that wrote runs on Codex (its orchestrator's engine).
            expect(markOf()?.getAttribute('data-provider')).toBe('codex');

            await mount(
                chatWith([queued('q-m', 'Use the keys', { from: { kind: 'thread', chatId: 'gone', title: 'Old' } })])
            );

            expect(markOf()?.hasAttribute('data-provider')).toBe(false);
            expect(markOf()).not.toBeNull();

            // A stopped subthread notice whose chat is known shows its provider mark, like NoticeCard in the stream.
            await mount(
                chatWith([
                    queued('q-n', 'Thread "Fix login" finished', {
                        from: {
                            kind: 'threadNotice',
                            threads: [{ chatId: 'c-t', title: 'Fix login', outcome: 'finished', text: 'Done' }],
                        },
                    }),
                ])
            );

            expect(markOf()?.getAttribute('data-provider')).toBe('codex');
            expect(markOf()?.hasAttribute('data-outcome')).toBe(false);

            // Multiple stopped subthreads on the same provider keep that provider's mark.
            await mount(
                chatWith([
                    queued('q-n', '2 threads stopped', {
                        from: {
                            kind: 'threadNotice',
                            threads: [
                                { chatId: 'c-t', title: 'Fix login', outcome: 'finished', text: 'Done' },
                                { chatId: 'c-t2', title: 'Check rates', outcome: 'finished', text: 'Done' },
                            ],
                        },
                    }),
                ])
            );

            expect(markOf()?.getAttribute('data-provider')).toBe('codex');

            // Multiple stopped subthreads on different providers fall back to the worst outcome mark.
            await mount(
                chatWith([
                    queued('q-n', '2 threads stopped', {
                        from: {
                            kind: 'threadNotice',
                            threads: [
                                { chatId: 'c-t', title: 'Fix login', outcome: 'finished', text: 'Done' },
                                { chatId: 'c-t3', title: 'Review copy', outcome: 'failed', text: 'Oops' },
                            ],
                        },
                    }),
                ])
            );

            expect(markOf()?.hasAttribute('data-provider')).toBe(false);
            expect(markOf()?.getAttribute('data-outcome')).toBe('failed');

            // An unstarted thread (e.g. detached with outcome 'moved') falls back to OutcomeMark, matching NoticeCard.
            await mount(
                chatWith([
                    queued('q-n', 'Thread "Draft thread" moved to root chats', {
                        from: {
                            kind: 'threadNotice',
                            threads: [{ chatId: 'c-unstarted', title: 'Draft thread', outcome: 'moved' }],
                        },
                    }),
                ])
            );

            expect(markOf()?.hasAttribute('data-provider')).toBe(false);
            expect(markOf()?.getAttribute('data-outcome')).toBe('moved');

            // Mixing a known thread with an unknown chat falls back to the worst outcome.
            await mount(
                chatWith([
                    queued('q-n', '2 threads stopped', {
                        from: {
                            kind: 'threadNotice',
                            threads: [
                                { chatId: 'c-t', title: 'Fix login', outcome: 'finished' },
                                { chatId: 'gone', title: 'Old', outcome: 'interrupted' },
                            ],
                        },
                    }),
                ])
            );

            expect(markOf()?.hasAttribute('data-provider')).toBe(false);
            expect(markOf()?.getAttribute('data-outcome')).toBe('interrupted');

            // An empty threads array falls back to OutcomeMark without throwing.
            await mount(
                chatWith([
                    queued('q-n', 'Threads stopped', {
                        from: { kind: 'threadNotice', threads: [] },
                    }),
                ])
            );

            expect(markOf()?.hasAttribute('data-provider')).toBe(false);
            expect(markOf()?.getAttribute('data-outcome')).toBe('finished');

            for (const [outcomes, expected] of [
                [['finished'], 'finished'],
                [['failed'], 'failed'],
                [['interrupted'], 'interrupted'],
                [['finished', 'finished'], 'finished'],
                [['finished', 'interrupted'], 'interrupted'],
                [['finished', 'failed', 'interrupted'], 'failed'],
            ] as const) {
                await mount(chatWith([stopped([...outcomes])]));

                expect(markOf()?.getAttribute('data-outcome')).toBe(expected);
            }
        });
    });
});
