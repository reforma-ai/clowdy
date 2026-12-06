// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PageMenuButton, PageMenuContent } from './BrowserMenu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const send = vi.fn();
const close = vi.fn();
const onOpenSettings = vi.fn();
const onClearData = vi.fn();

const items = () => [...container.querySelectorAll<HTMLElement>('[role="menuitem"]')];
const item = (label: string) => items().find(element => element.textContent?.startsWith(label))!;
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const click = (element: Element) => act(async () => (element as HTMLElement).click());

function draw(props: { hasPage?: boolean; zoom?: number; onClearData?: () => void } = {}) {
    return act(async () =>
        root.render(
            <PageMenuContent
                hasPage={props.hasPage ?? true}
                zoom={props.zoom ?? 100}
                send={send}
                close={close}
                onOpenSettings={onOpenSettings}
                {...('onClearData' in props ? { onClearData: props.onClearData } : { onClearData })}
            />
        )
    );
}

beforeEach(() => {
    for (const mock of [send, close, onOpenSettings, onClearData]) mock.mockClear();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('the page menu', () => {
    it('lists zoom, find, print, the browser’s data and its settings, in that order', async () => {
        await draw();

        expect(items().map(element => element.textContent?.replace(/\s+/g, ' ').slice(0, 14))).toEqual([
            expect.stringMatching(/^Zoom/),
            expect.stringMatching(/^Find in page/),
            expect.stringMatching(/^Print/),
            'Clear browsing',
            'Browser settin',
        ]);
        expect(container.querySelector('[role="separator"]')).not.toBeNull();
        expect(items()[3].textContent).toBe('Clear browsing data…');
    });

    it('shows the real zoom of the page', async () => {
        await draw({ zoom: 125 });

        expect(item('Zoom').textContent).toContain('125%');
    });

    it('zooms out, in and back to 100% from the buttons of its row, and stays open', async () => {
        await draw({ zoom: 125 });

        await click(button('Zoom out'));
        expect(send).toHaveBeenLastCalledWith({ type: 'zoom', step: 'out' });
        await click(button('Zoom in'));
        expect(send).toHaveBeenLastCalledWith({ type: 'zoom', step: 'in' });
        await click(button('Reset zoom'));
        expect(send).toHaveBeenLastCalledWith({ type: 'zoom', step: 'reset' });
        expect(send).toHaveBeenCalledTimes(3);
        expect(close).not.toHaveBeenCalled();
    });

    it('has nothing to reset at 100%', async () => {
        await draw({ zoom: 100 });
        expect(button('Reset zoom').disabled).toBe(true);

        await draw({ zoom: 110 });
        expect(button('Reset zoom').disabled).toBe(false);
    });

    it('zooms with the arrows on its row', async () => {
        await draw();
        const row = item('Zoom');

        expect(row.getAttribute('data-key')).toBe('zoom');
        await act(async () => {
            row.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
        });
        expect(send).toHaveBeenLastCalledWith({ type: 'zoom', step: 'in' });
        await act(async () => {
            row.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
        });
        expect(send).toHaveBeenLastCalledWith({ type: 'zoom', step: 'out' });
        // Another row's arrows are not the zoom's.
        await act(async () => {
            item('Print').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        });
        expect(send).toHaveBeenCalledTimes(2);
    });

    it('opens the find bar and closes the menu', async () => {
        await draw();
        await click(item('Find in page'));

        expect(send).toHaveBeenCalledWith({ type: 'openFind' });
        expect(close).toHaveBeenCalled();
    });

    it('prints and closes the menu', async () => {
        await draw();
        await click(item('Print'));

        expect(send).toHaveBeenCalledWith({ type: 'print' });
        expect(close).toHaveBeenCalled();
    });

    it('shows the shortcut of find and print', async () => {
        await draw();

        expect(item('Find in page').querySelector('kbd')?.textContent).toMatch(/^(⌘|Ctrl)\s*F$/);
        expect(item('Print').querySelector('kbd')?.textContent).toMatch(/^(⌘|Ctrl)\s*P$/);
    });

    it('opens Settings → Browser', async () => {
        await draw();
        await click(item('Browser settings'));

        expect(onOpenSettings).toHaveBeenCalledTimes(1);
    });

    it('hands the data dialog to its caller, and leaves the item out until there is one', async () => {
        await draw();
        await click(item('Clear browsing data'));
        expect(onClearData).toHaveBeenCalledTimes(1);

        await draw({ onClearData: undefined });
        expect(items().some(element => element.textContent?.includes('Clear browsing data'))).toBe(false);
        expect(send).not.toHaveBeenCalled();
    });

    it('waits for a page: its own items are off, the browser’s are not', async () => {
        await draw({ hasPage: false });

        expect(['Zoom', 'Find in page', 'Print'].map(label => item(label).getAttribute('aria-disabled'))).toEqual([
            'true',
            'true',
            'true',
        ]);
        expect(button('Zoom in').disabled).toBe(true);
        expect(button('Zoom out').disabled).toBe(true);
        expect(item('Clear browsing data').getAttribute('aria-disabled')).toBeNull();
        expect(item('Browser settings').getAttribute('aria-disabled')).toBeNull();

        await click(item('Print'));
        expect(send).not.toHaveBeenCalled();
    });
});

describe('the More button', () => {
    it('is a button named More that opens the menu', async () => {
        await act(async () =>
            root.render(<PageMenuButton hasPage zoom={150} send={send} onOpenSettings={onOpenSettings} />)
        );
        const more = button('More');

        expect(more).not.toBeNull();
        expect(container.querySelector('[role="menu"]')).toBeNull();

        await click(more);

        expect(document.body.querySelector('[role="menu"]')).not.toBeNull();
        expect(document.body.textContent).toContain('150%');
    });
});
