// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BrowserSettings } from './BrowserSettings';
import { shouldOfferBrowserImport } from './browserImportOffer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const toasts = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }));
vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const firefox = { id: 'firefox', browser: 'Firefox', profile: 'Default' };

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    vi.clearAllMocks();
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
    it('discovers on opening and imports a single-profile browser until the page is reopened', async () => {
        const bridge = setup(
            vi.fn().mockResolvedValue([firefox]),
            vi.fn().mockResolvedValue({ ok: true, imported: 2, skipped: 1 })
        );
        await render();
        expect(bridge.importSources).toHaveBeenCalledOnce();
        expect(bridge.importData).not.toHaveBeenCalled();
        expect(container.querySelector('button[aria-haspopup="listbox"]')).toBeNull();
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
        expect(container.querySelectorAll('button[aria-haspopup="listbox"]')).toHaveLength(1);
        const selector = container.querySelector('button[aria-haspopup="listbox"]')!;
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
