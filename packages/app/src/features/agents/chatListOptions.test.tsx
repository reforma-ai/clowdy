// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { ChatPage } from '../settings/ChatPage';
import { CHAT_LIST_OPTIONS, chatListPreferences } from './chatListPreferences';
import { ProjectMenu } from './ProjectMenu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The babel plugin that makes the app's components observers does not run under Vitest.
const Page = observer(ChatPage);

/*
 * The options of the Agents list have one name and one description each, kept in `CHAT_LIST_OPTIONS`. The Display menu of the space menu and Settings > Chat both draw them
 * from it; these tests read the text each place draws, so a place that words an option on its own fails here.
 */

let container: HTMLDivElement;
let root: Root;
let store: RootStore;

const press = (target: HTMLElement) =>
    act(async () => {
        const options = { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true };

        target.dispatchEvent(new PointerEvent('pointerdown', options));
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(new PointerEvent('pointerup', options));
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        target.click();
    });
const draw = (page: 'menu' | 'settings') =>
    act(async () =>
        root.render(<RootStoreProvider value={store}>{page === 'menu' ? <ProjectMenu /> : <Page />}</RootStoreProvider>)
    );
const displayMenu = () => document.body.querySelector<HTMLElement>('[role="menu"][aria-label="Display"]');

const openDisplay = async () => {
    await draw('menu');
    await press(container.querySelector<HTMLElement>('button[aria-label="Space menu"]')!);

    const display = [...document.body.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find(item =>
        item.textContent?.includes('Display')
    )!;

    await act(async () => {
        display.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    });
};
/** What the Display menu draws for each option, in its order. */
const inMenu = () =>
    [...displayMenu()!.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].map(item => ({
        title: item.querySelector('[slot="label"]')?.textContent,
        description: item.querySelector('[slot="description"]')?.textContent,
        on: item.getAttribute('aria-checked') === 'true',
    }));
/** What the Agents list section of Settings draws for each option, in its order: a switch named and described by the row's two lines. */
const inSettings = () => {
    const section = [...container.querySelectorAll<HTMLElement>('section')].find(
        item => item.querySelector('h2')?.textContent === 'Agents list'
    )!;

    return [...section.querySelectorAll<HTMLInputElement>('input[role="switch"]')].map(input => ({
        title: document.getElementById(input.getAttribute('aria-labelledby')!)?.textContent,
        description: document.getElementById(input.getAttribute('aria-describedby')!)?.textContent,
        on: input.checked,
    }));
};
const reset = () => {
    chatListPreferences.setShowFinishedThreads(true);
    chatListPreferences.setShowWorkingSummary(true);
    chatListPreferences.setShowUnusedWorktrees(false);
    chatListPreferences.setShowWorkProgress(true);
};

beforeEach(async () => {
    reset();
    store = new RootStore(new FixtureTransport(), { storage: undefined });
    await store.load();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    store.dispose();
    reset();
});

describe('the options of the Agents list', () => {
    it('are named once, in the wording of the Display menu, with no period after a description', () => {
        expect(CHAT_LIST_OPTIONS.map(option => [option.title, option.description])).toEqual([
            ['Show working summary', 'Shows working agent counts under collapsed chats'],
            ['Show completed threads', 'Keeps finished delegated work in the chat list'],
            ['Show unused worktrees', 'Shows worktrees without chats in the list'],
            ['Show work progress', 'Shows step progress on chat rows'],
        ]);
        expect(CHAT_LIST_OPTIONS.some(option => option.description.endsWith('.'))).toBe(false);
    });

    it('read the titles and descriptions of the constant in the Display menu', async () => {
        await openDisplay();

        expect(inMenu().map(({ title, description }) => ({ title, description }))).toEqual(
            CHAT_LIST_OPTIONS.map(({ title, description }) => ({ title, description }))
        );
    });

    it('read the titles and descriptions of the constant in Settings', async () => {
        await draw('settings');

        expect(inSettings().map(({ title, description }) => ({ title, description }))).toEqual(
            CHAT_LIST_OPTIONS.map(({ title, description }) => ({ title, description }))
        );
    });

    it('stand in the same order, with the same state, in both places', async () => {
        chatListPreferences.setShowUnusedWorktrees(true);
        chatListPreferences.setShowFinishedThreads(false);
        await openDisplay();

        const menu = inMenu();

        expect(menu.map(({ on }) => on)).toEqual([true, false, true, true]);

        await act(async () => root.unmount());
        root = createRoot(container);
        await draw('settings');

        expect(inSettings()).toEqual(menu);
    });

    it('turn the same preference on and off from either place', async () => {
        await openDisplay();
        await press(displayMenu()!.querySelector<HTMLElement>('[role="menuitemcheckbox"][data-key="unused"]')!);

        expect(chatListPreferences.showUnusedWorktrees).toBe(true);

        await act(async () => root.unmount());
        root = createRoot(container);
        await draw('settings');
        expect(inSettings().map(({ on }) => on)).toEqual([true, true, true, true]);

        const switches = container.querySelectorAll<HTMLInputElement>('input[role="switch"]');
        const unused = [...switches].find(
            input =>
                document.getElementById(input.getAttribute('aria-labelledby')!)?.textContent === 'Show unused worktrees'
        )!;

        await act(async () => unused.click());

        expect(chatListPreferences.showUnusedWorktrees).toBe(false);
        expect(inSettings().map(({ on }) => on)).toEqual([true, true, false, true]);
    });
});
