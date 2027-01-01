// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { ProjectProvider } from '../../stores/hooks';
import { NewChatDrafts } from '../../stores/NewChatDrafts';
import { resolveCloseTarget } from '../sidePanel/closeTarget';
import BrowserTab from './BrowserTab';
import DeviceBrowserPage from './DeviceBrowserPage';
import { siteIcons } from './siteIcons';

import type { BrowserBounds, BrowserState, DeviceBrowserBridge } from '../../bridge/browser';
import type { BrowserAnnotationCommand, BrowserAnnotationEvent } from '../../bridge/browserAnnotation';
import type { AnnotationDraftState, Transport } from '../../daemon/transport';
import type { ProjectState } from '../../stores/ProjectState';

const closeSidePanel = vi.hoisted(() => vi.fn());
const importOffer = vi.hoisted(() => ({ value: false }));
const cardMounts = vi.hoisted(() => vi.fn());
const setBrowserPage = vi.hoisted(() => vi.fn());
const annotationDraft = vi.hoisted(() => ({
    id: undefined as string | undefined,
    binding: undefined as { daemonId: string; state: ProjectState; transport: Transport } | undefined,
}));

vi.mock('../../stores', () => {
    const projectUi = {
        closeSidePanel,
        setBrowserPage,
        projectId: 'sidebar',
        get draft() {
            return !!annotationDraft.id;
        },
        get draftId() {
            return annotationDraft.id;
        },
        get sidePanelPlace() {
            return annotationDraft.binding ? {} : undefined;
        },
    };

    return {
        useRootStore: () => ({
            ui: { settingsOpen: false },
            uiProjectIdFor: () => projectUi.projectId,
            activePlaceBinding: () => annotationDraft.binding,
        }),
        useProjectUi: () => projectUi,
    };
});
const watcher = vi.hoisted(() => ({
    initialBounds: null as BrowserBounds | null,
    report: (_bounds: BrowserBounds | null, _covered: boolean) => {},
}));

vi.mock('./browserBounds', () => ({
    watchBrowserBounds: (_host: HTMLElement, send: typeof watcher.report) => {
        watcher.report = send;
        if (watcher.initialBounds) send(watcher.initialBounds, false);

        return () => undefined;
    },
}));
vi.mock('./browserImportOffer', () => ({ shouldOfferBrowserImport: () => importOffer.value }));
vi.mock('./BrowserWelcome', () => ({ BrowserWelcome: () => null }));
vi.mock('./BrowserServers', async () => {
    const { useEffect } = await import('react');

    return {
        BrowserServersCard: ({ mode, coversPage }: { mode?: string; coversPage?: boolean }) => {
            useEffect(() => cardMounts(), []);

            return <div data-testid="servers-card" data-mode={mode} data-covers-page={String(coversPage ?? true)} />;
        },
        useBrowserServers: () => [],
    };
});
vi.mock('../sidePanel/ClosePanelButton', () => ({ ClosePanelButton: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
    delete (window as { desktop?: unknown }).desktop;
    closeSidePanel.mockClear();
    setBrowserPage.mockClear();
    cardMounts.mockClear();
    importOffer.value = false;
    watcher.initialBounds = null;
    annotationDraft.id = undefined;
    annotationDraft.binding = undefined;
});

it('protects the tab while the agent is working and restores its close control when paused', async () => {
    const favicon = 'data:image/png;base64,iVBORw0KGgo=';
    const state: BrowserState = {
        selectedId: 'one',
        tabs: [
            {
                id: 'one',
                title: 'Example',
                url: 'https://example.test',
                favicon,
                loading: false,
                canGoBack: false,
                canGoForward: false,
                error: null,
                control: { phase: 'active', callTitle: 'Inspect the form' },
            },
            {
                id: 'two',
                title: 'Other page',
                url: 'https://other.test',
                loading: false,
                canGoBack: false,
                canGoForward: false,
                error: null,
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
        const status = container.querySelector<HTMLElement>('[role="status"]')!;
        const address = container.querySelector('input[aria-label="Address or search"]')!;
        expect(status.textContent).toBe('Agent working');
        expect(status.closest('[slot="suffix"]')?.parentElement?.contains(address)).toBe(true);
        expect([...container.querySelectorAll('button')].some(button => button.textContent === 'Stop')).toBe(false);
        expect(status.closest('button')).toBeNull();
        await act(async () => status.click());
        expect(command).not.toHaveBeenCalledWith({ type: 'agentPause' });

        await act(async () => update({ ...state, selectedId: 'two' }));
        const tab = container.querySelector<HTMLButtonElement>('[role="tab"][aria-description="Agent working"]')!;
        const closeButton = (title: string) => container.querySelector(`button[aria-label="Close ${title}"]`);
        expect(tab.textContent).toBe('Example');
        expect(tab.getAttribute('aria-selected')).toBe('false');
        expect(tab.querySelector('svg')).not.toBeNull();
        expect(tab.querySelector('img')).toBeNull();
        expect(closeButton('Example')).toBeNull();
        expect(closeButton('Other page')).not.toBeNull();
        await act(async () => {
            tab.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 }));
            tab.click();
        });
        expect(command).not.toHaveBeenCalledWith({ type: 'close', id: 'one' });
        expect(command).toHaveBeenCalledWith({ type: 'select', id: 'one' });

        await act(async () =>
            update({
                ...state,
                tabs: [
                    { ...state.tabs[0], control: { phase: 'paused', callTitle: 'Inspect the form' } },
                    state.tabs[1],
                ],
            })
        );
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Paused');
        expect([...container.querySelectorAll('button')].map(button => button.textContent)).toContain('Resume');
        expect(tab.querySelector('img')?.getAttribute('src')).toBe(favicon);
        expect(closeButton('Example')).not.toBeNull();
        await act(async () => void tab.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 })));
        expect(command).toHaveBeenCalledWith({ type: 'close', id: 'one' });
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

