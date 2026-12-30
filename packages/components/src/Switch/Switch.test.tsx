// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Switch } from './Switch';

import type { ReactNode } from 'react';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const render = (node: ReactNode) => act(() => root.render(node));

function ControlledSwitch({
    defaultSelected = true,
    isDisabled,
    isReadOnly,
    isPending,
    locked,
    onChangeSpy,
}: {
    defaultSelected?: boolean;
    isDisabled?: boolean;
    isReadOnly?: boolean;
    isPending?: boolean;
    locked?: boolean;
    onChangeSpy?: (selected: boolean) => void;
}) {
    const [selected, setSelected] = useState(defaultSelected);
    return (
        <Switch
            aria-label="Test switch"
            isSelected={selected}
            isDisabled={isDisabled}
            isReadOnly={isReadOnly}
            isPending={isPending}
            locked={locked}
            onChange={next => {
                onChangeSpy?.(next);
                setSelected(next);
            }}
        />
    );
}

function pointerEvent(type: string, init: PointerEventInit & { width?: number; height?: number }) {
    const event = new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        pointerType: 'touch',
        isPrimary: true,
        button: 0,
        ...init,
    });
    if (init.width !== undefined) Object.defineProperty(event, 'width', { value: init.width });
    if (init.height !== undefined) Object.defineProperty(event, 'height', { value: init.height });
    return event;
}

/**
 * Happy-DOM checks `event.defaultPrevented` inside `HTMLLabelElement.dispatchEvent` before bubbling
 * reaches React's root listener (`useToggle`'s `preventDefault()`), and defaults rects to `0x0`.
 */
function setupTouchLabel(label: HTMLLabelElement) {
    Object.defineProperty(label, 'control', { value: null, configurable: true });
    label.getBoundingClientRect = () => new DOMRect(0, 0, 40, 20);
}

beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    vi.useRealTimers();
    act(() => root.unmount());
    container.remove();
});

