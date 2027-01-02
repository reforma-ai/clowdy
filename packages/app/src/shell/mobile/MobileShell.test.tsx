// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { observable, runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { spaceSwitcher } from '../../features/agents/spaceSwitcherPreference';
import { editDraftKey } from '../../features/chats/composerDrafts';
import { filesOf, setFiles } from '../../features/chats/composerFiles';
import { panelOrder } from '../../features/sidePanel/panelOrder';
import { railLabels } from '../../features/sidePanel/railLabelsPreference';
import { registerMobilePlatformHooks } from '../../platform/mobileHooks';
import { RootStore, RootStoreProvider } from '../../stores';
import { AppShell } from '../AppShell';

import type { CommandResult } from '@clowdy/protocol';
import type { Editor } from '@tiptap/core';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;
let phone = true;
let wideTouch = false;
const screenListeners = new Set<() => void>();

beforeEach(async () => {
    phone = true;
    wideTouch = false;
    vi.stubGlobal('matchMedia', (query: string) => ({
        get matches() {
            return (query.includes('767px') && phone) || (wideTouch && /1023px|720px/.test(query));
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

it('names the open space in the title of the window, and follows a switch', async () => {
    const [first, second] = store.projects;

    await act(async () => store.selectProject(first!.id));
    await vi.waitFor(() => expect(document.title).toBe(`${first!.name} - Clowdy`));

    await act(async () => store.selectProject(second!.id));
    await vi.waitFor(() => expect(document.title).toBe(`${second!.name} - Clowdy`));

    await act(async () => reactRoot.render(null));
    expect(document.title).toBe('Clowdy');
});

const track = () => container.querySelector<HTMLElement>('[data-view]')!;
const view = () => track().dataset.view;
const tools = () => track().querySelector<HTMLElement>(':scope > section')!;
const toolTab = () => tools().querySelector<HTMLElement>('nav [aria-current="page"]')?.dataset.dragHoverKey;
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
function touch(target: HTMLElement, type: string, at: number, timeStamp: number, fingers: number) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    const touches = [at, at + 60].slice(0, fingers).map(clientX => ({ clientX, clientY: 300 }));
    Object.defineProperty(event, 'touches', { value: touches });
    Object.defineProperty(event, 'timeStamp', { value: timeStamp });
    target.dispatchEvent(event);
}

const swipe = (
    from: number,
    to: number,
    { count = 2, target = track() as HTMLElement, via = (from + to) / 2, back = to } = {}
) =>
    act(async () => {
        touch(target, 'touchstart', from, 0, count);
        touch(target, 'touchmove', via, 40, count);
        touch(target, 'touchmove', to, 80, count);
        if (back !== to) touch(target, 'touchmove', back, 120, count);
        touch(target, 'touchend', back, 130, count - 1);
    });

describe('MobileShell', () => {
    it('keeps a chat mounted when the wide touch rail opens Info or Changes', async () => {
        wideTouch = true;
        await resize(false);

        const chat = track().querySelector('main');
        const rail = container.querySelector<HTMLElement>('[data-side-navigation] > nav')!;
        expect(rail).not.toBeNull();

        await press('Info', rail);
        expect(track().hasAttribute('data-info-beside-chat')).toBe(true);
        expect(store.selectedProjectUi?.sidePanelCoversChat).toBe(false);
        expect(chat?.inert).toBe(false);

        await press('Changes', rail);
        expect(track().hasAttribute('data-info-beside-chat')).toBe(false);
        expect(store.selectedProjectUi?.sidePanelCoversChat).toBe(true);
        expect(chat?.inert).toBe(true);

        await press(m.desktop_conversation_chat(), rail);
        expect(track().querySelector('main')).toBe(chat);
        expect(chat?.inert).toBe(false);
    });

    it('opens the list with a swipe over the chat beside the wide touch rail, and keeps Info', async () => {
        wideTouch = true;
        await resize(false);
        Object.defineProperty(track(), 'offsetWidth', { value: 906 });
        Object.defineProperty(track().querySelector('aside')!, 'offsetWidth', { value: 352 });
        const rail = container.querySelector<HTMLElement>('[data-side-navigation] > nav')!;

        await swipe(60, 300, { count: 1 });
        expect(view()).toBe('list');
        await swipe(700, 460, { count: 1 });
        expect(view()).toBe('chat');
        await swipe(700, 460, { count: 1 });
        expect(view()).toBe('chat');

        await press('Info', rail);
        await swipe(60, 300, { count: 1 });
        expect(view()).toBe('list');
        expect(track().hasAttribute('data-info-beside-chat')).toBe(true);
        expect(track().querySelector('main')?.inert).toBe(true);
        expect(tools().inert).toBe(true);
        await swipe(700, 460, { count: 1 });
        expect(view()).toBe('tools');
        expect(track().hasAttribute('data-info-beside-chat')).toBe(true);

        await press('Changes', rail);
        await swipe(60, 300, { count: 1 });
        expect(view()).toBe('tools');
    });

    it('goes back to the chat from the list when the screen was turned and Info no longer fits beside it', async () => {
        wideTouch = true;
        await resize(false);
        await press('Info', container.querySelector<HTMLElement>('[data-side-navigation] > nav')!);
        await press(m.desktop_settings_copy_chats());
        expect(view()).toBe('list');
        expect(track().querySelector<HTMLElement>('[role="separator"]')?.inert).toBe(true);

        wideTouch = false;
        await resize(true);
        await press(m.desktop_conversation_chat());
        expect(view()).toBe('chat');
    });

    it('resizes Info beside the chat by its edge, and the drag is not a swipe', async () => {
        wideTouch = true;
        await resize(false);
        await press('Info', container.querySelector<HTMLElement>('[data-side-navigation] > nav')!);

        const box = (left: number, width: number) => () => ({ left, width, right: left + width }) as DOMRect;
        track().getBoundingClientRect = box(0, 906);
        const edge = track().querySelector<HTMLElement>('[role="separator"]')!;
        edge.getBoundingClientRect = box(906 - 380 - 12, 24);
        edge.setPointerCapture = () => {};
        const pointer = (type: string, clientX: number) =>
            act(async () => {
                edge.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, button: 0, clientX }));
            });
        const width = () => track().style.getPropertyValue('--info-chosen-width');

        await pointer('pointerdown', 526);
        await pointer('pointerup', 526);
        expect(width()).toBe('');

        await pointer('pointerdown', 526);
        await pointer('pointermove', 466);
        expect(width()).toBe('440px');
        await pointer('pointermove', 100);
        expect(width()).toBe('500px');
        await pointer('pointermove', 800);
        await pointer('pointerup', 800);
        expect(width()).toBe('280px');

        await swipe(60, 300, { count: 1, target: edge });
        expect(view()).toBe('tools');
    });

    it('has the words under the icons of the wide touch rail, unless Settings turn them off', async () => {
        wideTouch = true;
        await resize(false);
        const rail = container.querySelector<HTMLElement>('[data-side-navigation] > nav')!;

        expect(rail.textContent).toContain('Changes');
        expect(rail.lastElementChild?.textContent).toBe('Settings');

        await act(async () => railLabels.setShown(false));
        expect(rail.textContent).toBe('');
        await act(async () => railLabels.setShown(true));
    });

    it('opens Settings from the foot of the wide touch rail', async () => {
        wideTouch = true;
        await resize(false);

        const rail = container.querySelector<HTMLElement>('[data-side-navigation] > nav')!;
        const label = m.desktop_settings_command_open_settings();
        expect(rail.lastElementChild?.getAttribute('aria-label')).toBe(label);

        await press(label, rail);
        expect(store.ui.settingsOpen).toBe(true);
    });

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
        expect(items.toSorted()).toEqual(['changes', 'files', 'info', 'tasks', 'terminal']);

        await press(m.desktop_conversation_chat());
        expect(view()).toBe('chat');
    });

    it('keeps Browser in the wide touch rail on tablets', async () => {
        wideTouch = true;
        await resize(false);

        const rail = container.querySelector<HTMLElement>('[data-side-navigation] > nav')!;
        const items = [...rail.querySelectorAll('[data-drag-hover-key]')].map(
            item => (item as HTMLElement).dataset.dragHoverKey
        );
        expect(items.toSorted()).toEqual(['browser', 'changes', 'files', 'info', 'tasks', 'terminal']);
    });

    it('links to About from the start of the footer while a mobile app update is available', async () => {
        const availableVersion = observable.box<string | undefined>(undefined);
        const unregister = registerMobilePlatformHooks({
            appUpdates: {
                get availableVersion() {
                    return availableVersion.get();
                },
                getVersion: async () => '0.1.17',
                check: async () => null,
            },
        });
        const label = m.desktop_settings_mobile_update_available({ version: '0.1.18' });
        const footer = () => container.querySelector('[data-sidebar-footer]')!;
        const buttonLabels = () =>
            [...footer().querySelectorAll('button')].map(button => button.getAttribute('aria-label'));
        try {
            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={store}>
                        <AppShell key="native-updates" />
                    </RootStoreProvider>
                )
            );
            await press(m.desktop_settings_copy_chats());
            expect(buttonLabels()).not.toContain(label);

            await act(async () => runInAction(() => availableVersion.set('0.1.18')));
            expect(buttonLabels().slice(0, 2)).toEqual([label, m.desktop_space_open_archived_chats()]);
            await press(label, footer());
            expect([store.ui.settingsOpen, store.ui.settingsPage]).toEqual([true, 'about']);

            await act(async () => runInAction(() => availableVersion.set(undefined)));
            expect(buttonLabels()).not.toContain(label);
        } finally {
            unregister();
        }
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

    describe('with one finger', () => {
        beforeEach(() => {
            vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(300);
        });
        afterEach(() => {
            vi.restoreAllMocks();
        });

        it('opens the list from the left half of the chat and closes it over the chat', async () => {
            await swipe(40, 240, { count: 1 });
            expect(view()).toBe('list');

            // Over the list the finger switches the space.
            await swipe(280, 100, { count: 1 });
            expect(view()).toBe('list');
            await swipe(340, 140, { count: 1 });
            expect(view()).toBe('chat');
        });

        it('uses the usable left edge to interpret swipes with a side inset', async () => {
            vi.spyOn(track().parentElement!, 'getBoundingClientRect').mockReturnValue(new DOMRect(60, 0, 300, 600));

            await swipe(190, 390, { count: 1 });
            expect(view()).toBe('list');

            await swipe(340, 140, { count: 1 });
            expect(view()).toBe('list');

            await swipe(400, 200, { count: 1 });
            expect(view()).toBe('chat');
        });

        it('paints the latest list position once per frame without mounting the tools', async () => {
            const node = track();
            const shade = node.querySelector<HTMLButtonElement>(':scope > button')!;
            const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
            const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
            expect(shade.inert).toBe(true);

            let paint: FrameRequestCallback | undefined;
            await act(() => {
                touch(node, 'touchstart', 40, 0, 1);
                touch(node, 'touchmove', 100, 40, 1);
                paint = frames.mock.lastCall![0];
                const scheduled = frames.mock.calls.length;
                touch(node, 'touchmove', 160, 60, 1);
                touch(node, 'touchmove', 240, 80, 1);
                expect(frames).toHaveBeenCalledTimes(scheduled);
            });
            expect(node.style.transform).toBe('');
            expect(tools().querySelector('nav')).toBeNull();

            paint!(100);
            expect(node.style.transform).toBe('translate3d(140px, 0, 0)');
            expect(Number(shade.style.opacity)).toBe(140 / 300);
            await act(() => {
                touch(node, 'touchmove', 250, 100, 1);
                touch(node, 'touchend', 250, 110, 0);
            });
            expect(cancel).toHaveBeenCalledWith(1);
            expect(view()).toBe('list');
            expect(node.style.transform).toBe('');
            expect(shade.style.opacity).toBe('');
            expect(shade.inert).toBe(false);
        });

        it('opens the list or tools by swiping from anywhere across the chat width', async () => {
            // Pulling right starting in the right half still opens the left chats panel.
            await swipe(240, 420, { count: 1 });
            expect(view()).toBe('list');
            await swipe(340, 140, { count: 1 });
            expect(view()).toBe('chat');

            // Pulling left starting in the left half still opens the right tools panel.
            await swipe(120, -60, { count: 1 });
            expect(view()).toBe('tools');
        });

        it('opens the tools from the right half of the chat and darkens the chat during the swipe', async () => {
            await press(m.desktop_conversation_tools());
            await press('Files', tools());
            await press('Chat', tools());

            const shade = track().querySelector<HTMLElement>(':scope > button')!;
            const chat = container.querySelector('main')!;
            const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);

            let paint: FrameRequestCallback | undefined;
            await act(() => {
                touch(chat, 'touchstart', 260, 0, 1);
                touch(chat, 'touchmove', 256, 40, 1);
                paint = frames.mock.lastCall![0];
            });
            paint!(50);
            expect(track().style.transform).toBe('translate3d(0px, 0, 0)');
            expect(Number(shade.style.opacity)).toBe(0);

            await act(() => {
                touch(chat, 'touchmove', 60, 80, 1);
                paint = frames.mock.lastCall![0];
            });
            paint!(90);
            expect(track().style.transform).toBe('translate3d(-196px, 0, 0)');
            expect(Number(shade.style.opacity)).toBe(196 / 300);
            expect(tools().querySelector('nav')).not.toBeNull();
            expect(tools().querySelector('[data-tool-pane="info"]:not([inert])')).not.toBeNull();
            await act(() => touch(chat, 'touchend', 60, 100, 0));
            expect(view()).toBe('tools');
            expect(toolTab()).toBe('info');
        });

        it('swipes between visible tools in bar order and back to the chat from the first tab', async () => {
            const order = panelOrder.order;
            try {
                await act(async () => panelOrder.setOrder(['changes', 'info', 'files']));
                await swipe(260, 60, { count: 1 });
                expect(toolTab()).toBe('changes');

                await swipe(260, 60, { count: 1, target: tools() });
                expect(toolTab()).toBe('info');
                await swipe(40, 240, { count: 1, target: tools() });
                expect(toolTab()).toBe('changes');
                await swipe(40, 240, { count: 1, target: tools() });
                expect(view()).toBe('chat');
            } finally {
                await act(async () => panelOrder.setOrder(order));
            }
        });

        it('tracks one-finger tab swipes in the tools panel and slides into the target or back on cancel', async () => {
            const order = panelOrder.order;
            try {
                await act(async () => panelOrder.setOrder(['info', 'changes', 'files', 'tasks']));
                await press(m.desktop_conversation_tools());
                await press('Info', tools());

                const tabTrack = () => tools().querySelector<HTMLElement>('[data-tool-track]')!;
                const panes = () =>
                    [...tools().querySelectorAll<HTMLElement>('[data-tool-pane]')].map(pane => pane.dataset.toolPane);
                const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
                const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

                expect(panes()).toEqual(['info']);

                let paint: FrameRequestCallback | undefined;
                await act(() => {
                    touch(tools(), 'touchstart', 260, 0, 1);
                    touch(tools(), 'touchmove', 200, 40, 1);
                    paint = frames.mock.lastCall![0];
                    const scheduled = frames.mock.calls.length;
                    touch(tools(), 'touchmove', 140, 60, 1);
                    touch(tools(), 'touchmove', 100, 80, 1);
                    expect(frames).toHaveBeenCalledTimes(scheduled);
                });

                expect(tabTrack().hasAttribute('data-dragging')).toBe(true);
                expect(track().hasAttribute('data-dragging')).toBe(false);
                expect(panes()).toEqual(['info', 'changes']);
                expect(tools().querySelector<HTMLElement>('[data-tool-pane="changes"]')!.inert).toBe(true);

                paint!(100);
                expect(tabTrack().style.transform).toBe('translate3d(-100px, 0, 0)');

                await act(() => {
                    touch(tools(), 'touchmove', 90, 90, 1);
                    touch(tools(), 'touchend', 90, 100, 0);
                });
                expect(cancel).toHaveBeenCalledWith(1);
                expect(toolTab()).toBe('changes');
                expect(tabTrack().hasAttribute('data-dragging')).toBe(false);
                expect(tabTrack().hasAttribute('data-sliding')).toBe(true);
                expect(tabTrack().style.transform).toBe('');
                expect(tabTrack().style.getPropertyValue('--tab-index')).toBe('1');
                expect(panes()).toEqual(['info', 'changes']);
                expect(tools().querySelector<HTMLElement>('[data-tool-pane="info"]')!.inert).toBe(true);

                // Tapping a distant tab in the bar cancels the in-flight slide immediately instead of animating across unmounted tabs.
                await press('Tasks', tools());
                expect(toolTab()).toBe('tasks');
                expect(tabTrack().hasAttribute('data-sliding')).toBe(false);
                expect(panes()).toEqual(['tasks']);

                // A short pull that cancels keeps the peeking neighbor mounted until the snap-back ends.
                await act(() => {
                    touch(tools(), 'touchstart', 40, 0, 1);
                    touch(tools(), 'touchmove', 70, 80, 1);
                    paint = frames.mock.lastCall![0];
                });
                paint!(120);
                expect(panes()).toEqual(['files', 'tasks']);
                await act(() => {
                    touch(tools(), 'touchend', 70, 200, 0);
                });
                expect(toolTab()).toBe('tasks');
                expect(tabTrack().hasAttribute('data-sliding')).toBe(true);
                expect(panes()).toEqual(['files', 'tasks']);

                await act(async () => {
                    await new Promise(resolve => setTimeout(resolve, 260));
                });
                expect(tabTrack().hasAttribute('data-sliding')).toBe(false);
                expect(panes()).toEqual(['tasks']);
            } finally {
                await act(async () => panelOrder.setOrder(order));
            }
        });

        it('catches an in-flight tab settle without jumping and ignores stale drag frames if tools close mid-drag', async () => {
            const order = panelOrder.order;
            const OriginalMatrix = globalThis.DOMMatrixReadOnly;
            try {
                await act(async () => panelOrder.setOrder(['info', 'changes', 'files']));
                await press(m.desktop_conversation_tools());
                await press('Info', tools());

                const tabTrack = () => tools().querySelector<HTMLElement>('[data-tool-track]')!;
                const panes = () =>
                    [...tools().querySelectorAll<HTMLElement>('[data-tool-pane]')].map(pane => pane.dataset.toolPane);
                const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);

                // Commit Info -> Changes so Info is still settling out.
                await swipe(260, 60, { count: 1, target: tools() });
                expect(toolTab()).toBe('changes');
                expect(panes()).toEqual(['info', 'changes']);

                // Simulate catching the CSS transition mid-flight at -220px while starting Changes -> Files.
                vi.stubGlobal(
                    'DOMMatrixReadOnly',
                    class {
                        m41 = -220;
                    }
                );
                const computed = vi.spyOn(window, 'getComputedStyle').mockReturnValue({
                    transform: 'matrix(1, 0, 0, 1, -220, 0)',
                } as CSSStyleDeclaration);

                let paint: FrameRequestCallback | undefined;
                await act(() => {
                    touch(tools(), 'touchstart', 260, 0, 1);
                    touch(tools(), 'touchmove', 200, 40, 1);
                    paint = frames.mock.lastCall![0];
                });
                computed.mockRestore();

                // Both the still-visible leaving pane (info) and the incoming pane (files) stay mounted at the caught offset.
                expect(panes()).toEqual(['info', 'changes', 'files']);
                expect(tabTrack().style.transform).toBe('translate3d(-220px, 0, 0)');

                // If the tools view closes while that animation frame is pending, running the stale frame must not leave an inline transform behind.
                await act(() => {
                    store.selectedProjectUi!.closeSidePanel();
                });
                expect(view()).toBe('chat');
                paint!(100);
                expect(tabTrack().style.transform).toBe('');
                await act(() => {
                    touch(tools(), 'touchend', 200, 60, 0);
                });
                expect(tabTrack().style.transform).toBe('');
            } finally {
                vi.stubGlobal('DOMMatrixReadOnly', OriginalMatrix);
                await act(async () => panelOrder.setOrder(order));
            }
        });

        it('stays on the chat when the finger comes back past its start', async () => {
            await swipe(120, 200, { count: 1, back: 5 });
            expect(view()).toBe('chat');
            expect(track().style.transform).toBe('');
        });

        it('leaves a field alone while it is typed in', async () => {
            const field = document.createElement('textarea');
            container.querySelector('main')!.append(field);

            field.focus();
            await swipe(40, 240, { count: 1, target: field });
            expect(view()).toBe('chat');

            field.blur();
            await swipe(40, 240, { count: 1, target: field });
            expect(view()).toBe('list');
            field.remove();
        });
    });

    it('has the spaces over the list and no dots under it, whatever the wide shell has', async () => {
        const spaces = () => [...container.querySelectorAll('aside button[data-space-card-row]')];

        for (const mode of ['rail', 'selector', 'tabs'] as const) {
            spaceSwitcher.setMode(mode);
            await resize(false);
            await resize(true);
            expect(spaces()).toHaveLength(store.projects.length);
            expect(container.querySelector('aside [data-project-dot]')).toBeNull();
            expect(container.querySelector(`aside [aria-label="${m.desktop_settings_space_one()}"]`)).toBeNull();
        }

        const current = spaces().filter(space => space.getAttribute('aria-current') === 'page');
        expect(current.map(space => space.getAttribute('data-space-card-row'))).toEqual([store.selectedProjectId]);
    });

    it('opens a space with one press, and stays on the list', async () => {
        await press(m.desktop_settings_copy_chats());
        const other = store.projects.find(project => project.id !== store.selectedProjectId)!;
        const space = container.querySelector<HTMLElement>(`aside [data-space-card-row="${other.id}"]`)!;

        await act(async () => space.click());
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 50));
        });
        expect(store.selectedProjectId).toBe(other.id);
        expect(view()).toBe('list');
        localStorage.clear();
    });

    it('has search and settings once, under the list', async () => {
        const footer = container.querySelector('aside [data-sidebar-footer]')!;

        for (const label of [m.desktop_settings_copy_search(), m.desktop_settings_command_open_settings()]) {
            const buttons = container.querySelectorAll(`aside button[aria-label="${label}"]`);
            expect(buttons).toHaveLength(1);
            expect(footer.contains(buttons[0]!)).toBe(true);
        }
    });

    it('starts a chat in a folder from its page, not from its row in the list', async () => {
        await press(m.desktop_settings_copy_chats());
        const row = container.querySelector<HTMLElement>('aside [role="row"][data-chat-move-place]')!;
        const labels = [...row.querySelectorAll('button')].map(button => button.getAttribute('aria-label'));

        expect(labels).toEqual([expect.stringContaining(m.desktop_conversation_collapse())]);
    });

    it('stays on the list when a space with no chat is shown for the first time', async () => {
        await press(m.desktop_settings_copy_chats());
        const empty = store.projects.find(project => project.personal)!;

        await act(async () => {
            store.selectProject(empty.id, { instant: true, remember: false });
        });
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 50));
        });

        expect(store.selectedProjectUi!.draft).toBe(true);
        expect(store.selectedProjectId).toBe(empty.id);
        expect(view()).toBe('list');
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

it('keeps the phone shell above the visual viewport keyboard and releases its frame on close', async () => {
    const viewport = Object.assign(new EventTarget(), { height: window.innerHeight - 300, offsetTop: 24 });
    vi.stubGlobal('visualViewport', viewport);
    // Remount to attach the viewport that this WebView provides at startup.
    await act(async () => reactRoot.render(null));
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={store}>
                <AppShell />
            </RootStoreProvider>
        )
    );
    const shell = container.querySelector<HTMLElement>('[data-mobile-shell]')!;
    expect([shell.style.top, shell.style.height]).toEqual(['24px', `${window.innerHeight - 300}px`]);
    expect(shell.style.getPropertyValue('--keyboard-height')).toBe('300px');
    Object.assign(viewport, { height: window.innerHeight, offsetTop: 0 });
    await act(async () => viewport.dispatchEvent(new Event('resize')));
    expect([shell.style.top, shell.style.height, shell.style.bottom]).toEqual(['', '', '']);
    expect(shell.style.getPropertyValue('--keyboard-height')).toBe('');
});
