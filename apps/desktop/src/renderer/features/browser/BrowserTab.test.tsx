// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import BrowserTab from './BrowserTab';

import type { BrowserState } from '../../../shared/browser';

const closeSidePanel = vi.hoisted(() => vi.fn());

vi.mock('../../stores', () => {
    const projectUi = { closeSidePanel };

    return { useRootStore: () => ({ ui: { settingsOpen: false } }), useProjectUi: () => projectUi };
});
vi.mock('./browserBounds', () => ({ watchBrowserBounds: () => () => undefined }));
vi.mock('./browserImportOffer', () => ({ shouldOfferBrowserImport: () => false }));
vi.mock('./BrowserWelcome', () => ({ BrowserWelcome: () => null }));
vi.mock('../sidePanel/ClosePanelButton', () => ({ ClosePanelButton: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
    delete (window as { desktop?: unknown }).desktop;
    closeSidePanel.mockClear();
});

it('shows agent control in the address bar and restores pause controls when paused', async () => {
    const state: BrowserState = {
        selectedId: 'one',
        tabs: [
            {
                id: 'one',
                title: 'Example',
                url: 'https://example.test',
                loading: false,
                canGoBack: false,
                canGoForward: false,
                error: null,
                control: { phase: 'active', callTitle: 'Inspect the form' },
            },
        ],
    };
    let update: (state: BrowserState) => void = () => {};
    const command = vi.fn().mockResolvedValue(state);
    Object.defineProperty(window, 'desktop', {
        configurable: true,
        value: {
            browser: {
                command,
                onState: (callback: typeof update) => {
                    update = callback;
                    return () => {};
                },
                onFocusAddress: () => () => {},
            },
        },
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        await act(async () => root.render(<BrowserTab />));
        const status = container.querySelector('[role="status"]')!;
        const address = container.querySelector('input[aria-label="Address or search"]')!;
        const pause = container.querySelector<HTMLButtonElement>('button[aria-label="Pause agent control"]')!;
        expect(status.textContent).toBe('Agent controls this tab');
        expect(pause.parentElement?.contains(address)).toBe(true);
        expect([...container.querySelectorAll('button')].some(button => button.textContent === 'Stop')).toBe(false);
        await act(async () => pause.click());
        expect(command).toHaveBeenCalledWith({ type: 'agentPause' });
        await act(async () =>
            update({
                ...state,
                tabs: [{ ...state.tabs[0], control: { phase: 'paused', callTitle: 'Inspect the form' } }],
            })
        );
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Paused');
        expect([...container.querySelectorAll('button')].map(button => button.textContent)).toContain('Resume');
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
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
        const preview = () => container.querySelector('[aria-hidden="true"][class*="addressText"]');
        expect(preview()?.textContent).toBe('example.com/path');
        expect(preview()?.lastElementChild?.textContent).toBe('/path');
        await act(async () => input.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })));
        expect(document.activeElement).toBe(input);
        expect(input.value).toBe('https://example.com/path');
        expect(preview()).toBeNull();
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
        expect(preview()?.textContent).toBe('example.com/path');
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

it('offers dismissal retry only for an isolated dialog and always permits closing the tab', async () => {
    const state: BrowserState = {
        selectedId: 'one',
        tabs: [
            {
                id: 'one',
                title: 'Example',
                url: 'https://example.test',
                loading: false,
                canGoBack: false,
                canGoForward: false,
                error: null,
                control: { phase: 'isolated', isolation: 'cleanup' },
            },
        ],
    };
    let update: (state: BrowserState) => void = () => {};
    const command = vi.fn().mockResolvedValue(state);
    Object.defineProperty(window, 'desktop', {
        configurable: true,
        value: {
            browser: {
                command,
                onState: (callback: typeof update) => {
                    update = callback;
                    return () => {};
                },
                onFocusAddress: () => () => {},
            },
        },
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const button = (name: string) => [...container.querySelectorAll('button')].find(item => item.textContent === name);
    try {
        await act(async () => root.render(<BrowserTab />));
        expect(button('Retry dismissal')).toBeUndefined();
        expect(button('Close tab')).toBeDefined();
        await act(async () =>
            update({
                ...state,
                tabs: [
                    {
                        ...state.tabs[0],
                        control: {
                            phase: 'isolated',
                            isolation: 'dialog',
                            retryAvailable: false,
                        },
                    },
                ],
            })
        );
        expect(button('Retry dismissal')?.disabled).toBe(true);
        await act(async () =>
            update({
                ...state,
                tabs: [
                    {
                        ...state.tabs[0],
                        control: {
                            phase: 'isolated',
                            isolation: 'dialog',
                            retryAvailable: true,
                        },
                    },
                ],
            })
        );
        expect(button('Retry dismissal')?.disabled).toBe(false);
        await act(async () => button('Retry dismissal')?.click());
        expect(command).toHaveBeenCalledWith({ type: 'agentRetry', id: 'one' });
        await act(async () => button('Close tab')?.click());
        expect(command).toHaveBeenCalledWith({ type: 'agentClose', id: 'one' });
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});

it('shuts the side panel when the last tab is closed, and not when the browser starts with none', async () => {
    const tab = {
        id: 'one',
        title: 'Example',
        url: 'https://example.test',
        loading: false,
        canGoBack: false,
        canGoForward: false,
        error: null,
    };
    const open: BrowserState = { selectedId: 'one', tabs: [tab, { ...tab, id: 'two' }] };
    let update: (state: BrowserState) => void = () => {};
    Object.defineProperty(window, 'desktop', {
        configurable: true,
        value: {
            browser: {
                command: vi.fn().mockResolvedValue(open),
                onState: (callback: typeof update) => {
                    update = callback;
                    return () => {};
                },
                onFocusAddress: () => () => {},
            },
        },
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        await act(async () => root.render(<BrowserTab />));
        await act(async () => update({ selectedId: 'two', tabs: [{ ...tab, id: 'two' }] }));
        expect(closeSidePanel).not.toHaveBeenCalled();
        await act(async () => update({ selectedId: null, tabs: [] }));
        expect(closeSidePanel).toHaveBeenCalledTimes(1);
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }

    Object.defineProperty(window, 'desktop', {
        configurable: true,
        value: {
            browser: {
                command: vi.fn().mockResolvedValue({ selectedId: null, tabs: [] }),
                onState: () => () => {},
                onFocusAddress: () => () => {},
            },
        },
    });
    const emptyContainer = document.createElement('div');
    document.body.append(emptyContainer);
    const emptyRoot = createRoot(emptyContainer);
    try {
        await act(async () => emptyRoot.render(<BrowserTab />));
        expect(closeSidePanel).toHaveBeenCalledTimes(1);
    } finally {
        await act(async () => emptyRoot.unmount());
        emptyContainer.remove();
    }
});
