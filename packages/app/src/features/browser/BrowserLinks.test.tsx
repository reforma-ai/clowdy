// @vitest-environment happy-dom
import { observable, runInAction } from 'mobx';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { BrowserLinks } from './BrowserLinks';

const store = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('../../stores', () => ({ useRootStore: () => store.current }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
    delete (window as { desktop?: unknown }).desktop;
    vi.restoreAllMocks();
});

it('tells the browser which space the window shows, when it starts and each time it changes', async () => {
    const root = observable({
        selectedProjectId: 'prj_a' as string | undefined,
        browserSettings: { enabled: true },
        ui: { forProject: () => ({ chatId: null, openSidePanelTab: () => undefined }) },
    });
    const command = vi.fn(async () => ({ tabs: [], selectedId: null as string | null }));
    store.current = root;
    (window as { desktop?: unknown }).desktop = {
        browser: {
            command,
            setLinkDestinations: vi.fn(async () => undefined),
            setActiveChat: vi.fn(async () => undefined),
            onOpenLink: () => () => undefined,
            onControlRequested: () => () => undefined,
        },
    };
    const container = document.createElement('div');
    document.body.append(container);
    const tree = createRoot(container);

    await act(async () => tree.render(<BrowserLinks />));
    await act(async () => runInAction(() => (root.selectedProjectId = 'prj_b')));
    await act(async () => runInAction(() => (root.selectedProjectId = undefined)));

    expect(command.mock.calls).toEqual([
        [{ type: 'space', space: 'prj_a' }],
        [{ type: 'space', space: 'prj_b' }],
        [{ type: 'space', space: null }],
    ]);
    await act(async () => tree.unmount());
    container.remove();
});

/** A window with the browser bridge and the links it hands over, over a root whose switch the test turns. */
async function mount({ enabled, compactPreview }: { enabled: boolean; compactPreview?: boolean }) {
    const open = vi.fn();
    const openSidePanelTab = vi.fn();
    const panel = observable({ sidePanelOpen: false, sidePanelTab: 'info' });
    const root = observable({
        selectedProjectId: 'prj_a' as string | undefined,
        showsProjectScreen: true,
        get selectedProjectUi() {
            return panel;
        },
        browserSettings: { enabled },
        ui: { forProject: () => ({ chatId: 'cht_1', openSidePanelTab, ...panel }) },
    });
    const handlers: {
        link?: (url: string) => void;
        control?: (chatId: string) => void;
        shortcut?: (request: { space: string; tabId: string; action: 'reopen'; time: number }) => void;
    } = {};
    const command = vi.fn(async () => ({ tabs: [], selectedId: null as string | null }));
    const setLinkDestinations = vi.fn(async () => undefined);
    store.current = root;
    (window as { desktop?: unknown }).desktop = {
        browser: {
            ...(compactPreview && { compactPreview }),
            command,
            setLinkDestinations,
            setActiveChat: vi.fn(async () => undefined),
            onOpenLink: (handler: (url: string) => void) => {
                handlers.link = handler;
                return () => undefined;
            },
            onPageShortcut: (handler: NonNullable<typeof handlers.shortcut>) => {
                handlers.shortcut = handler;
                return () => undefined;
            },
            onControlRequested: (handler: (chatId: string) => void) => {
                handlers.control = handler;
                return () => undefined;
            },
        },
    };
    vi.spyOn(window, 'open').mockImplementation(open);
    const container = document.createElement('div');
    document.body.append(container);
    const tree = createRoot(container);
    await act(async () => tree.render(<BrowserLinks />));

    return {
        root,
        panel,
        handlers,
        command,
        open,
        openSidePanelTab,
        setLinkDestinations,
        async unmount() {
            await act(async () => tree.unmount());
            container.remove();
        },
    };
}

it('opens a link that main hands over in the browser panel while the built-in browser is on', async () => {
    const view = await mount({ enabled: true });

    expect(view.setLinkDestinations).toHaveBeenLastCalledWith({ web: 'system', local: 'clowdy' });
    view.handlers.link!('https://example.com/');
    expect(view.openSidePanelTab).toHaveBeenCalledWith('browser');
    expect(view.command).toHaveBeenCalledWith({ type: 'new', url: 'https://example.com/' });
    expect(view.open).not.toHaveBeenCalled();
    await view.unmount();
});

