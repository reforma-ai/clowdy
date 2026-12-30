// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { TaskDrawer } from './TaskDrawer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const onClose = vi.fn();
const settle = (ms = 500) => act(async () => new Promise(resolve => setTimeout(resolve, ms)));
const draw = async (open: boolean) => {
    act(() =>
        root.render(
            <TaskDrawer label="Task" open={open} onClose={onClose}>
                {open && <p>Details</p>}
            </TaskDrawer>
        )
    );
};
const drawer = () => document.querySelector('[role="dialog"][aria-label="Task"]');

beforeEach(async () => {
    onClose.mockClear();
    root = createRoot(document.body.appendChild(document.createElement('div')));
    await draw(true);
    await settle();
});

afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
});

it('closes the task when the person closes the drawer', async () => {
    act(() => void drawer()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
});

it('keeps what it shows while it slides away, and leaves the task open when it goes by itself', async () => {
    await draw(false);
    expect(drawer()?.textContent).toContain('Details');
    await settle();
    expect(drawer()).toBeNull();

    await draw(true);
    await settle();
    act(() => root.render(null));
    await settle();
    expect(onClose).not.toHaveBeenCalled();
});
