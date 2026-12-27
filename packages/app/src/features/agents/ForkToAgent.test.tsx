// @vitest-environment happy-dom
import { docMentions } from '@clowdy/components/RichInput';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { draftOf, messageOf, newChatDraftKey } from '../chats/composerDrafts';
import { filesOf, setFiles } from '../chats/composerFiles';
import { newChatDefaults } from '../chats/newChatDefaults';
import { Screen } from './Screen';

import type { Editor } from '@tiptap/core';
import type { KeyValueStorage } from '../../stores/storage';

// `Modal` cannot load under the desktop's Vitest (decorators), and no confirmation is opened here.
vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));
// Streamdown highlights code with Shiki, whose WebAssembly cannot load under happy-dom and fails after the test that drew a fence; the messages' words are what is checked here.
vi.mock('../../stream/Markdown', () => ({ Markdown: ({ text }: { text: string }) => <div>{text}</div> }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/*
 * The Fork menu's second item from end to end on the fixture project: on the answer of First version (c-2, which ran on Claude Code, switched on),
 * Hand off to opens the new-chat page on the agent picked, with a bounded reference to that answer, and nothing is made until its
 * first message is sent. The test build has no MobX observer plugin, so the screen is drawn again by hand after a change, as the observer does in the app.
 */

const draftKey = () =>
    `${newChatDraftKey(FIXTURE_PROJECT_ID)}:${ui().draftId ?? ui().newChatDrafts.findPlace(null, null, store.daemons.primaryId)?.id ?? ''}`;

const memoryStorage = (): KeyValueStorage => {
    const data: Record<string, string> = {};

    return { getItem: key => data[key] ?? null, setItem: (key, value) => void (data[key] = value) };
};

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;

const ui = () => store.ui.forProject(FIXTURE_PROJECT_ID);

const draw = () =>
    act(async () => {
        reactRoot.render(
            <RootStoreProvider value={store}>
                <Screen />
            </RootStoreProvider>
        );
    });

/** A press with a mouse: what React Aria opens a menu on and picks an item with. */
const press = (target: Element) =>
    act(async () => {
        target.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        (target as HTMLElement).click();
    });

const menuItem = (name: string) =>
    [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(row =>
        row.textContent?.startsWith(name)
    )!;
const field = () =>
    container.querySelector<HTMLElement>('[contenteditable="true"]') as (HTMLElement & { editor: Editor }) | null;
const modelLabel = () => container.querySelector('button[aria-label^="Model:"]')?.getAttribute('aria-label');

/** Opens First version, presses Fork on its answer, and picks the agent in the second item. */
async function forkTo() {
    await act(async () => ui().openChat('c-2'));
    await draw();
    await draw();
    await press(container.querySelector('button[aria-label="Fork"]')!);
    await press(menuItem('Hand off to'));
    await vi.waitFor(() => expect(ui().draft).toBe(true));
    await draw();
    await act(async () => undefined);
}

beforeEach(async () => {
    localStorage.clear();

    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    store = new RootStore(new FixtureTransport({ data: createFixtureData() }), { storage: memoryStorage() });
    await store.load();
    await store.refreshAgents();
    await draw();
});

afterEach(() => {
    newChatDefaults.setEngine(undefined);
    act(() => reactRoot.unmount());
    container.remove();
    setFiles(draftKey(), []);
    store.dispose();
    localStorage.clear();
});

describe('Hand off to', () => {
    it('opens the new-chat page on the source agent with a bounded chat reference', async () => {
        await forkTo();

        expect(container.querySelector('[contenteditable="true"][aria-label="Message"]')).not.toBeNull();
        expect(modelLabel()).toContain('Opus 5.5');
        expect(filesOf(draftKey())).toEqual([]);
        expect(messageOf(draftOf(draftKey()))).toContain('`c-2`');
        const selected = store.streams.of('r-orch-2').items.find(item => item.canFork)!;
        expect(docMentions(draftOf(draftKey()))[0]?.data).toMatchObject({
            chatId: 'c-2',
            through: selected.id,
            checkpoint: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        expect(container.textContent).toContain('First version');
        expect(ui().pendingFiles).toEqual([]);
    });

    it('keeps the source agent when the same draft is reopened', async () => {
        newChatDefaults.setEngine('claude');
        await forkTo();

        expect(ui().draftEngine).toBe('claude');
        expect(modelLabel()).toContain('Opus');

        await act(async () => ui().openDraft());
        await draw();

        expect(modelLabel()).toContain('Opus');
    });

    it('sends the reference to the source agent when the user submits', async () => {
        const command = vi.spyOn(store, 'command');

        await forkTo();
        const { chatId, through, checkpoint } = docMentions(draftOf(draftKey()))[0].data as {
            chatId: string;
            through: string;
            checkpoint: string;
        };
        const reference = { chatId, through, checkpoint };

        await act(async () => {
            field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        });

        await vi.waitFor(() =>
            expect(command.mock.calls.filter(([input]) => input.type === 'chat.send')).toHaveLength(1)
        );

        const sent = command.mock.calls.map(([input]) => input);

        expect(sent.find(input => input.type === 'chat.create')).toMatchObject({
            engine: 'claude',
            projectId: FIXTURE_PROJECT_ID,
        });
        const message = sent.find(input => input.type === 'chat.send');
        expect(message).toMatchObject({ text: expect.stringContaining('`c-2`'), handoffs: [reference] });
        expect(message?.type === 'chat.send' && (message.attachmentIds ?? [])).toEqual([]);
    });

    it('keeps the handoff draft and its agent after navigating away', async () => {
        const command = vi.spyOn(store, 'command');
        const chats = [...store.selectedProject!.chats.keys()];

        await forkTo();
        await act(async () => ui().openChat('c-3'));
        await draw();

        expect(
            command.mock.calls.filter(([input]) => input.type === 'chat.create' || input.type === 'chat.fork')
        ).toEqual([]);
        expect([...store.selectedProject!.chats.keys()]).toEqual(chats);

        await act(async () => ui().openDraft());
        await draw();

        expect(modelLabel()).toContain('Opus');
    });

    it('brings the agent back with the page when the person goes back to it', async () => {
        await forkTo();
        await act(async () => ui().openChat('c-3'));
        await draw();
        expect(ui().draftEngine).toBeNull();

        await act(async () => store.history.back());
        await draw();

        expect(ui().draft).toBe(true);
        expect(ui().draftEngine).toBe('claude');
        expect(modelLabel()).toContain('Opus');
    });
});