it('hides cleanup isolation, keeps retry for dialogs without a duplicate close button, and closes via the tab button', async () => {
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
        expect(container.textContent).not.toContain('Browser control could not finish safely');
        expect(button('Retry dismissal')).toBeUndefined();
        expect(button('Close tab')).toBeUndefined();
        await act(async () =>
            update({
                ...state,
                tabs: [
                    {
                        ...state.tabs[0],
                        control: {
                            phase: 'isolated',
                            isolation: 'waiting',
                        },
                    },
                ],
            })
        );
        expect(container.textContent).toContain('This tab is isolated while browser control is ending');
        expect(button('Close tab')).toBeUndefined();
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
        expect(button('Close tab')).toBeUndefined();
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
        await act(async () =>
            container.querySelector<HTMLButtonElement>('button[aria-label="Close Example"]')?.click()
        );
        expect(command).toHaveBeenCalledWith({ type: 'close', id: 'one' });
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

describe('the empty tab', () => {
    const tab = (id: string, url: string, extra: object = {}) => ({
        id,
        title: url,
        url,
        loading: false,
        canGoBack: false,
        canGoForward: false,
        error: null,
        ...extra,
    });
    let container: HTMLDivElement;
    let root: ReturnType<typeof createRoot>;
    let update: (state: BrowserState) => void = () => {};

    /** The browser panel with the bridge's first state; `update` sends it a later one. */
    async function show(state: BrowserState) {
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: {
                browser: {
                    command: vi.fn().mockResolvedValue(state),
                    onState: (callback: typeof update) => {
                        update = callback;
                        return () => {};
                    },
                    onFocusAddress: () => () => {},
                },
            },
        });
        container = document.createElement('div');
        document.body.append(container);
        root = createRoot(container);
        await act(async () => root.render(<BrowserTab />));
    }
    const card = () => container.querySelector('[data-testid="servers-card"]');

    afterEach(async () => {
        await act(async () => root.unmount());
        container.remove();
    });

    it('shows the servers in place of a blank page, takes them away once a page is loaded, and has no Servers button in the toolbar', async () => {
        await show({ selectedId: 'one', tabs: [tab('one', 'about:blank')] });
        expect(!!card()).toBe(true);
        // The card on the empty tab is the only place of the servers in the browser: the toolbar has no button for them.
        expect(container.querySelector('button[aria-label="Servers"]')).toBeNull();

        await act(async () => update({ selectedId: 'one', tabs: [tab('one', 'http://localhost:3000')] }));
        expect(!!card()).toBe(false);
    });

    it('leaves the page area on show while there is no tab at all, so an agent asking for the browser gets its tab opened there', async () => {
        await show({ selectedId: null, tabs: [] });
        expect(card()?.getAttribute('data-covers-page')).toBe('false');

        await act(async () => update({ selectedId: 'one', tabs: [tab('one', 'about:blank')] }));
        expect(card()?.getAttribute('data-covers-page')).toBe('true');
    });

    it('keeps the servers off a blank tab that the agent controls', async () => {
        await show({
            selectedId: 'one',
            tabs: [tab('one', 'about:blank', { control: { phase: 'active', callTitle: 'Open the app' } })],
        });

        expect(card()).toBeNull();
    });

    it('waits for the import offer to be answered before it draws the servers', async () => {
        importOffer.value = true;
        await show({ selectedId: 'one', tabs: [tab('one', 'about:blank')] });

        expect(card()).toBeNull();
    });

    it('starts the servers over for each empty tab, so a Play pressed in one is not carried into another', async () => {
        await show({ selectedId: 'one', tabs: [tab('one', 'about:blank'), tab('two', 'about:blank')] });
        await act(async () =>
            update({ selectedId: 'two', tabs: [tab('one', 'about:blank'), tab('two', 'about:blank')] })
        );

        expect(cardMounts).toHaveBeenCalledTimes(2);
    });
});

