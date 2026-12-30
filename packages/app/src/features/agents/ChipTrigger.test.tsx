// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChipTrigger } from './ChipTrigger';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const settle = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });

const focusControl = async (target: HTMLElement) => {
    await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
        target.focus();
    });
    await settle();
};

const tooltipText = () => document.querySelector('[role="tooltip"]')?.textContent ?? null;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => {
        root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
});

describe('ChipTrigger tooltipWhenClipped', () => {
    it('does not show a trail tooltip when the trail is visible in full', async () => {
        await act(async () => {
            root.render(
                <ChipTrigger
                    label="Worktree"
                    trail="from next"
                    tooltip="from next"
                    tooltipWhenClipped="trail"
                    aria-label="Where it runs: New worktree from next"
                />
            );
        });
        await settle();

        await focusControl(container.querySelector('button')!);
        expect(tooltipText()).toBeNull();
    });

    it('shows the trail tooltip when the trail overflows', async () => {
        const observers: ResizeObserverCallback[] = [];
        const OriginalResizeObserver = globalThis.ResizeObserver;
        globalThis.ResizeObserver = class MockResizeObserver {
            constructor(cb: ResizeObserverCallback) {
                observers.push(cb);
            }
            observe() {}
            unobserve() {}
            disconnect() {}
        } as unknown as typeof ResizeObserver;

        try {
            await act(async () => {
                root.render(
                    <ChipTrigger
                        label="Worktree"
                        trail="from feature/very-long-branch-name"
                        tooltip="from feature/very-long-branch-name"
                        tooltipWhenClipped="trail"
                        aria-label="Where it runs: New worktree from feature/very-long-branch-name"
                    />
                );
            });

            const trail = [...container.querySelectorAll('span')].find(
                el => el.children.length === 0 && el.textContent === 'from feature/very-long-branch-name'
            )!;
            Object.defineProperty(trail, 'scrollWidth', { configurable: true, value: 220 });
            Object.defineProperty(trail, 'clientWidth', { configurable: true, value: 120 });

            await act(async () => {
                for (const cb of observers) cb([], {} as ResizeObserver);
            });
            await settle();

            await focusControl(container.querySelector('button')!);
            await vi.waitFor(() => expect(tooltipText()).toBe('from feature/very-long-branch-name'));
        } finally {
            globalThis.ResizeObserver = OriginalResizeObserver;
        }
    });

    it('shows the trail tooltip when the trail is hidden by layout', async () => {
        const observers: ResizeObserverCallback[] = [];
        const OriginalResizeObserver = globalThis.ResizeObserver;
        globalThis.ResizeObserver = class MockResizeObserver {
            constructor(cb: ResizeObserverCallback) {
                observers.push(cb);
            }
            observe() {}
            unobserve() {}
            disconnect() {}
        } as unknown as typeof ResizeObserver;

        try {
            await act(async () => {
                root.render(
                    <ChipTrigger
                        label="Worktree"
                        trail="from next"
                        tooltip="from next"
                        tooltipWhenClipped="trail"
                        aria-label="Where it runs: New worktree from next"
                    />
                );
            });

            const trail = [...container.querySelectorAll('span')].find(
                el => el.children.length === 0 && el.textContent === 'from next'
            )!;
            trail.style.display = 'none';

            await act(async () => {
                for (const cb of observers) cb([], {} as ResizeObserver);
            });
            await settle();

            await focusControl(container.querySelector('button')!);
            await vi.waitFor(() => expect(tooltipText()).toBe('from next'));
        } finally {
            globalThis.ResizeObserver = OriginalResizeObserver;
        }
    });

    it('does not repeat a visible device label in a disabled tooltip, and includes it when hidden', async () => {
        const observers: ResizeObserverCallback[] = [];
        const OriginalResizeObserver = globalThis.ResizeObserver;
        globalThis.ResizeObserver = class MockResizeObserver {
            constructor(cb: ResizeObserverCallback) {
                observers.push(cb);
            }
            observe() {}
            unobserve() {}
            disconnect() {}
        } as unknown as typeof ResizeObserver;

        try {
            await act(async () => {
                root.render(
                    <ChipTrigger
                        device="local"
                        label="MacBook Pro"
                        tooltip="MacBook Pro"
                        tooltipWhenClipped="label"
                        isDisabled
                        disabledReason="Start a new chat to change device"
                        aria-label="Machine: MacBook Pro"
                    />
                );
            });
            await settle();

            const unavailable = container.querySelector<HTMLElement>('[role="button"][aria-disabled="true"]')!;
            await focusControl(unavailable);
            await vi.waitFor(() => expect(tooltipText()).toBe('Start a new chat to change device'));

            await act(async () => {
                unavailable.blur();
            });
            await settle();

            const label = [...container.querySelectorAll('span')].find(
                el => el.children.length === 0 && el.textContent === 'MacBook Pro'
            )!;
            label.style.display = 'none';

            await act(async () => {
                for (const cb of observers) cb([], {} as ResizeObserver);
            });
            await settle();

            await focusControl(unavailable);
            await vi.waitFor(() => expect(tooltipText()).toBe('MacBook ProStart a new chat to change device'));
        } finally {
            globalThis.ResizeObserver = OriginalResizeObserver;
        }
    });
});
