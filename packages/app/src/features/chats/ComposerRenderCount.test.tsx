// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type RootStore, RootStoreProvider } from '../../stores';
import { Composer } from './Composer';
import { draftOf, messageOf, subscribeDrafts } from './composerDrafts';
import { modelStore } from './modelTestKit';
import { renderCounts, rendersOf, resetRenderCounts } from './renderCountKit';

import type { Chat, CommandResult, Run } from '@clowdy/protocol';
import type { Editor } from '@tiptap/core';
import type { CommandInput } from '../../daemon/transport';

// The controls of the composer, counting each run of their bodies (see `renderCountKit`).
vi.mock('./ModelPicker', async importOriginal => {
    const actual = await importOriginal<typeof import('./ModelPicker')>();
    const { counted } = await import('./renderCountKit');

    return { ...actual, ModelPicker: counted('ModelPicker', actual.ModelPicker) };
});
vi.mock('./ComposerPill', async importOriginal => {
    const actual = await importOriginal<typeof import('./ComposerPill')>();
    const { counted } = await import('./renderCountKit');

    return { ...actual, ComposerPill: counted('ComposerPill', actual.ComposerPill) };
});
vi.mock('./ChatControls', async importOriginal => {
    const actual = await importOriginal<typeof import('./ChatControls')>();
    const { counted } = await import('./renderCountKit');

    return { ...actual, ChatControls: counted('ChatControls', actual.ChatControls) };
});
vi.mock('./AutopilotToggle', async importOriginal => {
    const actual = await importOriginal<typeof import('./AutopilotToggle')>();
    const { counted } = await import('./renderCountKit');

    return { ...actual, AutopilotToggle: counted('AutopilotToggle', actual.AutopilotToggle) };
});
vi.mock('./ComposerQueue', async importOriginal => {
    const actual = await importOriginal<typeof import('./ComposerQueue')>();
    const { counted } = await import('./renderCountKit');

    return { ...actual, ComposerQueue: counted('ComposerQueue', actual.ComposerQueue) };
});
vi.mock('./ContextRing', async importOriginal => {
    const actual = await importOriginal<typeof import('./ContextRing')>();
    const { counted } = await import('./renderCountKit');

    return { ...actual, ContextRing: counted('ContextRing', actual.ContextRing) };
});
vi.mock('./ComposerSend', async importOriginal => {
    const actual = await importOriginal<typeof import('./ComposerSend')>();
    const { counted } = await import('./renderCountKit');

    return { ...actual, ComposerSend: counted('ComposerSend', actual.ComposerSend) };
});
vi.mock('../../shared/Unavailable', async importOriginal => {
    const actual = await importOriginal<typeof import('../../shared/Unavailable')>();
    const { counted } = await import('./renderCountKit');

    return { ...actual, Unavailable: counted('Unavailable', actual.Unavailable) };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const accepted: CommandResult = { ok: true, requestId: 'request-1', data: {} };
let container: HTMLDivElement;
let root: Root;
let chat: Chat;
let chatNumber = 0;

const run = {
    id: 'r-1',
    status: 'succeeded',
    engine: 'claude',
    model: 'opus',
    effort: 'high',
    context: { used: 12_000, size: 200_000 },
} as unknown as Run;

/** The controls that are not the text field: none of them may run again because a second letter was typed. */
const CONTROLS = ['ModelPicker', 'ComposerPill', 'ChatControls', 'AutopilotToggle', 'ComposerQueue', 'ContextRing'];

async function mount(minLines?: number) {
    const store = {
        command: vi.fn(async (_input: CommandInput) => accepted),
        transport: {
            getAnnotationDraftState: vi.fn(async () => ({ revision: 0, annotations: [] })),
            getPromptSuggestion: vi.fn(async () => undefined),
        },
        skillsRevision: 0,
        selectedProject: {
            project: { id: 'p', folders: [{ id: 'fld_p', path: '/work/p' }] },
            taskList: [],
            chatList: [chat],
            taskOfKey: () => undefined,
            statuses: [],
        },
        ...(await modelStore()),
    };

    await act(async () => {
        root.render(
            <RootStoreProvider value={store as unknown as RootStore}>
                <Composer chat={chat} run={run} minLines={minLines} />
            </RootStoreProvider>
        );
    });
}

const editor = () =>
    (container.querySelector<HTMLElement>('[contenteditable="true"]') as HTMLElement & { editor: Editor }).editor;

/** One keystroke: a character reaches the field as the field's own transaction, as typing does. */
async function typeKey(character: string) {
    await act(async () => {
        editor().commands.insertContent(character);
    });
}

beforeEach(() => {
    chat = {
        id: `render-count-${++chatNumber}`,
        projectId: 'p',
        title: 'New chat',
        mode: 'autopilot',
        engine: 'claude',
        model: 'opus',
        effort: 'high',
        createdAt: 0,
        updatedAt: 0,
    } as Chat;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    resetRenderCounts();
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('Composer typing cost', () => {
    it('re-renders none of the controls for a keystroke', async () => {
        await mount();
        // The first draw is not what is measured: a keystroke is.
        await typeKey('a');
        resetRenderCounts();

        for (const character of 'bcdefghijklmnopqrstu') await typeKey(character);

        expect(messageOf(draftOf(chat.id))).toBe('abcdefghijklmnopqrstu');
        // Nothing that is counted may have run for the 20 letters, and the failure lists every component that did.
        expect(Object.fromEntries(renderCounts)).toEqual({});
    });

    it('lets the send button follow the text and only the send button', async () => {
        await mount();
        resetRenderCounts();

        await typeKey('a');

        const first = Object.fromEntries(renderCounts);
        // Send turns on with the first letter: it may run, and nothing else of the controls needs to.
        for (const name of CONTROLS) expect(first[name] ?? 0, name).toBe(0);
        expect(container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.disabled).toBe(false);

        resetRenderCounts();
        await typeKey('b');
        // A second letter changes nothing the button shows.
        expect(rendersOf('ComposerSend')).toBe(0);

        const field = editor();
        await act(async () => {
            field.commands.clearContent(true);
        });
        expect(container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.disabled).toBe(true);
    });

    it('tells the rest of the window only when words appear or go, and keeps every letter for the chat', async () => {
        await mount();
        const news = vi.fn();
        const stop = subscribeDrafts(news);

        for (const character of 'abcdefghij') {
            await typeKey(character);
            // The letter is in the stored draft at once, whoever is told or not.
            expect(messageOf(draftOf(chat.id))).toBe('abcdefghij'.slice(0, 'abcdefghij'.indexOf(character) + 1));
        }

        expect(news).toHaveBeenCalledTimes(1);

        await act(async () => {
            editor().commands.clearContent(true);
        });

        expect(news).toHaveBeenCalledTimes(2);
        expect(messageOf(draftOf(chat.id))).toBe('');
        stop();
    });

    it('shows the words again after the box is drawn again for the same chat', async () => {
        await mount();
        for (const character of 'draft') await typeKey(character);

        await act(async () => root.unmount());
        root = createRoot(container);
        await mount();

        expect(editor().getText()).toBe('draft');
        expect(container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.disabled).toBe(false);
    });

    describe('the collapse measure', () => {
        const rects = () =>
            vi
                .spyOn(HTMLElement.prototype, 'getClientRects')
                .mockReturnValue([{} as DOMRect] as unknown as DOMRectList);
        const collapse = () => container.querySelector('button[aria-label="Collapse composer"]');

        afterEach(() => vi.restoreAllMocks());

        it('reads the height of the field without writing its style for a letter', async () => {
            rects();
            vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(120);
            const written = vi.spyOn(CSSStyleDeclaration.prototype, 'setProperty');
            await mount();
            await typeKey('a');
            written.mockClear();

            for (const character of 'bcdef') await typeKey(character);

            // Putting the minimum back after taking it away makes the browser lay the field out again, for each letter.
            expect(written.mock.calls.filter(([name]) => name === 'min-height')).toEqual([]);
            expect(collapse()).toBeNull();
        });

        it('still measures the words without a minimum that is itself eight lines tall', async () => {
            rects();
            // The field is as tall as its minimum, unless the minimum is taken away: then it is the words, which are three lines.
            vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
                return Number.parseFloat(this.style.minHeight) > 0 ? Number.parseFloat(this.style.minHeight) : 60;
            });
            await mount(8);
            await typeKey('a');
            await typeKey('b');

            expect(collapse()).toBeNull();
        });
    });
});
