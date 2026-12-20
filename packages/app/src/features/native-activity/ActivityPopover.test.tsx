// @vitest-environment happy-dom
import { Window as HappyWindow } from 'happy-dom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { notificationPreferences } from '../notifications/notificationPreferences';
import { NativeActivityPopover } from './ActivityPopover';

vi.mock('../../shell/ActivityStatus', async importOriginal => {
    const { ActivityMenuBody } = await importOriginal<typeof import('../../shell/ActivityStatus')>();
    const { observer } = await import('mobx-react-lite');
    return { ActivityMenuBody: observer(ActivityMenuBody) };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let reactRoot: ReturnType<typeof createRoot>;
let store: RootStore;
let popup: HappyWindow | undefined;
let stylesheets: HTMLLinkElement[] = [];

beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    reactRoot = createRoot(host);
    store = new RootStore(new FixtureTransport(), { storage: { getItem: () => null, setItem: () => {} } });
    notificationPreferences.setIndicator('header');
});

afterEach(async () => {
    act(() => reactRoot.unmount());
    notificationPreferences.setIndicator('header');
    store.dispose();
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await popup?.happyDOM.close();
    popup = undefined;
    for (const stylesheet of stylesheets) stylesheet.remove();
    stylesheets = [];
});

describe('NativeActivityPopover', () => {
    it('renders the popup after styles load, handles Escape, and cleans up on disable', async () => {
        popup = new HappyWindow({ url: 'app://clowdy/ask-overlay.html' });
        stylesheets = Array.from({ length: 2 }, () => {
            const stylesheet = document.createElement('link');
            stylesheet.rel = 'stylesheet';
            document.head.append(stylesheet);
            return stylesheet;
        });
        const setPopoverSize = vi.fn().mockResolvedValue(undefined);
        const hidePopover = vi.fn().mockResolvedValue(undefined);
        const openApp = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal('desktop', {
            platform: 'win32',
            nativeActivity: {
                update: vi.fn().mockResolvedValue(undefined),
                onOpen: () => () => {},
                setPopoverSize,
                hidePopover,
                openApp,
            },
        });
        vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
        notificationPreferences.setIndicator('menu-bar');

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <NativeActivityPopover />
                </RootStoreProvider>
            );
        });
        await act(async () => {
            popup!.dispatchEvent(new popup!.Event('load'));
        });
        expect(popup.document.querySelector('[role="menu"]')).toBeNull();
        expect(setPopoverSize).not.toHaveBeenCalled();

        const rect = new popup.DOMRect(0, 0, 288, 48);
        vi.spyOn(popup.HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect);
        const [mainStylesheet, extraStylesheet] = popup.document.querySelectorAll('link[rel="stylesheet"]');
        await act(async () => {
            mainStylesheet!.dispatchEvent(new popup!.Event('load'));
            extraStylesheet!.dispatchEvent(new popup!.Event('error'));
        });
        expect(popup.document.querySelector('[role="menu"]')).not.toBeNull();
        expect(popup.document.querySelector('[role="menuitem"]')?.textContent).toBe('Loading activity');
        expect(setPopoverSize).toHaveBeenLastCalledWith({ width: 288, height: 48 });
        expect(popup.document.body.textContent).not.toContain('Open');
        expect(openApp).not.toHaveBeenCalled();

        await act(async () => {
            store.activity.applySnapshot({ chats: [], runs: [] }, [], 0);
        });
        expect(popup.document.querySelector('[role="menuitem"]')?.textContent).toBe('No activity');

        await act(async () => {
            store.handleFeedStatus('reconnecting');
        });
        expect(popup.document.querySelector('[role="menuitem"]')?.textContent).toBe('Activity unavailable');

        await act(async () => {
            popup!.dispatchEvent(new popup!.KeyboardEvent('keydown', { key: 'Escape' }));
        });
        expect(hidePopover).toHaveBeenCalledOnce();

        await act(async () => {
            notificationPreferences.setIndicator('header');
        });
        expect(setPopoverSize).toHaveBeenLastCalledWith(null);
    });
});
