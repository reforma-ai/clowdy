// @vitest-environment happy-dom
import { docMentions, plainTextToDoc } from '@clowdy/components/RichInput';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_EMPTY_PROJECT_ID, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { draftOf, messageOf, newChatDraftKey } from '../chats/composerDrafts';
import { filesOf, setFiles } from '../chats/composerFiles';
import { Screen } from './Screen';

import type { Editor } from '@tiptap/core';
import type { KeyValueStorage } from '../../stores/storage';

// `Modal` cannot load under the desktop's Vitest (decorators), and no confirmation is opened here.
vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));
// Streamdown highlights code with Shiki, whose WebAssembly cannot load under happy-dom and fails after the test that drew a fence; the messages' words are what is checked here.
vi.mock('../../stream/Markdown', () => ({ Markdown: ({ text }: { text: string }) => <div>{text}</div> }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/*
 * The hand-off from end to end on the fixture project, with Claude Code switched off: the Agents screen opens on chat c-1 (which ran
 * on it), whose message box is a notice, and its button leads to the new-chat page with a source mention. The test build has no
 * MobX observer plugin, so the screen is drawn again by hand after a change, as the observer does in the app.
 */

/** The new-chat page of each project: where the hand-off puts its words, and where the page keeps its files. */
const draftKey = () =>
    `${newChatDraftKey(FIXTURE_PROJECT_ID)}:${ui().draftId ?? ui().newChatDrafts.findPlace(null, null, store.daemons.primaryId)?.id ?? ''}`;
const OTHER_DRAFT_KEY = newChatDraftKey(FIXTURE_EMPTY_PROJECT_ID);
const draftText = () => messageOf(draftOf(draftKey()));

const memoryStorage = (): KeyValueStorage => {
    const data: Record<string, string> = {};

    return { getItem: key => data[key] ?? null, setItem: (key, value) => void (data[key] = value) };
};

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;
let transport: FixtureTransport;
/** Draw under React's strict mode, which runs every effect twice on mount. */
let strict = false;

const ui = () => store.ui.forProject(FIXTURE_PROJECT_ID);

const draw = () =>
    act(async () => {
        const screen = (
            <RootStoreProvider value={store}>
                <Screen />
            </RootStoreProvider>
        );

        reactRoot.render(strict ? <StrictMode>{screen}</StrictMode> : screen);
    });

const button = (label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>('button')].find(candidate => candidate.textContent === label);
const field = () =>
    container.querySelector<HTMLElement>('[contenteditable="true"]') as (HTMLElement & { editor: Editor }) | null;

/** Opens the chat that ran on Claude Code, with Claude Code switched off, and presses the hand-off button. */
async function handOff() {
    await act(async () => button('Hand off to a new chat')!.click());
    await vi.waitFor(() => expect(ui().draft).toBe(true));
    await draw();
    await act(async () => undefined);
}

beforeEach(async () => {
    strict = false;
    setFiles(OTHER_DRAFT_KEY, []);

    const data = createFixtureData();
    const claude = data.agents.find(agent => agent.id === 'claude')!;

    claude.enabled = false;
    claude.status = 'disabled';

    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    transport = new FixtureTransport({ data });
    store = new RootStore(transport, { storage: memoryStorage() });
    await store.load();
    await store.refreshAgents();
    store.ui.forProject(FIXTURE_PROJECT_ID).openChat('c-1');
    // The chat draws once, and again when its messages have come.
    await draw();
    await draw();
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    setFiles(draftKey(), []);
    store.dispose();
    setFiles(OTHER_DRAFT_KEY, []);
});

describe('handing a read-only chat off', () => {
    it('opens an unsent draft with a source mention and bounded reading instructions', async () => {
        const upload = vi.spyOn(transport, 'uploadAttachment');
        const command = vi.spyOn(store, 'command');
        expect(container.querySelector('[aria-label="This chat is read only"]')).not.toBeNull();
        await handOff();
        expect(ui().draft).toBe(true);
        expect(container.querySelector('[contenteditable="true"][aria-label="Message"]')).not.toBeNull();
        expect(container.textContent).toContain('Simplify booking');
        expect(draftText()).toContain('`c-1`');
        expect(field()!.editor.getText()).toContain('Continue the work from');
        expect(docMentions(draftOf(draftKey()))[0]?.data).toMatchObject({
            through: expect.any(String),
            checkpoint: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        expect(filesOf(draftKey())).toEqual([]);
        expect(upload).not.toHaveBeenCalled();
        expect(command.mock.calls.some(([input]) => input.type === 'chat.send')).toBe(false);
    });

    it('keeps the reference when the destination worktree changes', async () => {
        await handOff();
        const id = ui().draftId!;
        const key = `${newChatDraftKey(FIXTURE_PROJECT_ID)}:${id}`;
        const text = messageOf(draftOf(key));
        await act(async () => ui().setDraftWorkspace({ mode: 'existing', path: '/tmp/other-worktree' }));
        await draw();
        expect(ui().draftId).toBe(id);
        expect(messageOf(draftOf(key))).toBe(text);
        await act(async () => ui().setDraftWorkspace({ mode: 'new' }));
        await draw();
        expect(ui().draftId).toBe(id);
        expect(messageOf(draftOf(key))).toBe(text);
    });

    it('shows a handoff added to the already open draft', async () => {
        await act(async () => ui().openDraft());
        await draw();
        const row = container.querySelector<HTMLElement>('[role="row"][data-key="c-2"]')!;
        const trigger = row.querySelector<HTMLElement>('button[aria-label="Chat actions"]')!;
        await act(async () => {
            trigger.dispatchEvent(
                new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
            trigger.dispatchEvent(
                new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            trigger.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
            trigger.click();
        });
        const item = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
            candidate => candidate.textContent?.trim() === 'Hand off to a new chat'
        )!;
        await act(async () => {
            item.dispatchEvent(
                new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            item.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
            item.dispatchEvent(
                new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            item.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
            item.click();
        });
        await vi.waitFor(() => expect(ui().navigationVersion).toBeGreaterThan(2));
        await draw();
        expect(draftText()).toContain('`c-2`');
        expect(filesOf(draftKey())).toEqual([]);
    });

    it('appends the reference to words already in the new-chat draft', async () => {
        const draft = ui().newChatDrafts.createOrOpen(null, null);
        ui().newChatDrafts.updateDoc(draft.id, plainTextToDoc('Also check the footer'));
        await handOff();
        expect(draftText()).toContain('Also check the footer\n\nContinue the work from `c-1`');
        expect(filesOf(draftKey())).toEqual([]);
    });

    it('preserves the reference when the page is reopened in strict mode', async () => {
        strict = true;
        await draw();
        await draw();
        const upload = vi.spyOn(transport, 'uploadAttachment');
        await handOff();
        const text = draftText();
        await act(async () => ui().openChat('c-3'));
        await draw();
        await act(async () => ui().openDraft());
        await draw();
        expect(draftText()).toBe(text);
        expect(filesOf(draftKey())).toEqual([]);
        expect(upload).not.toHaveBeenCalled();
    });

    it('does not carry the draft into another project', async () => {
        await handOff();
        const text = draftText();
        await act(async () => store.selectProject(FIXTURE_EMPTY_PROJECT_ID));
        await draw();
        await draw();
        expect(field()!.editor.getText()).toBe('');
        expect(filesOf(OTHER_DRAFT_KEY)).toEqual([]);
        await act(async () => store.selectProject(FIXTURE_PROJECT_ID));
        await draw();
        expect(draftText()).toBe(text);
    });
});
