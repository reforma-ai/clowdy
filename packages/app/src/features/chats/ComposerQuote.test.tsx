// @vitest-environment happy-dom
import { docToPlainText, emptyComposerDoc } from '@clowdy/components/RichInput';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type RootStore, RootStoreProvider } from '../../stores';
import { UserBubble } from '../../stream/UserBubble';
import { ChatDropZone } from './ChatDropZone';
import { Composer, type ComposerHandle } from './Composer';
import { codeQuote, fileQuoteReference, terminalQuoteReference } from './codeQuote';
import {
    appendTextIntoComposer,
    mentionFilesIntoComposer,
    quoteIntoComposer,
    quoteReferenceIntoComposer,
} from './composerBridge';
import { draftOf, messageOf, newChatDraftKey, saveDraft } from './composerDrafts';
import { FILE_REFERENCE_DRAG_TYPE } from './fileReferences';
import { modelStore } from './modelTestKit';
import { TASK_REFERENCE_DRAG_TYPE } from './taskReferences';

import type { Chat } from '@clowdy/protocol';
import type { Editor } from '@tiptap/core';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Reply from a message: `ComposerHandle.quote` adds the quote to the end of this chat's draft, in the real editor, and puts the caret in an empty paragraph
 * under it, so what is typed there is sent after a blank line and is not a part of the quote.
 */

const transport = {
    getAnnotationDraftState: vi.fn(async () => ({ revision: 0, annotations: [] })),
    getDocsTree: vi.fn(async () => []),
    getProjectFiles: vi.fn(async () => []),
    getSkills: vi.fn(async () => ({ entries: [], tokens: 0, warnings: [] })),
};

let container: HTMLDivElement;
let root: Root;
let handle: ComposerHandle | null;
// Drafts are remembered per chat for the whole session, so each test gets a chat of its own.
let chat: Chat;
let chatNumber = 0;

async function mount(props: { chat?: Chat; projectId?: string } = { chat }) {
    const store = {
        command: vi.fn(async () => ({ ok: true, requestId: 'request-1', data: {} })),
        transport,
        skillsRevision: 0,
        selectedProject: {
            project: { id: 'p', folders: [{ id: 'f1', path: '/Users/dev/web' }] },
            taskList: [],
            statuses: [],
            taskOfKey: () => undefined,
        },
        ...(await modelStore()),
    };

    await act(async () => {
        root.render(
            <RootStoreProvider value={store as unknown as RootStore}>
                <ChatDropZone onFiles={vi.fn()}>
                    <Composer
                        ref={value => {
                            handle = value;
                        }}
                        chat={props.chat}
                        run={undefined}
                        start={props.projectId ? { projectId: props.projectId, onStarted: () => undefined } : undefined}
                    />
                </ChatDropZone>
            </RootStoreProvider>
        );
    });
}

const field = () => container.querySelector<HTMLElement>('[contenteditable="true"]')!;
const editor = () => (field() as HTMLElement & { editor: Editor }).editor;
/** What the field holds, as it would be sent, with a hard break shown as the newline it is. */
const written = () => docToPlainText(editor().getJSON()).replaceAll('  \n', '\n');
const quote = (text: string) => act(async () => handle!.quote(text));
const atEnd = () =>
    editor().state.selection.empty && editor().state.selection.from === editor().state.doc.content.size - 1;
/** The text of the paragraph the caret is in: empty for the line under a quote. */
const caretLine = () => editor().state.selection.$from.parent.textContent;
/** What the message box would send, and what the stream then draws for it: the same Markdown as a message the person wrote. */
const sent = () => messageOf(editor().getJSON());
const drawn = (text: string) => renderToStaticMarkup(<UserBubble text={text} at={0} />);

function type(value: string) {
    act(() => {
        editor().commands.insertContent(value);
    });
}