describe('the new tab page', () => {
    const tab = (id: string, url = `https://${id}.test/`) => ({
        id,
        title: id,
        url,
        loading: false,
        canGoBack: true,
        canGoForward: false,
        error: null,
    });
    const two: BrowserState = { selectedId: 'one', tabs: [tab('one'), tab('two')] };
    let container: HTMLDivElement;
    let root: ReturnType<typeof createRoot>;
    let update: (state: BrowserState) => void = () => {};
    let newTabRequested = () => {};
    let command = vi.fn();

    /** The browser panel on `state`; every command answers with it. */
    async function show(state: BrowserState) {
        command = vi.fn().mockResolvedValue(state);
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
                    onNewTab: (callback: () => void) => {
                        newTabRequested = callback;
                        return () => {};
                    },
                },
            },
        });
        container = document.createElement('div');
        document.body.append(container);
        root = createRoot(container);
        await act(async () => root.render(<BrowserTab />));
    }
    const card = () => container.querySelector<HTMLElement>('[data-testid="servers-card"]');
    const plus = () => container.querySelector<HTMLButtonElement>('button[aria-label="New tab"]')!;
    const address = () => container.querySelector<HTMLInputElement>('input[aria-label="Address or search"]')!;
    const selectedTabs = () =>
        [...container.querySelectorAll('[role="tab"]')].map(item => item.getAttribute('aria-selected') === 'true');
    const commandsOf = (type: string) => command.mock.calls.filter(([sent]) => sent.type === type);

    afterEach(async () => {
        await act(async () => root.unmount());
        container.remove();
    });

    it('opens no tab of its own when the panel has none, and when [+] is pressed', async () => {
        await show({ selectedId: null, tabs: [] });
        expect([card()?.dataset.mode, plus().getAttribute('aria-pressed')]).toEqual(['browser-new-tab', 'true']);

        await show(two);
        await act(async () => plus().click());

        expect(commandsOf('new')).toEqual([]);
    });

    it('makes [+] the active tab, with the new tab page and an empty address, until an address is entered', async () => {
        await show(two);
        expect([selectedTabs(), plus().getAttribute('aria-pressed'), card()]).toEqual([[true, false], 'false', null]);

        await act(async () => plus().click());

        expect([selectedTabs(), plus().getAttribute('aria-pressed'), card()?.dataset.mode]).toEqual([
            [false, false],
            'true',
            'browser-new-tab',
        ]);
        expect([address().value, document.activeElement === address()]).toEqual(['', true]);
        // The tab that is hidden behind the page is not the one these belong to.
        expect(container.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!.disabled).toBe(true);
        expect(container.querySelector<HTMLButtonElement>('button[aria-label="Reload"]')!.disabled).toBe(true);

        await act(async () => update({ selectedId: 'one', tabs: [tab('one'), tab('two')] }));
        expect(plus().getAttribute('aria-pressed')).toBe('true');
    });

    it('opens a new tab for the address, instead of loading it in the tab that was selected', async () => {
        await show(two);
        await act(async () => plus().click());
        await act(async () => {
            const input = address();
            const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;

            set.call(input, 'example.com');
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () =>
            address().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        );

        expect(commandsOf('new')).toEqual([[{ type: 'new', url: 'https://example.com/' }]]);
        expect(commandsOf('navigate')).toEqual([]);
        // Even when the tab that comes up is the one that was selected before: the draft is over.
        expect([plus().getAttribute('aria-pressed'), selectedTabs()]).toEqual(['false', [true, false]]);
    });

    it('ends when a tab is chosen, and does not come back when the same tab is selected later', async () => {
        await show(two);
        await act(async () => plus().click());
        await act(async () => container.querySelectorAll<HTMLElement>('[role="tab"]')[1].click());

        expect(commandsOf('select')).toEqual([[{ type: 'select', id: 'two' }]]);
        expect([plus().getAttribute('aria-pressed'), card()]).toEqual(['false', null]);

        await act(async () => update({ selectedId: 'two', tabs: [tab('one'), tab('two')] }));
        await act(async () => update({ selectedId: 'one', tabs: [tab('one'), tab('two')] }));
        expect([plus().getAttribute('aria-pressed'), selectedTabs()]).toEqual(['false', [true, false]]);
    });

    it('ends when another tab comes up, as one the agent opened does', async () => {
        await show(two);
        await act(async () => plus().click());
        await act(async () => update({ selectedId: 'three', tabs: [tab('one'), tab('two'), tab('three')] }));

        expect([plus().getAttribute('aria-pressed'), selectedTabs()]).toEqual(['false', [false, false, true]]);
    });

    it('starts from the shortcut of a page, and starts over for each draft', async () => {
        await show(two);
        await act(async () => newTabRequested());
        expect([plus().getAttribute('aria-pressed'), document.activeElement === address()]).toEqual(['true', true]);

        await act(async () => update({ selectedId: 'two', tabs: [tab('one'), tab('two')] }));
        await act(async () => newTabRequested());
        expect(cardMounts).toHaveBeenCalledTimes(2);
    });

    it('keeps the panel open on the new tab page when the last existing tab is closed while drafting', async () => {
        await show({ selectedId: 'one', tabs: [tab('one')] });
        await act(async () => plus().click());
        expect(plus().getAttribute('aria-pressed')).toBe('true');

        await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Close one"]')!.click());
        expect(commandsOf('close')).toEqual([[{ type: 'close', id: 'one' }]]);
        await act(async () => update({ selectedId: null, tabs: [] }));

        expect(closeSidePanel).not.toHaveBeenCalled();
        expect([plus().getAttribute('aria-pressed'), card()?.dataset.mode]).toEqual(['true', 'browser-new-tab']);

        // Once a tab is opened again and closed without a draft, the panel closes.
        await act(async () => update({ selectedId: 'two', tabs: [tab('two')] }));
        await act(async () => update({ selectedId: null, tabs: [] }));
        expect(closeSidePanel).toHaveBeenCalledTimes(1);
    });

    it('keeps the draft active when the previously selected tab is closed while other tabs remain', async () => {
        await show(two);
        await act(async () => plus().click());
        expect(plus().getAttribute('aria-pressed')).toBe('true');

        await act(async () => update({ selectedId: 'two', tabs: [tab('two')] }));
        expect([plus().getAttribute('aria-pressed'), selectedTabs(), card()?.dataset.mode]).toEqual([
            'true',
            [false],
            'browser-new-tab',
        ]);

        await act(async () => update({ selectedId: null, tabs: [] }));
        expect(closeSidePanel).not.toHaveBeenCalled();
        expect([plus().getAttribute('aria-pressed'), card()?.dataset.mode]).toEqual(['true', 'browser-new-tab']);
    });
});

