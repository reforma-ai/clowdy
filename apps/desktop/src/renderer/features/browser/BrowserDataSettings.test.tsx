// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { BrowserDataSettings } from './BrowserDataSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const dialog = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('./ClearBrowsingDataDialog', () => ({
    canClearBrowsingData: () => typeof window.desktop?.browser?.clearBrowsingData === 'function',
    openClearBrowsingData: dialog.open,
}));

afterEach(() => {
    delete (window as { desktop?: unknown }).desktop;
    document.body.innerHTML = '';
});

const render = async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<BrowserDataSettings />));
    return container;
};

it('opens the dialog that deletes the data', async () => {
    Object.defineProperty(window, 'desktop', {
        configurable: true,
        value: { browser: { clearBrowsingData: vi.fn() } },
    });
    const container = await render();

    expect(container.textContent).toContain('Clear browsing data');
    await act(async () =>
        [...container.querySelectorAll('button')].find(item => item.textContent === 'Clear')!.click()
    );

    expect(dialog.open).toHaveBeenCalledOnce();
});

it('shows nothing where the shell cannot delete', async () => {
    Object.defineProperty(window, 'desktop', { configurable: true, value: { browser: {} } });

    expect((await render()).textContent).toBe('');
});
