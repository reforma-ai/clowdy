// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { TaskPreview } from './TaskPreview';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
});

it('keeps the description open as the pointer moves onto it and closes after leaving', async () => {
    vi.useFakeTimers();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () =>
        root.render(
            <TaskPreview title="Task title" description={'First line\nSecond line'}>
                {id => (
                    <button type="button" aria-describedby={id}>
                        CLO-1
                    </button>
                )}
            </TaskPreview>
        )
    );
    await act(async () =>
        host.querySelector('span')!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
    );
    expect(document.querySelector('[role="region"]')).toBeNull();
    await act(async () => {
        vi.advanceTimersByTime(300);
        host.querySelector('span')!.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
        vi.advanceTimersByTime(500);
    });
    expect(document.querySelector('[role="region"]')).toBeNull();
    await act(async () =>
        host.querySelector('span')!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
    );
    await act(async () => vi.advanceTimersByTime(500));
    const region = document.querySelector<HTMLElement>('[role="region"]')!;
    expect(region.textContent).toBe('First line\nSecond line');
    await act(async () => {
        host.querySelector('span')!.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
        region.closest('[id]')!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        vi.advanceTimersByTime(300);
    });
    expect(document.body.contains(region)).toBe(true);
    await act(async () => {
        region.closest('[id]')!.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
        vi.advanceTimersByTime(300);
    });
    expect(document.body.contains(region)).toBe(false);
    await act(async () => root.unmount());
});

it('keeps a focused preview available and returns focus after Escape', async () => {
    vi.useFakeTimers();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () =>
        root.render(
            <TaskPreview title="Task title" description="Long description">
                {id => (
                    <button type="button" aria-describedby={id}>
                        CLO-2
                    </button>
                )}
            </TaskPreview>
        )
    );
    const button = host.querySelector('button')!;
    await act(async () => button.focus());
    const description = document.querySelector<HTMLElement>('[role="region"]')!;
    await act(async () => {
        host.querySelector('span')!.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
        vi.advanceTimersByTime(300);
    });
    expect(document.body.contains(description)).toBe(true);
    await act(async () =>
        button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    );
    expect(document.activeElement).toBe(description);
    await act(async () => description.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect([document.activeElement, document.body.contains(description)]).toEqual([button, false]);
    await act(async () => root.unmount());
});