describe('the page menu in the toolbar', () => {
    const page = (extra: Record<string, unknown> = {}): BrowserState => ({
        selectedId: 'one',
        tabs: [
            {
                id: 'one',
                title: 'Example',
                url: 'https://example.com/',
                loading: false,
                canGoBack: false,
                canGoForward: false,
                error: null,
                ...extra,
            },
        ],
    });
    let update: (state: BrowserState) => void = () => {};
    let command: ReturnType<typeof vi.fn>;
    const container = document.createElement('div');
    const root = createRoot(container);
    const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    const bar = () => container.querySelector('[role="search"]');
    const field = () => container.querySelector<HTMLInputElement>('input[aria-label="Find in page"]');

    const show = async (state: BrowserState, extra: Record<string, unknown> = {}) => {
        command = vi.fn().mockResolvedValue(state);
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
                    ...extra,
                },
            },
        });
        document.body.append(container);
        await act(async () => root.render(<BrowserTab />));
    };

    afterEach(async () => {
        await act(async () => root.render(null));
        container.remove();
    });

    it('puts the More button at the end of the toolbar, and opens the menu with the zoom of the page', async () => {
        await show(page({ zoom: 150 }));
        const toolbar = button('More')!.parentElement!;
        const labels = [...toolbar.querySelectorAll('button')].map(item => item.getAttribute('aria-label'));

        expect(labels.at(-1)).toBe('More');
        expect(labels).not.toContain('Servers');

        await act(async () => button('More')!.click());

        expect(document.body.querySelector('[role="menu"]')?.textContent).toContain('150%');
    });

    it('puts the device size button just before More, with an accessible width', async () => {
        const viewport = { width: 402, height: 874, mobile: true, deviceScaleFactor: 3, device: 'iphone-18-pro' };
        await show(page({ viewport }));
        const size = container.querySelector<HTMLButtonElement>('button[aria-label^="Device size"]')!;

        expect(size.nextElementSibling).toBe(button('More'));
        expect(size.textContent).toBe('');
        expect(size.getAttribute('aria-label')).toBe('Device size, 402 pixels wide');
        expect(size.disabled).toBe(false);

        await act(async () => update(page({ viewport: { ...viewport, width: 1000, mobile: false } })));
        expect(size.getAttribute('aria-label')).toBe('Device size, 1000 pixels wide');
    });

    it('sets the size of the tab from the picker, and leaves a draft without a button to press', async () => {
        await show(page());
        const size = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Device size"]')!;

        await act(async () => size().click());
        const max = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(item =>
            item.textContent?.startsWith('iPhone 18 Pro Max')
        )!;
        await act(async () => max.click());

        expect(command).toHaveBeenCalledWith({
            type: 'viewport',
            viewport: { width: 440, height: 956, mobile: true, deviceScaleFactor: 3, device: 'iphone-18-pro-max' },
        });

        await act(async () => update({ tabs: [], selectedId: null }));
        expect(size().disabled).toBe(true);
    });

    it('leaves Clear browsing data out of the menu where the shell cannot delete it', async () => {
        await show(page());
        await act(async () => button('More')!.click());

        expect(document.body.querySelector('[role="menu"]')?.textContent).not.toContain('Clear browsing data');
    });

    it('offers Clear browsing data where the shell can delete it', async () => {
        await show(page(), { clearBrowsingData: vi.fn() });
        await act(async () => button('More')!.click());

        expect(document.body.querySelector('[role="menu"]')?.textContent).toContain('Clear browsing data');
    });

    it('shows 100% for a page that reports no zoom, and sends the zoom of the menu', async () => {
        await show(page());
        await act(async () => button('More')!.click());

        expect(document.body.querySelector('[role="menu"]')?.textContent).toContain('100%');

        await act(async () => document.body.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!.click());

        expect(command).toHaveBeenCalledWith({ type: 'zoom', step: 'in' });
    });

    it('draws the find bar of the selected tab under the toolbar, with the matches the page counted', async () => {
        await show(page());
        expect(bar()).toBeNull();

        await act(async () => update(page({ find: { text: 'needle', ordinal: 2, matches: 7, request: 1 } })));

        expect(bar()).not.toBeNull();
        expect(field()?.value).toBe('needle');
        expect(bar()?.textContent).toContain('2 of 7');
        expect(document.activeElement).toBe(field());
    });

    it('searches, steps and closes through commands', async () => {
        await show(page({ find: { text: '', ordinal: 0, matches: 0, request: 1 } }));

        await act(async () => {
            const input = field()!;
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'needle');
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        expect(command).toHaveBeenLastCalledWith({ type: 'find', text: 'needle', forward: true, findNext: false });

        await act(async () => button('Next match')!.click());
        expect(command).toHaveBeenLastCalledWith({ type: 'find', text: 'needle', forward: true, findNext: true });

        await act(async () => button('Close find')!.click());
        expect(command).toHaveBeenLastCalledWith({ type: 'stopFind' });

        // The page ends the search itself when it navigates or another tab is chosen: no find in the state, no bar.
        await act(async () => update(page()));
        expect(bar()).toBeNull();
    });
});

