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

    it('cancels an active swipe when the page hides or a fresh touch starts after a dropped end', () => {
        touch('touchstart', 100, 200);
        touch('touchmove', 160, 260);
        expect(handlers.start).toHaveBeenCalledOnce();

        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        expect(handlers.cancel).toHaveBeenCalledTimes(1);

        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        swipe.dispose();
        swipe = attachHorizontalSwipe(node, handlers, { fingers: 1 });
        const freshTouch = (type: string, x: number) => {
            const point = { clientX: x, clientY: 100 };
            const event = new Event(type, { bubbles: true, cancelable: true });
            Object.defineProperty(event, 'touches', { value: [point] });
            Object.defineProperty(event, 'changedTouches', { value: [point] });
            node.dispatchEvent(event);
            return event;
        };
        freshTouch('touchstart', 100);
        freshTouch('touchmove', 160);
        expect(handlers.start).toHaveBeenCalledTimes(2);
        // No touchend/touchcancel fired (e.g. OS screen lock): a fresh single-finger touch must reset the stale swipe.
        freshTouch('touchstart', 200);
        expect(handlers.cancel).toHaveBeenCalledTimes(2);
        freshTouch('touchmove', 250);
        expect(handlers.start).toHaveBeenCalledTimes(3);
    });
});

describe('a swipe with one finger', () => {
    const touch = (type: string, x: number, { cancelable = true, prevent = false } = {}) => {
        const point = { clientX: x, clientY: 100 };
        const event = new Event(type, { bubbles: true, cancelable });
        Object.defineProperty(event, 'touches', { value: [point] });
        Object.defineProperty(event, 'changedTouches', { value: [point] });
        if (prevent) event.preventDefault();
        node.dispatchEvent(event);
        return event;
    };

    beforeEach(() => {
        swipe.dispose();
        swipe = attachHorizontalSwipe(node, handlers, { fingers: 1 });
    });

    it('stands aside for the rest of a touch once a move is no longer cancelable or already prevented', () => {
        touch('touchstart', 100);
        touch('touchmove', 160, { cancelable: false });
        touch('touchmove', 220, { cancelable: true });
        expect(handlers.start).not.toHaveBeenCalled();
        expect(handlers.move).not.toHaveBeenCalled();

        touch('touchstart', 100);
        touch('touchmove', 160, { prevent: true });
        touch('touchmove', 220);
        expect(handlers.start).not.toHaveBeenCalled();
        expect(handlers.move).not.toHaveBeenCalled();
    });

    it('keeps following an already-started swipe if a later touchmove is non-cancelable', () => {
        touch('touchstart', 100);
        expect(touch('touchmove', 160).defaultPrevented).toBe(true);
        expect(touch('touchmove', 200, { cancelable: false }).defaultPrevented).toBe(false);
        expect(handlers.start).toHaveBeenCalledOnce();
        expect(handlers.move).toHaveBeenLastCalledWith(100);
    });
});