beforeEach(() => {
    // A chat that has run does not take the focus when it is drawn, as the new-chat page does.
    chat = {
        id: `c-${++chatNumber}`,
        projectId: 'p',
        title: 'New chat',
        mode: 'autopilot',
        orchestratorRunId: 'r-1',
        createdAt: 0,
        updatedAt: 0,
    };
    handle = null;
    saveDraft(newChatDraftKey('p'), emptyComposerDoc());
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

it('turns a typed quote marker after Shift+Enter into a quote and sends the next paragraph separately', async () => {
    await mount();
    const nextLine = () =>
        act(() => {
            field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
        });

    type('Before');
    nextLine();
    type('>');
    act(() => {
        const { view } = editor();
        const { from, to } = view.state.selection;
        view.someProp('handleTextInput', handler => handler(view, from, to, ' ', () => view.state.tr.insertText(' ')));
    });
    type('Use the blue one');
    nextLine();
    type('Why?');

    expect(field().querySelector('blockquote')?.textContent).toBe('Use the blue one');
    expect(sent()).toBe('Before\n\n> Use the blue one\n\nWhy?');
});

describe('ComposerHandle.quote', () => {
    it('preserves trailing line breaks and blank paragraphs when appending a quote', async () => {
        await mount();
        type('Unfinished');
        act(() => {
            editor().commands.setHardBreak();
            editor().commands.setHardBreak();
            editor().commands.splitBlock();
        });
        const before = structuredClone(editor().getJSON().content!);
        await quote('quoted');
        expect(editor().getJSON().content?.slice(0, before.length)).toEqual(before);
        expect(written()).toContain('Unfinished\n\n\n\n\n\n> quoted');
    });

    it('undoes and redoes quote insertion without losing the earlier edit history', async () => {
        await mount();
        type('Unfinished');
        act(() => editor().commands.setHardBreak());
        const before = editor().getJSON();
        await quote('quoted');
        const after = editor().getJSON();
        act(() => editor().commands.undo());
        expect(editor().getJSON()).toEqual(before);
        act(() => editor().commands.redo());
        expect(editor().getJSON()).toEqual(after);
        act(() => editor().commands.undo());
        act(() => editor().commands.undo());
        expect(editor().getJSON()).not.toEqual(before);
    });

    it('puts the quote in the field and in the draft of the chat', async () => {
        await mount();
        await quote('Use the blue one');

        expect(written()).toBe('> Use the blue one\n\n');
        expect(docToPlainText(draftOf(chat.id)).replaceAll('  \n', '\n')).toBe('> Use the blue one\n\n');
    });

    it('focuses the field with the caret at the end, on the line under the quote', async () => {
        await mount();

        const elsewhere = document.createElement('button');
        document.body.append(elsewhere);
        elsewhere.focus();
        expect(document.activeElement).toBe(elsewhere);

        await quote('one\ntwo');
        elsewhere.remove();

        expect(document.activeElement).toBe(field());
        expect(atEnd()).toBe(true);
        expect(caretLine()).toBe('');
    });

    it('sends the quote alone when nothing is typed under it, with no blank line left over', async () => {
        await mount();
        await quote('Use the blue one');

        expect(sent()).toBe('> Use the blue one');
    });

    it('sends what the person types next after a blank line, so it is not a part of the quote', async () => {
        await mount();
        await quote('Use the blue one');
        type('Why?');

        expect(sent()).toBe('> Use the blue one\n\nWhy?');
        expect(caretLine()).toBe('Why?');
    });

    it('draws the sent text as a quote and a reply after it, not as one quote with the reply in it', async () => {
        await mount();
        await quote('Use the blue one');
        type('Why?');

        const out = drawn(sent());

        // The reply is outside the blockquote; it was inside it when it followed the quote on the very next line.
        expect(out.match(/<blockquote/g)).toHaveLength(1);
        expect(out.slice(out.indexOf('</blockquote>'))).toContain('Why?');
        expect(out.slice(0, out.indexOf('</blockquote>'))).not.toContain('Why?');
    });

    it('adds the quote after the words that are there, and the caret goes to the end though it was at the start', async () => {
        await mount();
        type('Please look');
        act(() => {
            editor().commands.setTextSelection(1);
        });
        await quote('the footer');

        expect(written()).toBe('Please look\n\n> the footer\n\n');
        expect(atEnd()).toBe(true);

        type('Is it fixed?');

        expect(sent()).toBe('Please look\n\n> the footer\n\nIs it fixed?');
    });

    it('stacks a second quote under the first, with a blank line between, and keeps the caret at the end', async () => {
        await mount();
        await quote('first');
        await quote('second');

        expect(written()).toBe('> first\n\n> second\n\n');
        expect(atEnd()).toBe(true);
        expect(caretLine()).toBe('');

        type('Both');

        expect(sent()).toBe('> first\n\n> second\n\nBoth');
        expect(drawn(sent()).match(/<blockquote/g)).toHaveLength(2);
    });

    it('quotes after a reply that is typed under an earlier quote', async () => {
        await mount();
        await quote('first');
        type('Yes');
        await quote('second');

        expect(sent()).toBe('> first\n\nYes\n\n> second');
        expect(atEnd()).toBe(true);
    });

    it('quotes into the draft of the chat that is open, not of another', async () => {
        const other = `c-other-${chatNumber}`;

        await mount();
        await quote('here');

        expect(docToPlainText(draftOf(other))).toBe('');
    });

    it('does nothing for a quote of blanks: the draft stays and the field is not focused', async () => {
        await mount();
        type('words');
        act(() => field().blur());
        await quote('  \n ');

        expect(written()).toBe('words');
        expect(document.activeElement).not.toBe(field());
    });

    it('works on the new-chat page, into the draft of its project', async () => {
        await mount({ projectId: 'p' });
        act(() => field().blur());
        await quote('A line to build on');

        expect(written()).toBe('> A line to build on\n\n');
        expect(docToPlainText(draftOf(newChatDraftKey('p'))).replaceAll('  \n', '\n')).toBe('> A line to build on\n\n');
        expect(document.activeElement).toBe(field());
        expect(atEnd()).toBe(true);
    });
});

describe('plain text from the side panel', () => {
    it('adds a separate paragraph to the draft without a quote', async () => {
        await mount();
        type('Existing draft');

        expect(await act(async () => appendTextIntoComposer('Resolve the merge conflicts'))).toBe(true);
        expect(written()).toBe('Existing draft\n\nResolve the merge conflicts');
        expect(document.activeElement).toBe(field());
    });
});

describe('a quote of code from the side panel, through the door the box registers (composerBridge)', () => {
    const selected = { from: 3, to: 4, text: '    const a = 1;\n    b();' };

    it('puts the path, the lines and the words in the draft, keeps their indentation and puts the caret under them', async () => {
        await mount();

        expect(await act(async () => quoteIntoComposer(codeQuote('src/a.ts', selected)))).toBe(true);

        expect(written()).toBe('> `src/a.ts:3-4`\n> ```ts\n>     const a = 1;\n>     b();\n> ```\n\n');
        expect(docToPlainText(draftOf(chat.id)).replaceAll('  \n', '\n')).toBe(written());
        expect(document.activeElement).toBe(field());
        expect(atEnd()).toBe(true);
        expect(caretLine()).toBe('');
    });

    it('is sent as a quote with a code block in it, and what is typed under it stays out of the quote', async () => {
        await mount();
        await act(async () => quoteIntoComposer(codeQuote('src/a.ts', selected)));
        type('Why is b called?');

        const out = drawn(sent());
        const quoted = out.slice(0, out.indexOf('</blockquote>'));

        expect(sent()).toBe(
            '> `src/a.ts:3-4`  \n> ```ts  \n>     const a = 1;  \n>     b();  \n> ```\n\nWhy is b called?'
        );
        expect(out.match(/<blockquote/g)).toHaveLength(1);
        expect(quoted).toContain('src/a.ts:3-4');
        expect(quoted).toContain('<pre');
        expect(quoted).not.toContain('Why is b called?');
    });

    it('goes to the box of the new-chat page as well', async () => {
        await mount({ projectId: 'p' });
        act(() => field().blur());

        expect(
            await act(async () => quoteIntoComposer(codeQuote('README.md', { from: 1, to: 1, text: 'Words' })))
        ).toBe(true);

        expect(docToPlainText(draftOf(newChatDraftKey('p'))).replaceAll('  \n', '\n')).toBe(
            '> `README.md:1`\n> ```md\n> Words\n> ```\n\n'
        );
    });

    it('has no door once the box is gone', async () => {
        await mount();
        act(() => root.render(null));

        expect(quoteIntoComposer('words')).toBe(false);
    });

    it('is not opened by the box of an edit frame, which is no box to write a new message in', async () => {
        await act(async () => {
            root.render(
                <RootStoreProvider
                    value={
                        {
                            command: vi.fn(),
                            transport,
                            skillsRevision: 0,
                            selectedProject: {
                                project: { id: 'p', folders: [{ id: 'f1', path: '/Users/dev/web' }] },
                                taskList: [],
                                statuses: [],
                                taskOfKey: () => undefined,
                            },
                            ...(await modelStore()),
                        } as unknown as RootStore
                    }
                >
                    <Composer
                        chat={chat}
                        run={undefined}
                        editMode={{
                            draftKey: `edit:${chat.id}:i-1`,
                            onSubmit: () => undefined,
                            onCancel: () => undefined,
                        }}
                    />
                </RootStoreProvider>
            );
        });

        expect(quoteIntoComposer('words')).toBe(false);
    });
});

it('adds a file and a directory from the side panel as path mentions in the draft', async () => {
    await mount();
    type('Look at ');

    expect(
        await act(async () =>
            mentionFilesIntoComposer([
                { path: '/Users/dev/web/src/a.ts', name: 'a.ts', kind: 'file' },
                { path: '/Users/dev/web/my docs', name: 'my docs', kind: 'directory' },
            ])
        )
    ).toBe(true);
    expect(sent()).toBe('Look at @src/a.ts @"my docs"');
    expect(messageOf(draftOf(chat.id))).toBe(sent());
    expect(document.activeElement).toBe(field());
});

it.each(['existing', 'new'] as const)('drops file and task references into the %s chat draft', async context => {
    await mount(context === 'new' ? { projectId: 'p' } : { chat });
    type('Review ');
    const drop = (format: string, value: unknown) => {
        const event = new Event('drop', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'dataTransfer', {
            value: { types: [format], getData: () => JSON.stringify(value) },
        });
        act(() => field().dispatchEvent(event));
        expect(event.defaultPrevented).toBe(true);
    };
    drop(FILE_REFERENCE_DRAG_TYPE, [{ path: '/Users/dev/web/src/a.ts', name: 'a.ts', kind: 'file' }]);
    drop(TASK_REFERENCE_DRAG_TYPE, { key: 'CLO-250', title: 'Example' });
    expect(sent()).toBe('Review @src/a.ts CLO-250');
});

it('inserts a dropped task at the position under the pointer', async () => {
    await mount();
    type('before after');
    vi.spyOn(field(), 'getBoundingClientRect').mockReturnValue({ left: 0, right: 200, top: 0, bottom: 100 } as DOMRect);
    vi.spyOn(editor().view, 'posAtCoords').mockReturnValue({ pos: 8, inside: 0 });
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
        clientX: { value: 50 },
        clientY: { value: 30 },
        dataTransfer: {
            value: {
                types: [TASK_REFERENCE_DRAG_TYPE],
                getData: () => JSON.stringify({ key: 'CLO-250', title: 'Example' }),
            },
        },
    });
    act(() => field().dispatchEvent(event));
    expect(sent()).toBe('before CLO-250 after');
});