describe('the page on show', () => {
    const tab = (extra: Record<string, unknown> = {}) => ({
        id: 'one',
        title: 'Pricing',
        url: 'https://example.com/pricing',
        loading: false,
        canGoBack: false,
        canGoForward: false,
        error: null,
        ...extra,
    });
    const mount = async (state: BrowserState) => {
        let update: (state: BrowserState) => void = () => {};
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: {
                browser: {
                    command: vi.fn().mockResolvedValue(state),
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
        await act(async () => root.render(<BrowserTab />));

        return {
            update: (next: BrowserState) => act(async () => update(next)),
            unmount: async () => {
                await act(async () => root.unmount());
                container.remove();
            },
        };
    };

    it('tells the project the address and title of the selected page, and takes them back when the tab goes', async () => {
        const view = await mount({ selectedId: 'one', tabs: [tab()] });

        expect(setBrowserPage).toHaveBeenLastCalledWith({ url: 'https://example.com/pricing', title: 'Pricing' });

        await view.update({ selectedId: 'one', tabs: [tab({ title: 'Plans', url: 'https://example.com/plans' })] });
        expect(setBrowserPage).toHaveBeenLastCalledWith({ url: 'https://example.com/plans', title: 'Plans' });

        await view.unmount();
        expect(setBrowserPage).toHaveBeenLastCalledWith(null);
    });

    it('has no page to tell of for a blank tab or no tab at all', async () => {
        const view = await mount({ selectedId: 'one', tabs: [tab({ url: 'about:blank', title: '' })] });
        expect(setBrowserPage).toHaveBeenLastCalledWith(null);

        await view.update({ selectedId: null, tabs: [] });
        expect(setBrowserPage).toHaveBeenLastCalledWith(null);
        await view.unmount();
    });

    it('has none while the panel is on its new tab page', async () => {
        let startDraft: () => void = () => {};
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: {
                browser: {
                    command: vi.fn().mockResolvedValue({ selectedId: 'one', tabs: [tab()] }),
                    onState: () => () => {},
                    onFocusAddress: () => () => {},
                    onNewTab: (callback: () => void) => {
                        startDraft = callback;
                        return () => {};
                    },
                },
            },
        });
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        await act(async () => root.render(<BrowserTab />));
        expect(setBrowserPage).toHaveBeenLastCalledWith({ url: 'https://example.com/pricing', title: 'Pricing' });

        await act(async () => startDraft());
        expect(setBrowserPage).toHaveBeenLastCalledWith(null);

        await act(async () => root.unmount());
        container.remove();
    });
});

it('remembers the icon of each site its tabs show, from the state it reads and from the ones it is sent', async () => {
    const ICON = 'data:image/png;base64,iVBORw0KGgo=';
    const NEXT = 'data:image/png;base64,AAAA';
    const tab = (id: string, url: string, favicon?: string) => ({
        id,
        title: id,
        url,
        ...(favicon && { favicon }),
        loading: false,
        canGoBack: false,
        canGoForward: false,
        error: null,
    });
    let update: (state: BrowserState) => void = () => {};
    Object.defineProperty(window, 'desktop', {
        configurable: true,
        value: {
            browser: {
                command: vi
                    .fn()
                    .mockResolvedValue({ selectedId: 'one', tabs: [tab('one', 'https://reforma.ai/pricing', ICON)] }),
                onState: (callback: typeof update) => {
                    update = callback;
                    return () => {};
                },
                onFocusAddress: () => () => {},
            },
        },
    });
    siteIcons.clear();
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(<BrowserTab />));

    expect(siteIcons.iconOf('https://reforma.ai')).toBe(ICON);

    await act(async () =>
        update({
            selectedId: 'two',
            tabs: [tab('one', 'https://reforma.ai', ICON), tab('two', 'http://localhost:3000/', NEXT)],
        })
    );

    expect(siteIcons.iconOf('http://localhost:3000')).toBe(NEXT);

    await act(async () => root.unmount());
    container.remove();
    siteIcons.clear();
});

