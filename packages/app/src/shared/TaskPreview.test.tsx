// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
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

it('opens from anywhere on a task row and supports keyboard access', async () => {
    vi.useFakeTimers();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () =>
        root.render(
            <button type="button" data-reference-task="1">
                <TaskPreview title="Task title" description="Task description" row placement="left">
                    {() => 'CLO-1'}
                </TaskPreview>
                <span>Done</span>
            </button>
        )
    );
    const row = host.querySelector<HTMLElement>('[data-reference-task]')!;
    await act(async () => row.dispatchEvent(new PointerEvent('pointerenter')));
    await act(async () => vi.advanceTimersByTime(500));
    expect(document.querySelector('[role="region"]')?.textContent).toBe('Task description');
    expect(row.getAttribute('aria-describedby')).toBeTruthy();
    await act(async () => {
        row.dispatchEvent(new PointerEvent('pointerleave'));
        vi.advanceTimersByTime(200);
        row.focus();
    });
    await act(async () => row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', cancelable: true })));
    const description = document.querySelector<HTMLElement>('[role="region"]')!;
    expect(document.activeElement).toBe(description);
    await act(async () => description.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(document.activeElement).toBe(row);
    expect(document.querySelector('[role="region"]')).toBeNull();
    await act(async () => root.unmount());
});

it('tabs from the description to Start and closes after opening the draft', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const start = vi.fn(() => true);
    await act(async () =>
        root.render(
            <TaskPreview title="Task title" description="Task description" start={{ onPress: start }}>
                {id => (
                    <button type="button" aria-describedby={id}>
                        CLO-3
                    </button>
                )}
            </TaskPreview>
        )
    );
    const chip = host.querySelector('button')!;
    await act(async () => chip.focus());
    const tab = (element: Element) =>
        element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    await act(async () => void tab(chip));
    const description = document.querySelector<HTMLElement>('[data-description]')!;
    expect(document.activeElement).toBe(description);
    await act(async () => void tab(description));
    const action = document.querySelector<HTMLButtonElement>('[data-start]')!;
    expect(document.activeElement).toBe(action);
    await act(async () => action.click());
    expect(start).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-start]')).toBeNull();
    await act(async () => root.unmount());
});

it('keeps the dialog open when its portaled task preview is clicked', async () => {
    const modal = Modal.create({
        type: 'overlay',
        clickOut: true,
        animate: false,
        component: (
            <TaskPreview title="Task title" description="Task description">
                {id => (
                    <button id="task-preview-trigger" type="button" aria-describedby={id}>
                        CLO-4
                    </button>
                )}
            </TaskPreview>
        ),
    });
    try {
        await act(async () => new Promise(resolve => setTimeout(resolve, 60)));
        await act(async () => modal.overlay.querySelector<HTMLButtonElement>('#task-preview-trigger')!.focus());
        const description = document.querySelector<HTMLElement>('[data-description]')!;
        await act(async () => {
            description.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
            description.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
            await new Promise(resolve => setTimeout(resolve, 150));
        });

        expect(modal.overlay.isConnected).toBe(true);
    } finally {
        await act(async () => modal.close(false));
    }
});

it('shows the task status pill when status is provided', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () =>
        root.render(
            <TaskPreview
                title="Task title"
                description="Task description"
                status={{ id: 'done', name: 'Done', category: 'done', order: 4 }}
                start={{ onPress: () => true }}
            >
                {id => (
                    <button type="button" aria-describedby={id}>
                        CLO-5
                    </button>
                )}
            </TaskPreview>
        )
    );
    await act(async () => host.querySelector('button')!.focus());
    const card = document.querySelector<HTMLElement>('[data-modal-clickout-ignore]')!;
    expect(card.textContent).toContain('Done');
    expect(card.querySelector('[data-tone="success"]')).not.toBeNull();
    await act(async () => root.unmount());
});
