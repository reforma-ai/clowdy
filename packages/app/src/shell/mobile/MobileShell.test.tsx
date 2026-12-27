// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { editDraftKey } from '../../features/chats/composerDrafts';
import { filesOf, setFiles } from '../../features/chats/composerFiles';
import { RootStore, RootStoreProvider } from '../../stores';
import { AppShell } from '../AppShell';

import type { CommandResult } from '@clowdy/protocol';
import type { Editor } from '@tiptap/core';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;
let phone = true;
const screenListeners = new Set<() => void>();

beforeEach(async () => {
    phone = true;
    vi.stubGlobal('matchMedia', (query: string) => ({
        get matches() {
            return query.includes('767px') && phone;
        },
        media: query,
        addEventListener: (_: string, listener: () => void) => screenListeners.add(listener),
        removeEventListener: (_: string, listener: () => void) => screenListeners.delete(listener),
    }));
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    store = new RootStore(new FixtureTransport(), { storage: undefined });
    await store.load();
    await act(async () => {
        reactRoot.render(
            <RootStoreProvider value={store}>
                <AppShell />
            </RootStoreProvider>
        );
    });
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    store.dispose();
    screenListeners.clear();
    vi.unstubAllGlobals();
});

const track = () => container.querySelector<HTMLElement>('[data-view]')!;
const view = () => track().dataset.view;
const press = (label: string, within: ParentNode = container) =>
    act(async () => {
        const button = [...within.querySelectorAll<HTMLButtonElement>('button')].find(
            item => (item.getAttribute('aria-label') ?? item.textContent) === label && !item.closest('[inert]')
        );
        expect(button, label).toBeDefined();
        button!.click();
    });
const resize = (small: boolean) =>
    act(async () => {
        phone = small;
        for (const listener of [...screenListeners]) listener();
    });
const swipe = (from: number, to: number) =>
    act(async () => {
        const touch = (type: string, at: number, timeStamp: number, fingers = 2) => {
            const event = new Event(type, { bubbles: true, cancelable: true });
            const touches = [at, at + 60].slice(0, fingers).map(clientX => ({ clientX, clientY: 300 }));
            Object.defineProperty(event, 'touches', { value: touches });
            Object.defineProperty(event, 'timeStamp', { value: timeStamp });
            track().dispatchEvent(event);
        };
        touch('touchstart', from, 0);
        touch('touchmove', (from + to) / 2, 40);
        touch('touchmove', to, 80);
        touch('touchend', to, 90, 1);
    });

describe('MobileShell', () => {
    it('opens on the chat, and the list and the tools are a press away', async () => {
        expect(view()).toBe('chat');

        await press(m.desktop_settings_copy_chats());
        expect(view()).toBe('list');
        expect(container.querySelector('aside [data-project-sidebar]')).not.toBeNull();
        expect(container.querySelector('main')!.inert).toBe(true);

        await press(m.desktop_conversation_chat());
        expect(view()).toBe('chat');

        await press(m.desktop_conversation_tools());
        expect(view()).toBe('tools');
    });

    it('has the tools of a phone and a way back to the chat in one bar', async () => {
        await press(m.desktop_conversation_tools());

        const items = [...container.querySelectorAll('nav [data-drag-hover-key]')].map(
            item => (item as HTMLElement).dataset.dragHoverKey
        );
        expect(items.toSorted()).toEqual(['changes', 'docs', 'files', 'info', 'tasks']);

        await press(m.desktop_conversation_chat());
        expect(view()).toBe('chat');
    });

    it('slides between the views with two fingers', async () => {
        const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(300);

        await swipe(100, 280);
        expect(view()).toBe('list');
        await swipe(280, 100);
        expect(view()).toBe('chat');
        await swipe(280, 100);
        expect(view()).toBe('tools');
        await swipe(280, 100);
        expect(view()).toBe('tools');
        expect(track().style.transform).toBe('');
        await swipe(100, 280);
        expect(view()).toBe('chat');

        width.mockRestore();
    });

    it('comes back to the chat when one is chosen in the list', async () => {
        await press(m.desktop_settings_copy_chats());
        await act(async () => store.selectedProjectUi!.showChat());
        expect(view()).toBe('chat');
    });

    it('gives way to the wide shell when the screen is one', async () => {
        await resize(false);

        expect(container.querySelector('[data-mobile-shell]')).toBeNull();
        expect(container.querySelector('[data-side-rail-shown]')).not.toBeNull();
    });

    describe('with a message being edited', () => {
        const frame = () => container.querySelector<HTMLElement>('[role="group"][aria-label="Editing message"]');
        const field = () => frame()?.querySelector<HTMLElement & { editor: Editor }>('[contenteditable="true"]');
        /** The chat and the editor are loaded when first shown, and React draws what was loaded inside `act` alone. */
        const drawn = (found: () => unknown) =>
            vi.waitFor(
                async () => {
                    await act(async () => new Promise(resolve => setTimeout(resolve, 10)));
                    expect(found()).toBeTruthy();
                },
                { timeout: 4000 }
            );
        let key: string;

        beforeEach(async () => {
            // The screens are observers in the app's build alone, so a chat is drawn here with the shell that is new.
            store.selectedProjectUi!.openChat('c-2');
            await resize(false);
            await resize(true);
            await drawn(() => container.querySelector('button[aria-label="Edit message"]'));
            const button = container.querySelector<HTMLButtonElement>('button[aria-label="Edit message"]')!;
            key = editDraftKey('c-2', button.closest<HTMLElement>('[data-message]')!.dataset.messageId!);
            await act(async () => button.click());
            await drawn(() => field()?.editor);
            await act(async () => {
                field()!.editor.chain().focus('end').insertContent(' in blue').run();
            });
        });

        it('keeps the words and the files of the edit when the other shell takes over', async () => {
            const attachment = await store.transport.uploadAttachment(
                store.selectedProjectId!,
                new File(['text'], 'new.txt', { type: 'text/plain' })
            );
            const { id, name, mediaType, size } = attachment;
            const remove = vi.spyOn(store.transport, 'deleteAttachment');
            await act(async () => setFiles(key, [{ key: id, name, mediaType, size, status: 'ready', attachment }]));

            for (const small of [false, true]) {
                await resize(small);
                await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
                expect(field()?.editor.getText()).toContain(' in blue');
                expect(filesOf(key).map(file => file.name)).toEqual(['new.txt']);
                expect(filesOf(key)[0]?.status).toBe('ready');
            }
            expect(remove).not.toHaveBeenCalled();

            // The other shell shows another chat: nobody takes the edit over, and it ends as when its chat is left.
            store.selectedProjectUi!.openChat('c-3');
            await resize(false);
            await vi.waitFor(() => expect(filesOf(key)).toEqual([]));
            expect(remove).toHaveBeenCalledOnce();
        });

        it('ends an edit that was on its way once it went through', async () => {
            let answer!: (result: CommandResult) => void;
            const command = store.command.bind(store);
            vi.spyOn(store, 'command').mockImplementation(input =>
                input.type === 'chat.edit' ? new Promise(resolve => (answer = resolve)) : command(input)
            );
            await act(async () =>
                frame()!.querySelector<HTMLButtonElement>('button[aria-label="Submit edit"]')!.click()
            );
            await resize(false);
            expect(frame()).not.toBeNull();

            await act(async () => answer({ ok: true, requestId: 'x', data: { chatId: 'c-2', runId: 'r-orch-2' } }));
            expect(frame()).toBeNull();
        });
    });
});
