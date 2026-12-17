// @vitest-environment happy-dom
import { Window as HappyWindow } from 'happy-dom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { notificationPreferences } from '../notifications/notificationPreferences';
import { NativeActivityPopover } from './ActivityPopover';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let reactRoot: ReturnType<typeof createRoot>;
let store: RootStore;
let popup: HappyWindow | undefined;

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
});

describe('NativeActivityPopover', () => {
    it('renders into the popup window, triggers openApp and hidePopover, and cleans up on disable', async () => {
        popup = new HappyWindow({ url: 'app://clowdy/ask-overlay.html' });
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

        const openButton = popup.document.querySelector('button');
        expect(openButton?.textContent).toBe('Open');
        await act(async () => openButton!.click());
        expect(openApp).toHaveBeenCalledOnce();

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
