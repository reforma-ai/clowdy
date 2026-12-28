// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { HoverCard } from './HoverCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const row = () => host.querySelector<HTMLElement>('[data-row]')!;
const card = () => document.querySelector<HTMLElement>('[role="tooltip"]');
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const fire = (target: Element, type: string, init: EventInit = {}) =>
    act(async () => void target.dispatchEvent(new Event(type, { bubbles: true, ...init })));

beforeEach(async () => {
    vi.useFakeTimers();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () =>
        root.render(
            <div data-row>
                Row
                <HoverCard rowSelector="[data-row]">Details of the row</HoverCard>
            </div>
        )
    );
});

afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    document.body.innerHTML = '';
});

it('opens beside the row once the pointer has rested on it, and names itself in the row', async () => {
    await fire(row(), 'pointerenter');
    await advance(499);

    expect(card()).toBeNull();

    await advance(1);

    expect(card()?.textContent).toBe('Details of the row');
    expect(row().getAttribute('aria-describedby')).toBe(card()!.id);
});

it('does not open for a pointer that only passes over the row', async () => {
    await fire(row(), 'pointerenter');
    await advance(300);
    await fire(row(), 'pointerleave');
    await advance(1000);

    expect(card()).toBeNull();
});

it('stays while the pointer is on the card and closes a moment after it leaves both', async () => {
    await fire(row(), 'pointerenter');
    await advance(500);
    await fire(row(), 'pointerleave');
    await fire(card()!, 'pointerover');
    await advance(1000);

    expect(card()).not.toBeNull();

    await fire(card()!, 'pointerout');
    await advance(300);

    expect(card()).toBeNull();
    expect(row().hasAttribute('aria-describedby')).toBe(false);
});

it('opens at once for the keyboard, and closes on Escape without letting the key through', async () => {
    const outside = vi.fn();

    document.addEventListener('keydown', outside);

    // The focus of a press is not the keyboard's.
    const matches = vi.spyOn(row(), 'matches').mockReturnValue(false);
    await fire(row(), 'focusin');

    expect(card()).toBeNull();

    matches.mockImplementation(selector => selector === ':focus-visible');
    await fire(row(), 'focusin');

    expect(card()).not.toBeNull();

    await act(async () => void row().dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true })));

    expect(card()).not.toBeNull();

    outside.mockClear();
    await act(async () => void row().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));

    expect(card()).toBeNull();
    expect(outside).not.toHaveBeenCalled();
    document.removeEventListener('keydown', outside);
});

it('leaves Escape to what is under it while it is closed', async () => {
    const outside = vi.fn();

    document.addEventListener('keydown', outside);
    await act(async () => void row().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));

    expect(outside).toHaveBeenCalledOnce();
    document.removeEventListener('keydown', outside);
});
