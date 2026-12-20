// @vitest-environment happy-dom
import { observable } from 'mobx';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BrowserSettingsStore } from '../../stores/BrowserSettingsStore';
import { BrowserSettings } from './BrowserSettings';
import { shouldOfferBrowserImport } from './browserImportOffer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const toasts = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }));
vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));
const transport = vi.hoisted(() => ({
    getBrowserSettings: vi.fn(),
    setBrowserSiteAccess: vi.fn(),
    setBrowserEnabled: vi.fn(),
}));
const state = vi.hoisted(() => ({ current: undefined as unknown as ReturnType<typeof observable.box> }));
state.current = observable.box<unknown>(undefined, { deep: false });
vi.mock('../../stores', () => ({ useRootStore: () => state.current.get() }));

const settings = (over: Partial<{ siteAccess: string; enabled: boolean; revision: string }> = {}) => ({
    siteAccess: 'ask',
    enabled: true,
    revision: 'r1',
    ...over,
});
/** The window's root store, as far as Settings > Browser reads it: the store of the browser settings over a transport. */
const rootOver = (over: Partial<typeof transport>) =>
    ({
        ui: { showSettingsPage: vi.fn() },
        browserSettings: new BrowserSettingsStore({ ...transport, ...over } as never),
    }) as { ui: { showSettingsPage: ReturnType<typeof vi.fn> }; browserSettings: BrowserSettingsStore };

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const firefox = { id: 'firefox', browser: 'Firefox', profile: 'Default' };

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    vi.clearAllMocks();
    transport.getBrowserSettings.mockReset().mockResolvedValue(settings());
    transport.setBrowserSiteAccess
        .mockReset()
        .mockImplementation(async (siteAccess: string, _revision: string) => settings({ siteAccess, revision: 'r2' }));
    transport.setBrowserEnabled
        .mockReset()
        .mockImplementation(async (enabled: boolean, _revision: string) => settings({ enabled, revision: 'r2' }));
    state.current.set(rootOver({}));
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
    delete (window as { desktop?: unknown }).desktop;
});

function setup(importSources: ReturnType<typeof vi.fn>, importData = vi.fn()) {
    Object.defineProperty(window, 'desktop', {
        configurable: true,
        value: { browser: { importSources, importData } },
    });
    return { importSources, importData };
}

const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const render = () => act(async () => root.render(<BrowserSettings />));
const press = (target: Element) =>
    act(async () => {
        target.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        (target as HTMLElement).click();
    });

