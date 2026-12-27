// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { AppShell } from '../AppShell';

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
        await act(async () => {
            phone = false;
            for (const listener of [...screenListeners]) listener();
        });

        expect(container.querySelector('[data-mobile-shell]')).toBeNull();
        expect(container.querySelector('[data-side-rail-shown]')).not.toBeNull();
    });
});