describe('Switch touch and virtual click handling', () => {
    it('toggles once on a zero-width touch pointer tap', () => {
        const onChange = vi.fn();
        render(<ControlledSwitch onChangeSpy={onChange} />);

        const input = container.querySelector('input')!;
        const label = container.querySelector('label')!;
        const track = label.querySelector('span[class]')!;
        setupTouchLabel(label);

        act(() => {
            track.dispatchEvent(pointerEvent('pointerdown', { clientX: 20, clientY: 10, width: 0, height: 0 }));
            track.dispatchEvent(pointerEvent('pointerup', { clientX: 20, clientY: 10, width: 0, height: 0 }));
            track.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail: 1 }));
            vi.advanceTimersByTime(10);
        });

        expect(onChange.mock.calls).toEqual([[false]]);
        expect(input.checked).toBe(false);
    });

    it('toggles only once on a normal touch tap', () => {
        const onChange = vi.fn();
        render(<ControlledSwitch onChangeSpy={onChange} />);

        const input = container.querySelector('input')!;
        const label = container.querySelector('label')!;
        const track = label.querySelector('span[class]')!;
        setupTouchLabel(label);

        act(() => {
            track.dispatchEvent(pointerEvent('pointerdown', { clientX: 20, clientY: 10, width: 10, height: 10 }));
            track.dispatchEvent(pointerEvent('pointerup', { clientX: 20, clientY: 10, width: 10, height: 10 }));
            track.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail: 1 }));
            vi.advanceTimersByTime(10);
        });

        expect(onChange.mock.calls).toEqual([[false]]);
        expect(input.checked).toBe(false);
    });

    it('toggles once when label.click() is called programmatically', () => {
        const onChange = vi.fn();
        render(<ControlledSwitch onChangeSpy={onChange} />);

        const input = container.querySelector('input')!;
        const label = container.querySelector('label')!;
        setupTouchLabel(label);

        act(() => {
            label.click();
            vi.advanceTimersByTime(10);
        });

        expect(onChange.mock.calls).toEqual([[false]]);
        expect(input.checked).toBe(false);
    });

    it('toggles once on a horizontal touch slide across the track without a native click', () => {
        const onChange = vi.fn();
        render(<ControlledSwitch onChangeSpy={onChange} />);

        const input = container.querySelector('input')!;
        const label = container.querySelector('label')!;
        const track = label.querySelector('span[class]')!;
        setupTouchLabel(label);

        act(() => {
            track.dispatchEvent(pointerEvent('pointerdown', { clientX: 10, clientY: 10, width: 0, height: 0 }));
            track.dispatchEvent(pointerEvent('pointermove', { clientX: 26, clientY: 12, width: 0, height: 0 }));
            track.dispatchEvent(pointerEvent('pointerup', { clientX: 26, clientY: 12, width: 0, height: 0 }));
            vi.advanceTimersByTime(120);
        });

        expect(onChange.mock.calls).toEqual([[false]]);
        expect(input.checked).toBe(false);
    });

    it('does not toggle on a vertical touch scroll or pointercancel', () => {
        const onChange = vi.fn();
        render(<ControlledSwitch onChangeSpy={onChange} />);

        const input = container.querySelector('input')!;
        const label = container.querySelector('label')!;
        const track = label.querySelector('span[class]')!;
        setupTouchLabel(label);

        act(() => {
            track.dispatchEvent(pointerEvent('pointerdown', { clientX: 20, clientY: 10 }));
            track.dispatchEvent(pointerEvent('pointermove', { clientX: 36, clientY: 36 }));
            document.body.dispatchEvent(pointerEvent('pointerup', { clientX: 36, clientY: 36 }));
            vi.advanceTimersByTime(120);

            track.dispatchEvent(pointerEvent('pointerdown', { clientX: 20, clientY: 10 }));
            track.dispatchEvent(pointerEvent('pointermove', { clientX: 20, clientY: 36 }));
            track.dispatchEvent(pointerEvent('pointercancel', { clientX: 20, clientY: 36 }));
            vi.advanceTimersByTime(120);
        });

        expect(input.checked).toBe(true);
        expect(onChange).not.toHaveBeenCalled();
    });

    it('does not toggle when disabled, read-only, pending, or locked', () => {
        for (const state of [{ isDisabled: true }, { isReadOnly: true }, { isPending: true }, { locked: true }]) {
            const onChange = vi.fn();
            render(<ControlledSwitch {...state} onChangeSpy={onChange} />);

            const input = container.querySelector('input')!;
            const label = container.querySelector('label')!;
            const track = label.querySelector('span[class]')!;
            setupTouchLabel(label);

            act(() => {
                track.dispatchEvent(pointerEvent('pointerdown', { clientX: 10, clientY: 10, width: 0, height: 0 }));
                track.dispatchEvent(pointerEvent('pointermove', { clientX: 48, clientY: 10, width: 0, height: 0 }));
                track.dispatchEvent(pointerEvent('pointerup', { clientX: 48, clientY: 10, width: 0, height: 0 }));
                track.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail: 1 }));
                label.click();
                vi.advanceTimersByTime(120);
            });

            expect(input.checked).toBe(true);
            expect(onChange).not.toHaveBeenCalled();
        }
    });

    it('renders a lock icon in the handle and exposes a focusable disabled switch with disabledReason when locked', () => {
        render(
            <Switch locked isSelected={false} disabledReason="The worktree is locked by Git">
                Remove worktree
            </Switch>
        );

        const wrapper = container.querySelector('[role="switch"]')!;
        expect(wrapper.getAttribute('aria-disabled')).toBe('true');
        expect(wrapper.getAttribute('aria-checked')).toBe('false');
        expect(wrapper.getAttribute('aria-label')).toBe('Remove worktree');
        expect(wrapper.getAttribute('tabindex')).toBe('0');

        const label = container.querySelector('label')!;
        expect(label.getAttribute('data-locked')).toBe('true');
        expect(label.getAttribute('data-disabled')).toBe('true');
        expect(label.querySelector('svg')).not.toBeNull();
    });
});