describe('inline quote chips from Terminal, Files, and Changes (quoteReferenceIntoComposer)', () => {
    it('inserts a terminal quote chip inline with tab label and lines, and serializes as a quote token', async () => {
        await mount();
        type('Why did ');

        const quote = terminalQuoteReference(
            {
                label: 'zsh',
                terminalId: 'trm_1',
                path: '/Users/dev/Library/Application Support/Clowdy Dev/daemon/terminals/prj_1/trm_1.log',
            },
            { from: 548, to: 552, text: 'error: Module not found' }
        )!;

        expect(await act(async () => quoteReferenceIntoComposer(quote))).toBe(true);
        type('happen?');

        expect(field().querySelector('[data-chip]')?.textContent).toBe('zsh (548-552)');
        expect(sent()).toBe(`Why did \`quote:${quote.id}\` happen?`);
    });

    it('inserts a file quote chip inline with filename and line range', async () => {
        await mount();

        const quote = fileQuoteReference('src/a.ts', { from: 3, to: 4, text: 'const a = 1;\nb();' })!;

        expect(await act(async () => quoteReferenceIntoComposer(quote))).toBe(true);

        expect(field().querySelector('[data-chip]')?.textContent).toBe('a.ts (3-4)');
        expect(sent()).toBe(`\`quote:${quote.id}\``);
    });

    it('preserves a quote chip atom when pasted as mention HTML', async () => {
        await mount();

        const quote = terminalQuoteReference(
            { label: 'zsh', terminalId: 'trm_1', path: '/logs/trm_1.log' },
            { from: 10, to: 12, text: 'hello' }
        )!;
        const payload = JSON.stringify(quote).replaceAll('"', '&quot;');
        const html = `<p>See <span data-type="composerMention" data-id="quote:${quote.id}" data-label="zsh (10-12)" data-kind="quote" data-payload="${payload}" data-mention-suggestion-char="">zsh (10-12)</span></p>`;

        await act(async () => {
            editor().commands.insertContent(html);
        });

        expect(field().querySelector('[data-chip]')?.textContent).toBe('zsh (10-12)');
        expect(sent()).toBe(`See \`quote:${quote.id}\``);
    });
});
