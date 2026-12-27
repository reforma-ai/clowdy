// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { attachHorizontalSwipe } from './horizontalSwipe';

let node: HTMLElement;
let swipe: ReturnType<typeof attachHorizontalSwipe>;
const handlers = { start: vi.fn(() => 0), move: vi.fn(), release: vi.fn(), cancel: vi.fn() };

beforeEach(() => {
    for (const handler of Object.values(handlers)) handler.mockClear();
    node = document.createElement('div');
    document.body.append(node);
    swipe = attachHorizontalSwipe(node, handlers);
});
afterEach(() => {
    swipe.dispose();
    document.body.replaceChildren();
});

const pull = () => node.dispatchEvent(new WheelEvent('wheel', { deltaX: -40, bubbles: true, cancelable: true }));
const overlay = (attributes: Record<string, string>) => {
    const element = document.createElement('div');
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    document.body.append(element);
};

describe('a sideways swipe', () => {
    it('starts on a wheel pull', () => {
        pull();
        expect(handlers.start).toHaveBeenCalledOnce();
        expect(handlers.move).toHaveBeenCalled();
    });

    it('starts while a toast is on the screen', () => {
        overlay({ role: 'alertdialog', 'data-toast': '' });
        pull();
        expect(handlers.start).toHaveBeenCalledOnce();
    });

    it.each([
        ['a dialog', { role: 'dialog' }],
        ['an alert dialog', { role: 'alertdialog' }],
        ['a menu', { role: 'menu' }],
    ])('stands aside for %s', (_name, attributes) => {
        overlay(attributes);
        pull();
        expect(handlers.start).not.toHaveBeenCalled();
    });
});

describe('a swipe with two fingers', () => {
    const touch = (type: string, ...points: number[]) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'touches', { value: points.map(x => ({ clientX: x, clientY: 100 })) });
        node.dispatchEvent(event);
        return event;
    };

    beforeEach(() => {
        swipe.dispose();
        swipe = attachHorizontalSwipe(node, handlers, { fingers: 2 });
    });

    it('leaves one finger alone', () => {
        touch('touchstart', 100);
        expect(touch('touchmove', 200).defaultPrevented).toBe(false);
        expect(handlers.start).not.toHaveBeenCalled();
    });

    it('follows the middle of the two and lets go when either lifts', () => {
        touch('touchstart', 100);
        touch('touchstart', 100, 200);
        expect(touch('touchmove', 160, 220).defaultPrevented).toBe(true);
        expect(handlers.move).toHaveBeenLastCalledWith(40);
        touch('touchend', 160);
        expect(handlers.release).toHaveBeenCalledOnce();
        expect(handlers.release.mock.lastCall?.[0]).toBe(40);
    });

    it('ends the press it began on once it is a swipe', () => {
        const cancelled = vi.fn();
        node.addEventListener('pointercancel', cancelled);
        touch('touchstart', 100, 200);
        expect(cancelled).not.toHaveBeenCalled();
        touch('touchmove', 160, 260);
        touch('touchmove', 180, 280);
        expect(cancelled).toHaveBeenCalledOnce();
    });

    it('is not a pinch', () => {
        touch('touchstart', 100, 200);
        touch('touchmove', 60, 240);
        expect(handlers.start).not.toHaveBeenCalled();
    });

    it('is given up when a third finger lands', () => {
        touch('touchstart', 100, 200);
        touch('touchmove', 160, 260);
        touch('touchstart', 160, 260, 300);
        expect(handlers.cancel).toHaveBeenCalledOnce();
    });
});
