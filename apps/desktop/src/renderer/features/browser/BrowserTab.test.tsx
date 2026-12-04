// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import BrowserTab from './BrowserTab';

vi.mock('../../stores', () => ({ useRootStore: () => ({ ui: { settingsOpen: false } }) }));
vi.mock('./browserBounds', () => ({ watchBrowserBounds: () => () => undefined }));
vi.mock('./browserImportOffer', () => ({ shouldOfferBrowserImport: () => false }));
vi.mock('./BrowserWelcome', () => ({ BrowserWelcome: () => null }));
vi.mock('../sidePanel/ClosePanelButton', () => ({ ClosePanelButton: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
    delete (window as { desktop?: unknown }).desktop;
});

it('shows the full address on focus and selects it when requested by the keyboard shortcut', async () => {
    const state = {
        selectedId: 'one',
        tabs: [
            {
                id: 'one',
                title: 'Example',
                url: 'https://example.com/path',
                loading: false,
                canGoBack: false,
                canGoForward: false,
                error: null,
            },
        ],
    };
    let focusAddress = () => {};
    const command = vi.fn().mockResolvedValue(state);
    Object.defineProperty(window, 'desktop', {
        configurable: true,
        value: {
            browser: {
                command,
                onState: () => () => {},
                onFocusAddress: (callback: () => void) => {
                    focusAddress = callback;
                    return () => {};
                },
            },
        },
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        await act(async () => root.render(<BrowserTab />));
        const input = container.querySelector<HTMLInputElement>('input[aria-label="Address or search"]')!;
        expect(input.value).toBe('example.com/path');
        await act(async () => input.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })));
        expect(document.activeElement).toBe(input);
        expect(input.value).toBe('https://example.com/path');
        expect(input.selectionStart).toBe(0);
        expect(input.selectionEnd).toBe(input.value.length);
        const openExternal = container.querySelector<HTMLButtonElement>(
            'button[aria-label="Open in external browser"]'
        )!;
        expect(openExternal.disabled).toBe(false);
        await act(async () => openExternal.click());
        expect(command).toHaveBeenCalledWith({ type: 'openExternal', id: 'one' });
        await act(async () => input.blur());
        await act(async () => focusAddress());
        expect(input.value).toBe('https://example.com/path');
        expect(input.selectionStart).toBe(0);
        expect(input.selectionEnd).toBe(input.value.length);
        await act(async () => input.blur());
        expect(input.value).toBe('example.com/path');
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});

it('lets a web page that is a file go to the system browser, and no other file', async () => {
    const tab = (url: string) => ({
        selectedId: 'one',
        tabs: [{ id: 'one', title: 'File', url, loading: false, canGoBack: false, canGoForward: false, error: null }],
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const external = () =>
        container.querySelector<HTMLButtonElement>('button[aria-label="Open in external browser"]')!.disabled;

    try {
        for (const [url, disabled] of [
            ['file:///Users/dev/lab/style-picker.html', false],
            ['file:///Applications/Calculator.app', true],
            ['file:///Users/dev/lab/data.json', true],
        ] as const) {
            Object.defineProperty(window, 'desktop', {
                configurable: true,
                value: {
                    browser: {
                        command: vi.fn().mockResolvedValue(tab(url)),
                        onState: () => () => {},
                        onFocusAddress: () => () => {},
                    },
                },
            });
            await act(async () => root.render(<BrowserTab key={url} />));
            expect([url, external()]).toEqual([url, disabled]);
        }
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});