it('keeps the page in view as a picture while a menu covers it, and lets it go when the menu does', async () => {
    const state: BrowserState = {
        selectedId: 'one',
        tabs: [
            {
                id: 'one',
                title: 'Example',
                url: 'https://example.com',
                loading: false,
                canGoBack: false,
                canGoForward: false,
                error: null,
                viewport: { width: 600, height: 400, mobile: false, deviceScaleFactor: 1 },
            },
        ],
    };
    const bounds = { x: 400, y: 100, width: 300, height: 400 };
    const command = vi.fn().mockResolvedValue(state);
    const freeze = vi.fn().mockResolvedValue('data:image/png;base64,AA');
    let update: (state: BrowserState) => void = () => {};
    Object.defineProperty(window, 'desktop', {
        configurable: true,
        value: {
            browser: {
                command,
                freeze,
                onState: (listener: typeof update) => {
                    update = listener;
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
        await act(async () => watcher.report(bounds, false));
        expect(command).toHaveBeenLastCalledWith({ type: 'bounds', bounds });
        expect(container.querySelector('[data-frozen-page]')).toBeNull();

        await act(async () => watcher.report(null, true));
        await vi.waitFor(() => expect(command).toHaveBeenLastCalledWith({ type: 'bounds', bounds: null }));
        const picture = container.querySelector<HTMLImageElement>('[data-frozen-page] img');
        expect(freeze).toHaveBeenCalledTimes(1);
        expect(picture?.getAttribute('src')).toBe('data:image/png;base64,AA');
        // It has the size the native page had, not the one the overlay leaves.
        expect(container.querySelector<HTMLElement>('[data-frozen-page]')?.style.height).toBe('400px');
        await act(async () =>
            update({
                ...state,
                tabs: [
                    { ...state.tabs[0], viewport: { width: 200, height: 400, mobile: false, deviceScaleFactor: 1 } },
                ],
            })
        );
        expect([picture?.style.width, picture?.style.height, picture?.style.top]).toEqual(['300px', '200px', '100px']);

        const resized = { ...bounds, height: 300 };
        await act(async () => watcher.report(resized, false));
        expect(command).toHaveBeenLastCalledWith({ type: 'bounds', bounds: resized });
        await vi.waitFor(() => expect(container.querySelector('[data-frozen-page]')).toBeNull());
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});

it.each([false, true])('restores the agent page when selection returns (empty list: %s)', async empty => {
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
                control: { phase: 'active' },
            },
        ],
    };
    let update: (state: BrowserState) => void = () => {};
    const command = vi.fn().mockResolvedValue(state);
    const freeze = vi.fn().mockResolvedValue('data:image/png;base64,AA');
    Object.defineProperty(window, 'desktop', {
        configurable: true,
        value: {
            browser: {
                command,
                freeze,
                onState: (listener: typeof update) => {
                    update = listener;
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
        const bounds = { x: 400, y: 100, width: 300, height: 400 };
        watcher.initialBounds = bounds;
        await act(async () => root.render(<BrowserTab />));
        expect(command).toHaveBeenLastCalledWith({ type: 'bounds', bounds });
        await act(async () => watcher.report(null, true));
        await vi.waitFor(() => expect(container.querySelector('[data-frozen-page] img')).not.toBeNull());

        await act(async () => update({ selectedId: null, tabs: empty ? [] : state.tabs }));
        expect(container.querySelector('[data-frozen-page]')).toBeNull();
        expect(command).toHaveBeenLastCalledWith({ type: 'bounds', bounds: empty ? bounds : null });

        command.mockClear();
        await act(async () => update(state));
        expect(command).toHaveBeenLastCalledWith({ type: 'bounds', bounds });
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});

it('hides the page for a menu when the shell cannot take a picture of it', async () => {
    const state: BrowserState = { selectedId: null, tabs: [] };
    const command = vi.fn().mockResolvedValue(state);
    Object.defineProperty(window, 'desktop', {
        configurable: true,
        value: { browser: { command, onState: () => () => {}, onFocusAddress: () => () => {} } },
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        await act(async () => root.render(<BrowserTab />));
        await act(async () => watcher.report({ x: 400, y: 100, width: 300, height: 400 }, false));
        await act(async () => watcher.report(null, true));
        expect(command).toHaveBeenLastCalledWith({ type: 'bounds', bounds: null });
        expect(container.querySelector('[data-frozen-page]')).toBeNull();
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});

it('closes the active browser tab, draft, or empty panel via closeTarget', async () => {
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
            },
        ],
    };
    let update: (next: BrowserState) => void = () => {};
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
        const input = container.querySelector<HTMLInputElement>('input[aria-label="Address or search"]')!;
        const target = resolveCloseTarget(input);

        expect(target).not.toBeUndefined();
        expect(target).not.toBe('passthrough');

        // Closing while on a new-tab draft returns to the open tab instead of closing it.
        const newTab = container.querySelector<HTMLButtonElement>('button[aria-label="New tab"]')!;
        await act(async () => newTab.click());
        await act(async () => {
            if (target && target !== 'passthrough') target.close();
        });
        expect(command).not.toHaveBeenCalledWith({ type: 'close', id: 'one' });

        // Closing while on the open tab closes the tab.
        await act(async () => {
            if (target && target !== 'passthrough') target.close();
        });
        expect(command).toHaveBeenCalledWith({ type: 'close', id: 'one' });

        // Closing when no tabs remain closes the side panel.
        await act(async () => update({ selectedId: null, tabs: [] }));
        expect(closeSidePanel).toHaveBeenCalledOnce();
        closeSidePanel.mockClear();
        await act(async () => {
            if (target && target !== 'passthrough') target.close();
        });
        expect(closeSidePanel).toHaveBeenCalledOnce();
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});

it('shows the tabs of another device without what belongs to this computer', async () => {
    importOffer.value = true;
    const remember = vi.spyOn(siteIcons, 'rememberTabs');
    const state: BrowserState = {
        selectedId: 'one',
        tabs: [
            {
                id: 'one',
                title: 'Dev server',
                url: 'http://localhost:3000/',
                loading: false,
                canGoBack: false,
                canGoForward: false,
                error: null,
            },
        ],
    };
    const local = vi.fn().mockResolvedValue({ tabs: [], selectedId: null });
    const command = vi.fn().mockResolvedValue(state);
    const off = () => () => undefined;
    Object.defineProperty(window, 'desktop', {
        configurable: true,
        value: { browser: { command: local, clearData: vi.fn(), onState: off, onFocusAddress: off } },
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        await act(async () =>
            root.render(
                <BrowserTab
                    device={{ browser: { command, onState: off, onFocusAddress: off }, projectId: 'prj_native' }}
                />
            )
        );
        expect(container.querySelector('[role="tab"]')?.textContent).toBe('Dev server');
        expect(container.querySelector('button[aria-label="Open in external browser"]')).toBeNull();
        await act(async () => watcher.report({ x: 1, y: 2, width: 300, height: 200 }, false));
        expect(command).toHaveBeenCalledWith(expect.objectContaining({ type: 'bounds' }));
        expect(setBrowserPage).not.toHaveBeenCalledWith(expect.objectContaining({ url: expect.any(String) }));
        expect(remember).not.toHaveBeenCalled();
    } finally {
        await act(async () => root.unmount());
        container.remove();
        remember.mockRestore();
    }
    expect(command).toHaveBeenLastCalledWith({ type: 'bounds', bounds: null });
    expect(local).not.toHaveBeenCalled();
});

it('shows only the error on a blank tab whose device is out of reach', async () => {
    const tab = {
        id: 'one',
        title: '',
        url: 'about:blank',
        loading: false,
        canGoBack: false,
        canGoForward: false,
        error: null as string | null,
    };
    let update: (state: BrowserState) => void = () => {};
    const browser = {
        command: vi.fn().mockResolvedValue({ selectedId: 'one', tabs: [tab] }),
        onState: (listener: typeof update) => {
            update = listener;
            return () => undefined;
        },
        onFocusAddress: () => () => undefined,
    };
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const card = () => container.querySelector('[data-testid="servers-card"]');
    try {
        await act(async () => root.render(<BrowserTab device={{ browser, projectId: 'prj_native' }} />));
        expect(card()).not.toBeNull();
        await act(async () => update({ selectedId: 'one', tabs: [{ ...tab, error: 'lost' }] }));
        expect(card()).toBeNull();
        expect(container.textContent).toContain("Couldn't load this page");
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});

it.each([false, true])('saves a comment through the proxy to the visible draft (pinned panel: %s)', async pinned => {
    const target = { daemonId: 'enrolled:c:a', space: 'prj_native' };
    const tab = { id: 'one', title: 'Dev server', url: 'http://localhost:3000/', loading: false, error: null };
    const state = { tabs: [{ ...tab, canGoBack: false, canGoForward: false }], selectedId: tab.id };
    const annotation = vi.fn(async (_target: typeof target, _command: BrowserAnnotationCommand) => ({ active: true }));
    let publish: Parameters<DeviceBrowserBridge['onAnnotationResult']>[0] | undefined;
    const off = () => () => undefined;
    const device: DeviceBrowserBridge = {
        open: async () => 'native',
        command: async () => state,
        annotation,
        onAnnotationResult: listener => {
            publish = listener;
            return () => {
                publish = undefined;
            };
        },
        freeze: async () => null,
        onState: off,
        onRouteChanged: off,
    };
    Object.defineProperty(window, 'desktop', {
        configurable: true,
        value: {
            browser: {
                command: async () => ({ tabs: [], selectedId: null }),
                onState: off,
                onFocusAddress: off,
                device,
            },
        },
    });
    const composerDaemonId = pinned ? 'enrolled:c:b' : target.daemonId;
    const draftId = new NewChatDrafts('sidebar').createOrOpen(null, null, composerDaemonId).id;
    annotationDraft.id = draftId;
    const image = { id: 'image', name: 'shot.png', mediaType: 'image/png', size: 1 };
    let draft: AnnotationDraftState = { revision: 0, annotations: [] };
    const uploadAnnotationImage = vi.fn(async () => image);
    const transport = {
        getAnnotationDraftState: async () => draft,
        replaceAnnotationDraftState: async (_project: string, _draft: string, next: AnnotationDraftState) =>
            (draft = { ...next, revision: draft.revision + 1 }),
        acquireAnnotationCapture: async () => undefined,
        getAnnotationCapture: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue(image),
        uploadAnnotationImage,
        releaseAnnotationCapture: async () => undefined,
    } as unknown as Transport;
    const project = { id: target.space, chats: new Map(), runs: new Map() } as ProjectState;
    const composerProjectId = pinned ? 'prj_composer' : target.space;
    if (pinned)
        annotationDraft.binding = {
            daemonId: composerDaemonId,
            state: { ...project, id: composerProjectId } as ProjectState,
            transport,
        };
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    try {
        await act(async () =>
            root.render(
                <ProjectProvider value={project}>
                    <PlaceTransportProvider value={pinned ? ({} as Transport) : transport}>
                        <DeviceBrowserPage
                            daemonId={target.daemonId}
                            uiProjectId="sidebar"
                            projectId={target.space}
                            hosted={null}
                        />
                    </PlaceTransportProvider>
                </ProjectProvider>
            )
        );
        await act(async () => watcher.report({ x: 0, y: 0, width: 400, height: 300 }, false));
        await act(async () => button('Browser comments').click());
        const capture = annotation.mock.calls.find(([, command]) => command.type === 'start')!;
        const session = capture[1];
        const frame = { kind: 'site' as const, origin: 'http://localhost:3000', generation: crypto.randomUUID() };
        const event: BrowserAnnotationEvent = {
            owner: `@new-chat:sidebar:${draftId}`,
            tabId: tab.id,
            sessionId: session.type === 'start' ? session.sessionId : undefined,
            result: {
                selection: {
                    annotationId: crypto.randomUUID(),
                    sequence: 1,
                    target: { kind: 'regions', rects: [{ x: 10, y: 20, width: 30, height: 40 }] },
                    viewport: { width: 400, height: 300 },
                    page: { url: tab.url, document: frame, frame },
                    image: 'data:image/png;base64,AA==',
                },
            },
        };
        expect(capture[0]).toEqual(target);
        await act(async () => publish?.({ ...target, space: 'other' }, event));
        expect(container.querySelector('textarea')).toBeNull();
        await act(async () => publish?.(target, event));
        await act(async () => {
            const input = container.querySelector('textarea')!;
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Align this');
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => button('Save comment').click());
        const owner = { projectId: composerProjectId, draftId: `@new-chat:${composerProjectId}:${draftId}` };
        expect(draft.annotations).toMatchObject([{ owner, comment: 'Align this', screenshotId: image.id }]);
        expect(uploadAnnotationImage).toHaveBeenCalledExactlyOnceWith(
            owner.projectId,
            owner.draftId,
            expect.any(String),
            expect.any(File)
        );
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});

it('resolves a pasted file:// address in a remote device BrowserTab through createFilePreview', async () => {
    const command = vi.fn().mockResolvedValue({ selectedId: null, tabs: [] });
    const browser = {
        command,
        onState: () => () => undefined,
        onFocusAddress: () => () => undefined,
    };
    const resolvePath = vi.fn(async () => ({
        path: '/root/project/research/layout.html',
        relative: 'research/layout.html',
        kind: 'file' as const,
    }));
    const createFilePreview = vi.fn(async () => ({
        url: 'http://127.0.0.1:41234/p/token/research/layout.html',
    }));
    const transport = {
        isLocal: false,
        capabilities: {
            localFilesystem: false,
            localClientTrust: false,
            healthRequiresAuth: true,
            protocolHeader: 'x-clowdy-protocol',
            protocolVersion: 1,
            filePreview: true,
        },
        resolvePath,
        createFilePreview,
    } as unknown as Transport;
    const place = { folder: { id: 'fld_1', path: '/root/project' } };
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        await act(async () =>
            root.render(
                <PlaceTransportProvider value={transport}>
                    <BrowserTab device={{ browser, projectId: 'prj_native', place }} />
                </PlaceTransportProvider>
            )
        );
        const input = container.querySelector<HTMLInputElement>('input')!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
                input,
                'file:///root/project/research/layout.html'
            );
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => {
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        });
        await vi.waitFor(() =>
            expect(command).toHaveBeenCalledWith({
                type: 'new',
                url: 'http://127.0.0.1:41234/p/token/research/layout.html',
            })
        );
        expect(resolvePath).toHaveBeenCalledExactlyOnceWith(
            'prj_native',
            { folderId: 'fld_1' },
            '/root/project/research/layout.html'
        );
        expect(createFilePreview).toHaveBeenCalledExactlyOnceWith(
            'prj_native',
            { folderId: 'fld_1' },
            'research/layout.html'
        );
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});

it('drops a stale remote file:// resolution when a newer address is submitted first', async () => {
    const command = vi.fn().mockResolvedValue({ selectedId: null, tabs: [] });
    const browser = {
        command,
        onState: () => () => undefined,
        onFocusAddress: () => () => undefined,
    };
    const pending = Promise.withResolvers<{ path: string; relative: string; kind: 'file' }>();
    const createFilePreview = vi.fn(async () => ({
        url: 'http://127.0.0.1:41234/p/token/research/layout.html',
    }));
    const transport = {
        isLocal: false,
        capabilities: {
            localFilesystem: false,
            localClientTrust: false,
            healthRequiresAuth: true,
            protocolHeader: 'x-clowdy-protocol',
            protocolVersion: 1,
            filePreview: true,
        },
        resolvePath: vi.fn(() => pending.promise),
        createFilePreview,
    } as unknown as Transport;
    const place = { folder: { id: 'fld_1', path: '/root/project' } };
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        await act(async () =>
            root.render(
                <PlaceTransportProvider value={transport}>
                    <BrowserTab device={{ browser, projectId: 'prj_native', place }} />
                </PlaceTransportProvider>
            )
        );
        const input = container.querySelector<HTMLInputElement>('input')!;
        const submit = async (value: string) => {
            await act(async () => {
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
                input.dispatchEvent(new Event('input', { bubbles: true }));
            });
            await act(async () => {
                input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            });
        };
        await submit('file:///root/project/research/layout.html');
        await submit('https://example.com');
        pending.resolve({
            path: '/root/project/research/layout.html',
            relative: 'research/layout.html',
            kind: 'file',
        });
        await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
        });
        expect(command).toHaveBeenCalledWith({ type: 'new', url: 'https://example.com/' });
        expect(command).not.toHaveBeenCalledWith({
            type: 'new',
            url: 'http://127.0.0.1:41234/p/token/research/layout.html',
        });
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});
