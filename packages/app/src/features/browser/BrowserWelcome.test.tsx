// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BrowserWelcome } from './BrowserWelcome';
import { shouldOfferBrowserImport } from './browserImportOffer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
    localStorage.clear();
});

describe('browser import welcome', () => {
    it('defers the offer for now and can permanently dismiss it', async () => {
        const later = vi.fn();
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            expect(shouldOfferBrowserImport()).toBe(true);
            await act(async () => root.render(<BrowserWelcome isOpen onLater={later} onImport={() => undefined} />));
            const laterButton = [...document.querySelectorAll('button')].find(
                button => button.textContent === 'Not now'
            )!;
            await act(async () => laterButton.click());
            expect(later).toHaveBeenCalledOnce();
            expect(shouldOfferBrowserImport()).toBe(true);
            const dismiss = [...document.querySelectorAll('button')].find(
                button => button.textContent === 'Don’t ask again'
            )!;
            await act(async () => dismiss.click());
            expect(shouldOfferBrowserImport()).toBe(false);
        } finally {
            await act(async () => root.unmount());
            container.remove();
        }
    });

    it('starts the import flow only when chosen without treating an attempt as an import', async () => {
        const start = vi.fn();
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            await act(async () => root.render(<BrowserWelcome isOpen onLater={() => undefined} onImport={start} />));
            expect(start).not.toHaveBeenCalled();
            const button = [...document.querySelectorAll('button')].find(
                item => item.textContent === 'Import browser data'
            )!;
            await act(async () => button.click());
            expect(start).toHaveBeenCalledOnce();
            expect(shouldOfferBrowserImport()).toBe(true);
        } finally {
            await act(async () => root.unmount());
            container.remove();
        }
    });
});
