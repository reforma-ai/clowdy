// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BrowserSettings } from './BrowserSettings';
import { shouldOfferBrowserImport } from './browserImportOffer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => localStorage.clear());

describe('browser import settings', () => {
    it('imports only after the user finds and selects a profile', async () => {
        const importSources = vi.fn().mockResolvedValue([{ id: 'profile-1', browser: 'Firefox', profile: 'Default' }]);
        const importData = vi.fn().mockResolvedValue({ ok: true, imported: 2, skipped: 1 });
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: { browser: { importSources, importData } },
        });
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            await act(async () => root.render(<BrowserSettings />));
            expect(importSources).not.toHaveBeenCalled();
            expect(importData).not.toHaveBeenCalled();
            const find = [...container.querySelectorAll('button')].find(
                button => button.textContent === 'Find browsers'
            )!;
            await act(async () => find.click());
            expect(importSources).toHaveBeenCalledOnce();
            expect(importData).not.toHaveBeenCalled();
            const start = [...container.querySelectorAll('button')].find(
                button => button.textContent === 'Import data'
            )!;
            await act(async () => start.click());
            expect(importData).toHaveBeenCalledExactlyOnceWith('profile-1');
            expect(shouldOfferBrowserImport()).toBe(false);
        } finally {
            await act(async () => root.unmount());
            container.remove();
        }
    });
    it.each([
        { ok: false, reason: 'readFailed' },
        {
            ok: true,
            imported: 2,
            skipped: 0,
            siteStorage: { status: 'failed', imported: 0, skipped: 0, skippedOrigins: 0 },
        },
        { ok: true, imported: 0, skipped: 0 },
    ])('keeps the welcome offer after an unsuccessful or incomplete import', async result => {
        const importSources = vi.fn().mockResolvedValue([{ id: 'profile-1', browser: 'Firefox', profile: 'Default' }]);
        const importData = vi.fn().mockResolvedValue(result);
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: { browser: { importSources, importData } },
        });
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            await act(async () => root.render(<BrowserSettings />));
            await act(async () =>
                [...container.querySelectorAll('button')]
                    .find(button => button.textContent === 'Find browsers')!
                    .click()
            );
            await act(async () =>
                [...container.querySelectorAll('button')].find(button => button.textContent === 'Import data')!.click()
            );
            expect(shouldOfferBrowserImport()).toBe(true);
        } finally {
            await act(async () => root.unmount());
            container.remove();
        }
    });
    it('shows a discoverable failure when profiles cannot be listed', async () => {
        const importSources = vi.fn().mockRejectedValue(new Error('unavailable'));
        Object.defineProperty(window, 'desktop', { configurable: true, value: { browser: { importSources } } });
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            await act(async () => root.render(<BrowserSettings />));
            const find = [...container.querySelectorAll('button')].find(
                button => button.textContent === 'Find browsers'
            )!;
            await act(async () => find.click());
            expect(container.querySelector('[role="status"]')?.textContent).toBeTruthy();
        } finally {
            await act(async () => root.unmount());
            container.remove();
        }
    });
});
