// @vitest-environment happy-dom
import { observable } from 'mobx';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BrowserSettings } from './BrowserSettings';
import { shouldOfferBrowserImport } from './browserImportOffer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const toasts = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }));
vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));
const transport = vi.hoisted(() => ({
    getBrowserSettings: vi.fn().mockResolvedValue({ siteAccess: 'ask', revision: 'r1' }),
    setBrowserSiteAccess: vi.fn(async (siteAccess: string, _revision: string) => ({ siteAccess, revision: 'r2' })),
}));
const store = vi.hoisted(() => ({ current: undefined as unknown as ReturnType<typeof observable.box> }));
store.current = observable.box<typeof transport | undefined>(undefined, { deep: false });
vi.mock('../../stores', () => ({ useRootStore: () => ({ transport: store.current.get() ?? transport }) }));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const firefox = { id: 'firefox', browser: 'Firefox', profile: 'Default' };

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    vi.clearAllMocks();
    store.current.set(undefined);
    transport.getBrowserSettings.mockReset().mockResolvedValue({ siteAccess: 'ask', revision: 'r1' });
    transport.setBrowserSiteAccess
        .mockReset()
        .mockImplementation(async (siteAccess: string, _revision: string) => ({ siteAccess, revision: 'r2' }));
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
    it('saves the chosen site access policy', async () => {
        setup(vi.fn().mockResolvedValue([]));
        await render();
        await press(container.querySelector('button[aria-label="Site access"]')!);
        const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item =>
            item.textContent?.includes('Allow all sites')
        )!;
        await press(option);
        expect(transport.setBrowserSiteAccess).toHaveBeenCalledWith('allow', 'r1');
    });
    it('disables site access while loading and leaves an uncertain save unconfirmed', async () => {
        setup(vi.fn().mockResolvedValue([]));
        const load = Promise.withResolvers<{ siteAccess: string; revision: string }>();
        const save = Promise.withResolvers<{ siteAccess: string; revision: string }>();
        transport.getBrowserSettings.mockReturnValueOnce(load.promise);
        transport.setBrowserSiteAccess.mockReturnValueOnce(save.promise);
        await render();
        expect(button('Site access').disabled).toBe(true);
        await act(async () => load.resolve({ siteAccess: 'ask', revision: 'r1' }));
        expect(button('Site access').textContent).toContain('Ask once per site');
        await press(button('Site access'));
        const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item =>
            item.textContent?.includes('Allow all sites')
        )!;
        await press(option);
        expect(button('Site access').disabled).toBe(true);
        transport.getBrowserSettings.mockRejectedValueOnce(new Error('offline'));
        await act(async () => save.reject(new Error('offline')));
        expect(toasts.error).toHaveBeenCalledWith({ message: 'Could not confirm site access' });
        expect(container.textContent).toContain('Could not confirm site access');
        expect(button('Site access').disabled).toBe(true);
        expect(button('Site access').textContent).not.toContain('Ask once per site');
        expect(transport.getBrowserSettings).toHaveBeenCalledTimes(2);
        const retry = [...container.querySelectorAll('button')].find(item => item.textContent === 'Retry')!;
        await act(async () => retry.click());
        expect(button('Site access').textContent).toContain('Ask once per site');
        expect(button('Site access').disabled).toBe(false);
    });

    it('clears a previous transport error and waits for the replacement settings', async () => {
        setup(vi.fn().mockResolvedValue([]));
        transport.getBrowserSettings.mockRejectedValueOnce(new Error('offline'));
        await render();
        expect(container.textContent).toContain('Could not load browser settings');
        const load = Promise.withResolvers<{ siteAccess: string; revision: string }>();
        await act(async () => {
            store.current.set({ ...transport, getBrowserSettings: vi.fn().mockReturnValue(load.promise) });
        });
        expect(container.textContent).not.toContain('Could not load browser settings');
        expect(button('Site access').disabled).toBe(true);
        await act(async () => load.resolve({ siteAccess: 'allow', revision: 'r2' }));
        expect(button('Site access').textContent).toContain('Allow all sites');
        expect(button('Site access').disabled).toBe(false);
    });

    it('fences an uncertain save on reload and permits retry', async () => {
        setup(vi.fn().mockResolvedValue([]));
        transport.setBrowserSiteAccess.mockRejectedValueOnce(new Error('response lost'));
        transport.getBrowserSettings
            .mockResolvedValueOnce({ siteAccess: 'ask', revision: 'r1' })
            .mockResolvedValueOnce({ siteAccess: 'ask', revision: 'r2' });
        await render();
        await press(button('Site access'));
        const option = () =>
            [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item =>
                item.textContent?.includes('Allow all sites')
            )!;
        await press(option());
        expect(button('Site access').disabled).toBe(false);
        await act(async () => root.unmount());
        root = createRoot(container);
        transport.getBrowserSettings.mockResolvedValueOnce({ siteAccess: 'ask', revision: 'r3' });
        await render();
        await press(button('Site access'));
        await press(option());
        expect(transport.setBrowserSiteAccess.mock.calls).toEqual([
            ['allow', 'r1'],
            ['allow', 'r3'],
        ]);
    });

    it('ignores a save response from a replaced transport', async () => {
        setup(vi.fn().mockResolvedValue([]));
        const save = Promise.withResolvers<{ siteAccess: string; revision: string }>();
        transport.setBrowserSiteAccess.mockReturnValueOnce(save.promise);
        await render();
        await press(button('Site access'));
        const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item =>
            item.textContent?.includes('Allow all sites')
        )!;
        await press(option);
        await act(async () => {
            store.current.set({
                ...transport,
                getBrowserSettings: vi.fn().mockResolvedValue({ siteAccess: 'ask', revision: 'r1' }),
            });
        });
        await act(async () => save.resolve({ siteAccess: 'allow', revision: 'r2' }));
        expect(button('Site access').textContent).toContain('Ask once per site');
        expect(button('Site access').disabled).toBe(false);
    });

    it('fences an old pending write when Settings is remounted', async () => {
        setup(vi.fn().mockResolvedValue([]));
        let revision = 0;
        let mode = 'ask';
        const gate = Promise.withResolvers<void>();
        transport.getBrowserSettings.mockImplementation(async () => ({ siteAccess: mode, revision: `r${++revision}` }));
        transport.setBrowserSiteAccess.mockImplementation(async (next, expected) => {
            await gate.promise;
            if (expected !== `r${revision}`) throw new Error('stale');
            mode = next;
            return { siteAccess: mode, revision: `r${++revision}` };
        });
        await render();
        await press(button('Site access'));
        const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item =>
            item.textContent?.includes('Allow all sites')
        )!;
        await press(option);
        await act(async () => root.unmount());
        root = createRoot(container);
        await render();
        await act(async () => gate.resolve());
        expect(mode).toBe('ask');
        expect(button('Site access').textContent).toContain('Ask once per site');
        expect(button('Site access').disabled).toBe(false);
    });

    it('keeps a committed setting after a late response from a previous mount', async () => {
        setup(vi.fn().mockResolvedValue([]));
        const save = Promise.withResolvers<{ siteAccess: string; revision: string }>();
        transport.setBrowserSiteAccess.mockReturnValueOnce(save.promise);
        transport.getBrowserSettings
            .mockResolvedValueOnce({ siteAccess: 'ask', revision: 'r1' })
            .mockResolvedValueOnce({ siteAccess: 'allow', revision: 'r3' });
        await render();
        await press(button('Site access'));
        const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item =>
            item.textContent?.includes('Allow all sites')
        )!;
        await press(option);
        await act(async () => root.unmount());
        root = createRoot(container);
        await render();
        await act(async () => save.resolve({ siteAccess: 'allow', revision: 'r2' }));
        expect(button('Site access').textContent).toContain('Allow all sites');
        expect(button('Site access').disabled).toBe(false);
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