describe('browser import settings', () => {
    const choose = async (label: string) => {
        await press(button('Site access'));
        const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item =>
            item.textContent?.includes(label)
        )!;
        await press(option);
    };
    const switchInput = () => container.querySelector<HTMLInputElement>('input[aria-label="Built-in browser"]')!;
    const retry = () => [...container.querySelectorAll('button')].find(item => item.textContent === 'Retry')!;

    it('shows Full Disk Access below the browser list on macOS and marks it denied after a permission failure', async () => {
        const open = vi.fn().mockResolvedValue(undefined);
        const importData = vi
            .fn()
            .mockResolvedValueOnce({ ok: false, reason: 'needsFullDiskAccess' })
            .mockResolvedValueOnce({ ok: true, imported: 1, skipped: 0 });
        setup(vi.fn().mockResolvedValue([firefox]), importData);
        Object.defineProperty(window.desktop, 'platform', { value: 'darwin', configurable: true });
        Object.defineProperty(window.desktop, 'systemAccess', {
            value: { status: vi.fn(), open },
            configurable: true,
        });
        await render();

        const openDisk = button('Open Full Disk Access settings');
        expect(openDisk).toBeDefined();
        expect(
            button('Import Firefox').compareDocumentPosition(openDisk) & Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy();
        await act(async () => openDisk.click());
        expect(open).toHaveBeenCalledWith('disk');

        await act(async () => button('Import Firefox').click());
        expect(container.querySelector('[data-tone=danger]')?.textContent).toBe('Denied');

        await act(async () => button('Import Firefox').click());
        expect(container.querySelector('[data-tone=danger]')).toBeNull();
    });

    it('saves the chosen site access policy', async () => {
        setup(vi.fn().mockResolvedValue([]));
        await render();
        await choose('Allow all sites');
        expect(transport.setBrowserSiteAccess).toHaveBeenCalledWith('allow', 'r1');
        expect(button('Site access').textContent).toContain('Allow all sites');
    });

    it('disables site access while loading and leaves an uncertain save unconfirmed', async () => {
        setup(vi.fn().mockResolvedValue([]));
        const load = Promise.withResolvers<ReturnType<typeof settings>>();
        const save = Promise.withResolvers<ReturnType<typeof settings>>();
        transport.getBrowserSettings.mockReturnValueOnce(load.promise);
        transport.setBrowserSiteAccess.mockReturnValueOnce(save.promise);
        await render();
        expect(button('Site access').disabled).toBe(true);
        expect(switchInput().disabled).toBe(true);
        await act(async () => load.resolve(settings()));
        expect(button('Site access').textContent).toContain('Ask once per site');
        await choose('Allow all sites');
        expect(button('Site access').disabled).toBe(true);
        transport.getBrowserSettings.mockRejectedValueOnce(new Error('offline'));
        await act(async () => save.reject(new Error('offline')));
        expect(toasts.error).toHaveBeenCalledWith({ message: 'Could not confirm site access' });
        expect(container.textContent).toContain('Could not confirm browser settings');
        expect(button('Site access').disabled).toBe(true);
        expect(button('Site access').textContent).not.toContain('Ask once per site');
        expect(transport.getBrowserSettings).toHaveBeenCalledTimes(2);
        await act(async () => retry().click());
        expect(button('Site access').textContent).toContain('Ask once per site');
        expect(button('Site access').disabled).toBe(false);
    });

    it('says when the settings could not be read, retries from the switch card, and then enables everything', async () => {
        setup(vi.fn().mockResolvedValue([]));
        transport.getBrowserSettings.mockRejectedValueOnce(new Error('offline'));
        await render();
        expect(container.textContent).toContain('Could not load browser settings');
        expect(switchInput().disabled).toBe(true);
        expect(button('Site access').disabled).toBe(true);
        await act(async () => retry().click());
        expect(container.textContent).not.toContain('Could not load browser settings');
        expect(switchInput().disabled).toBe(false);
        expect(button('Site access').disabled).toBe(false);
    });

    it('waits for the settings of a replacement store and ignores a save of the one it replaced', async () => {
        setup(vi.fn().mockResolvedValue([]));
        const save = Promise.withResolvers<ReturnType<typeof settings>>();
        transport.setBrowserSiteAccess.mockReturnValueOnce(save.promise);
        await render();
        await choose('Allow all sites');
        const load = Promise.withResolvers<ReturnType<typeof settings>>();
        await act(async () => {
            state.current.set(rootOver({ getBrowserSettings: vi.fn().mockReturnValue(load.promise) }));
        });
        expect(button('Site access').disabled).toBe(true);
        await act(async () => load.resolve(settings({ siteAccess: 'ask', revision: 'r7' })));
        await act(async () => save.resolve(settings({ siteAccess: 'allow', revision: 'r2' })));
        expect(button('Site access').textContent).toContain('Ask once per site');
        expect(button('Site access').disabled).toBe(false);
    });

    it('gives a write that was not confirmed the revision of the read that follows it', async () => {
        setup(vi.fn().mockResolvedValue([]));
        transport.setBrowserSiteAccess.mockRejectedValueOnce(new Error('response lost'));
        transport.getBrowserSettings
            .mockResolvedValueOnce(settings())
            .mockResolvedValueOnce(settings({ revision: 'r2' }));
        await render();
        await choose('Allow all sites');
        expect(toasts.error).toHaveBeenCalledOnce();
        expect(button('Site access').disabled).toBe(false);
        expect(button('Site access').textContent).toContain('Ask once per site');
        await choose('Allow all sites');
        expect(transport.setBrowserSiteAccess.mock.calls).toEqual([
            ['allow', 'r1'],
            ['allow', 'r2'],
        ]);
    });

    it('keeps a pending write when Settings is closed and opened again', async () => {
        setup(vi.fn().mockResolvedValue([]));
        const save = Promise.withResolvers<ReturnType<typeof settings>>();
        transport.setBrowserSiteAccess.mockReturnValueOnce(save.promise);
        await render();
        await choose('Allow all sites');
        await act(async () => root.unmount());
        root = createRoot(container);
        await render();
        // The same store answers, so nothing is read again and the write that is on its way is not fenced.
        expect(transport.getBrowserSettings).toHaveBeenCalledOnce();
        expect(button('Site access').disabled).toBe(true);
        await act(async () => save.resolve(settings({ siteAccess: 'allow', revision: 'r2' })));
        expect(button('Site access').textContent).toContain('Allow all sites');
        expect(button('Site access').disabled).toBe(false);
    });

    describe('the switch of the built-in browser', () => {
        it('is on at the top of the page, with its description, and moves only once the daemon has answered', async () => {
            setup(vi.fn().mockResolvedValue([]));
            const load = Promise.withResolvers<ReturnType<typeof settings>>();
            transport.getBrowserSettings.mockReturnValueOnce(load.promise);
            await render();
            expect(container.textContent).toContain('Built-in browser');
            expect(container.textContent).toContain('Show the Browser tab and let agents use it');
            expect(switchInput().checked).toBe(true);
            expect(switchInput().disabled).toBe(true);
            // The card is the first thing on the page, above Agent access.
            const text = container.textContent ?? '';
            expect(text.indexOf('Built-in browser')).toBeLessThan(text.indexOf('Agent access'));
            await act(async () => load.resolve(settings()));
            expect(switchInput().disabled).toBe(false);
        });

        it('turns the browser off and then shows only the switch and a note that the browser is off', async () => {
            setup(vi.fn().mockResolvedValue([firefox]));
            await render();
            expect(container.textContent).toContain('Agent access');
            expect(container.textContent).toContain('Links');
            expect(container.textContent).toContain('Import browser data');
            await act(async () => switchInput().click());
            expect(transport.setBrowserEnabled).toHaveBeenCalledExactlyOnceWith(false, 'r1');
            expect(switchInput().checked).toBe(false);
            expect(container.textContent).toContain('Built-in browser');
            expect(container.textContent).toContain(
                'The built-in browser is off, so links open in your system browser'
            );
            expect(container.textContent).not.toContain('Agent access');
            expect(container.textContent).not.toContain('Site access');
            expect(container.textContent).not.toContain('Web links');
            expect(container.textContent).not.toContain('Local development links');
            expect(container.textContent).not.toContain('Import browser data');
            expect(container.querySelector('button[aria-label^="Import "]')).toBeNull();
        });

        it('brings every section back when it is turned on again', async () => {
            setup(vi.fn().mockResolvedValue([]));
            transport.getBrowserSettings.mockResolvedValue(settings({ enabled: false }));
            await render();
            expect(switchInput().checked).toBe(false);
            expect(container.textContent).not.toContain('Agent access');
            await act(async () => switchInput().click());
            expect(transport.setBrowserEnabled).toHaveBeenCalledExactlyOnceWith(true, 'r1');
            expect(switchInput().checked).toBe(true);
            expect(container.textContent).toContain('Agent access');
            expect(container.textContent).toContain('Links');
            expect(button('Site access').textContent).toContain('Ask once per site');
        });

        it('says so and shows what the daemon holds when a change cannot be confirmed', async () => {
            setup(vi.fn().mockResolvedValue([]));
            transport.setBrowserEnabled.mockRejectedValueOnce(new Error('response lost'));
            await render();
            await act(async () => switchInput().click());
            expect(toasts.error).toHaveBeenCalledWith({ message: 'Could not confirm the browser setting' });
            expect(switchInput().checked).toBe(true);
            expect(switchInput().disabled).toBe(false);
            expect(container.textContent).toContain('Agent access');
        });

        it('leaves a switch that could not be read disabled, with a retry, even when the browser is off', async () => {
            setup(vi.fn().mockResolvedValue([]));
            const offStore = rootOver({ getBrowserSettings: vi.fn().mockRejectedValueOnce(new Error('offline')) });
            const keep = new Map([['clowdy:browser:enabled', 'false']]);
            state.current.set({
                ...offStore,
                browserSettings: new BrowserSettingsStore(
                    { ...transport, getBrowserSettings: vi.fn().mockRejectedValueOnce(new Error('offline')) } as never,
                    { getItem: key => keep.get(key) ?? null, setItem: () => undefined }
                ),
            });
            await render();
            expect(container.textContent).toContain('The built-in browser is off');
            expect(container.textContent).toContain('Could not load browser settings');
            expect(switchInput().checked).toBe(false);
            expect(switchInput().disabled).toBe(true);
            expect(retry()).toBeDefined();
        });
    });

    it('discovers on opening and imports a single-profile browser until the page is reopened', async () => {
        const bridge = setup(
            vi.fn().mockResolvedValue([firefox]),
            vi.fn().mockResolvedValue({ ok: true, imported: 2, skipped: 1 })
        );
        await render();
        expect(bridge.importSources).toHaveBeenCalledOnce();
        expect(bridge.importData).not.toHaveBeenCalled();
        expect(container.querySelectorAll('button[aria-haspopup="listbox"][aria-label$=" profile"]')).toHaveLength(0);
        await act(async () => button('Import Firefox').click());
        expect(bridge.importData).toHaveBeenCalledExactlyOnceWith('firefox');
        expect(button('Imported Firefox').disabled).toBe(true);
        expect(toasts.success).toHaveBeenCalledOnce();
        expect(shouldOfferBrowserImport()).toBe(false);
        await act(async () => root.unmount());
        root = createRoot(container);
        await render();
        expect(button('Import Firefox').disabled).toBe(false);
        expect(bridge.importSources).toHaveBeenCalledTimes(2);
    });

    it('groups profiles by browser and imports the chosen profile', async () => {
        const bridge = setup(
            vi
                .fn()
                .mockResolvedValue([
                    firefox,
                    { id: 'chrome-1', browser: 'Google Chrome', profile: 'Personal' },
                    { id: 'chrome-2', browser: 'Google Chrome', profile: 'Work' },
                ]),
            vi.fn().mockResolvedValue({ ok: true, imported: 1, skipped: 0 })
        );
        await render();
        expect(container.querySelectorAll('button[aria-label^="Import "]')).toHaveLength(2);
        expect(container.querySelectorAll('button[aria-haspopup="listbox"][aria-label$=" profile"]')).toHaveLength(1);
        const selector = container.querySelector('button[aria-label="Google Chrome profile"]')!;
        await press(selector);
        const work = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(option =>
            option.textContent?.includes('Work')
        )!;
        await press(work);
        await act(async () => button('Import Google Chrome').click());
        expect(bridge.importData).toHaveBeenCalledExactlyOnceWith('chrome-2');
        expect(button('Imported Google Chrome').disabled).toBe(true);
    });

    it.each([
        { result: { ok: false, reason: 'readFailed' }, toast: 'error' },
        {
            result: {
                ok: true,
                imported: 2,
                skipped: 0,
                siteStorage: { status: 'failed', imported: 0, skipped: 0, skippedOrigins: 0 },
            },
            toast: 'warning',
        },
    ] as const)('keeps a failed or partial import available for retry', async ({ result, toast }) => {
        setup(vi.fn().mockResolvedValue([firefox]), vi.fn().mockResolvedValue(result));
        await render();
        await act(async () => button('Import Firefox').click());
        expect(button('Import Firefox').disabled).toBe(false);
        expect(toasts[toast]).toHaveBeenCalledOnce();
        expect(shouldOfferBrowserImport()).toBe(true);
    });

    it('reports a discovery failure without requiring a button press', async () => {
        setup(vi.fn().mockRejectedValue(new Error('unavailable')));
        await render();
        expect(container.querySelector('[role="status"]')?.textContent).toBeTruthy();
        expect(container.querySelector('button[aria-label^="Import "]')).toBeNull();
    });
});
