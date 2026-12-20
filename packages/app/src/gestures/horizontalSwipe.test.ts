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
