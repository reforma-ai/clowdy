// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { attachTouchWheel } from './touchWheel';

let node: HTMLElement;
let detach: () => void;
const wheel = vi.fn();

function touch(type: string, ...points: [number, number][]) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'touches', { value: points.map(([clientX, clientY]) => ({ clientX, clientY })) });
    node.dispatchEvent(event);
    return event;
}

beforeEach(() => {
    node = document.createElement('div');
    document.body.append(node);
    node.addEventListener('wheel', event => wheel(event.deltaY));
    detach = attachTouchWheel(node);
});

afterEach(() => {
    detach();
    node.remove();
    wheel.mockReset();
});

it('scrolls with one finger that goes up or down', () => {
    touch('touchstart', [100, 300]);
    touch('touchmove', [100, 296]);
    expect(wheel).not.toHaveBeenCalled();

    expect(touch('touchmove', [102, 280]).defaultPrevented).toBe(true);
    touch('touchmove', [140, 270]);
    expect(wheel.mock.calls).toEqual([[20], [10]]);
});

it('leaves a drag to the side and two fingers to the shell', () => {
    touch('touchstart', [100, 300]);
    expect(touch('touchmove', [130, 305]).defaultPrevented).toBe(false);
    touch('touchmove', [130, 200]);

    touch('touchstart', [100, 300], [160, 300]);
    touch('touchmove', [100, 200], [160, 200]);
    expect(wheel).not.toHaveBeenCalled();
});