it('tells main to send every link to the system browser once the built-in browser is off, and turns that back when it is on', async () => {
    const view = await mount({ enabled: false });
    const { browserPreference } = await import('./browserPreference');
    browserPreference.setWeb('clowdy');

    await act(async () => undefined);
    expect(view.setLinkDestinations).toHaveBeenLastCalledWith({ web: 'system', local: 'system' });
    expect(view.setLinkDestinations).not.toHaveBeenCalledWith({ web: 'clowdy', local: 'clowdy' });
    await act(async () => runInAction(() => (view.root.browserSettings.enabled = true)));
    expect(view.setLinkDestinations).toHaveBeenLastCalledWith({ web: 'clowdy', local: 'clowdy' });
    await act(async () => runInAction(() => (view.root.browserSettings.enabled = false)));
    expect(view.setLinkDestinations).toHaveBeenLastCalledWith({ web: 'system', local: 'system' });
    browserPreference.setWeb('system');
    await view.unmount();
});

it('opens no tab for a link that was on its way when the browser was turned off, and gives it to the system browser', async () => {
    const view = await mount({ enabled: false });

    view.handlers.link!('https://example.com/late');
    expect(view.openSidePanelTab).not.toHaveBeenCalled();
    expect(view.command).not.toHaveBeenCalledWith({ type: 'new', url: 'https://example.com/late' });
    expect(view.open).toHaveBeenCalledExactlyOnceWith('https://example.com/late', '_blank', 'noopener');
    await view.unmount();
});

it('does not reveal the browser panel when an agent asks for control while the browser is off', async () => {
    const view = await mount({ enabled: false });

    view.handlers.control!('cht_1');
    expect(view.openSidePanelTab).not.toHaveBeenCalled();
    await act(async () => runInAction(() => (view.root.browserSettings.enabled = true)));
    view.handlers.control!('cht_1');
    expect(view.openSidePanelTab).toHaveBeenCalledWith('browser');
    await view.unmount();
});

it('gives the main process the link destinations while a space is open, and sends every link out without one', async () => {
    const view = await mount({ enabled: true });

    await act(async () => runInAction(() => (view.root.selectedProjectId = undefined)));
    await view.unmount();

    expect(view.setLinkDestinations.mock.calls).toEqual([
        [{ web: 'system', local: 'clowdy' }],
        [{ web: 'system', local: 'system' }],
        [{ web: 'system', local: 'system' }],
    ]);
});

it('opens the panel for repeat requests when compact preview is unavailable and ignores other chats', async () => {
    const view = await mount({ enabled: true });
    view.handlers.control!('cht_other');
    expect(view.openSidePanelTab).not.toHaveBeenCalled();
    view.handlers.control!('cht_1');
    view.handlers.control!('cht_1');
    expect(view.openSidePanelTab).toHaveBeenCalledTimes(2);
    expect(view.openSidePanelTab).toHaveBeenLastCalledWith('browser');
    await view.unmount();
});

it('leaves the side panel closed on agent control requests when compact preview is enabled', async () => {
    const view = await mount({ enabled: true, compactPreview: true });
    view.handlers.control!('cht_1');
    expect(view.openSidePanelTab).not.toHaveBeenCalled();
    await view.unmount();
});

it('discards native shortcuts after their project changes or their request expires', async () => {
    const view = await mount({ enabled: true });
    view.panel.sidePanelOpen = true;
    view.panel.sidePanelTab = 'browser';
    view.command.mockClear();
    view.handlers.shortcut!({ space: 'other', tabId: 't', action: 'reopen', time: Date.now() });
    view.handlers.shortcut!({ space: 'prj_a', tabId: 't', action: 'reopen', time: Date.now() - 1000 });
    expect(view.command).not.toHaveBeenCalled();
    await view.unmount();
});

it('keeps focus in browser chrome after reopening from a native page', async () => {
    const view = await mount({ enabled: true });
    view.panel.sidePanelOpen = true;
    view.panel.sidePanelTab = 'browser';
    view.command.mockResolvedValue({ tabs: [], selectedId: 't' });
    const chrome = document.createElement('div');
    chrome.dataset.browserToastAnchor = '';
    const address = document.createElement('input');
    chrome.append(address);
    document.body.append(chrome);
    await act(async () => {
        view.handlers.shortcut!({ space: 'prj_a', tabId: 't', action: 'reopen', time: Date.now() });
    });
    expect(view.command).toHaveBeenLastCalledWith({ type: 'reopen', space: 'prj_a' });
    expect(document.activeElement).toBe(address);
    chrome.remove();
    await view.unmount();
});
