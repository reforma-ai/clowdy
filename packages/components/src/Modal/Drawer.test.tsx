// @vitest-environment happy-dom
import { backLayerCount, closeTopBackLayer } from '@clowdy/lib/backLayers';
import { COMPACT_SCREEN_QUERY } from '@clowdy/lib/compactScreen';
import { act, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import Modal from './Modal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let compact = true;
let changes: EventTarget;
async function settle() {
    await act(async () => new Promise(resolve => setTimeout(resolve, 70)));
}
beforeEach(() => {
    compact = true;
    changes = new EventTarget();
    const original = window.matchMedia.bind(window);
    vi.spyOn(window, 'matchMedia').mockImplementation(query => {
        if (query !== COMPACT_SCREEN_QUERY) return original(query);
        return {
            get matches() {
                return compact;
            },
            media: query,
            addEventListener: changes.addEventListener.bind(changes),
            removeEventListener: changes.removeEventListener.bind(changes),
        } as MediaQueryList;
    });
});
afterEach(async () => {
    await act(async () => {
        for (const modal of Modal.opened) await modal.close(false);
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
});
function drag(modal: Modal, distance: number, cancel = false) {
    const handle = modal.windowEl!.querySelector('[data-modal-drawer-handle]')!;
    const init = { bubbles: true, pointerId: 1, button: 0 };
    handle.dispatchEvent(new PointerEvent('pointerdown', { ...init, clientY: 10 }));
    handle.dispatchEvent(new PointerEvent('pointermove', { ...init, clientY: 10 + distance }));
    handle.dispatchEvent(new PointerEvent(cancel ? 'pointercancel' : 'pointerup', init));
}
function touchOn(
    target: Element,
    type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
    points: [number, number][],
    timeStamp?: number
) {
    const touches = points.map(([clientX, clientY], identifier) => new Touch({ identifier, target, clientX, clientY }));
    const event = new TouchEvent(type, { bubbles: true, cancelable: true, touches, changedTouches: touches });
    if (timeStamp !== undefined) Object.defineProperty(event, 'timeStamp', { value: timeStamp });
    target.dispatchEvent(event);
    return event;
}
describe('Modal compact drawers', () => {
    it('is a step back until it closes, and going back closes the top one', async () => {
        const entries = history.length;
        const under = Modal.create({ animate: false, type: 'overlay', component: <input /> });
        await settle();
        const over = Modal.create({ animate: false, component: <input /> });
        const own = Modal.create({ animate: false, backStep: false, component: <input /> });
        await settle();
        expect([backLayerCount(), history.length]).toEqual([2, entries]);
        await act(async () => own.close());

        await act(async () => void closeTopBackLayer());
        expect(Modal.opened).toEqual([under]);
        expect(over.isClosing).toBe(true);
        await act(async () => under.close());
        expect(backLayerCount()).toBe(0);
    });

    it('tracks the visible viewport while a keyboard resizes it and stops listening on close', async () => {
        const viewport = Object.assign(new EventTarget(), { offsetTop: 20, height: 400 });
        vi.stubGlobal('visualViewport', viewport);
        const modal = Modal.create({ animate: false, component: <input /> });
        await settle();
        expect([modal.overlay.style.top, modal.overlay.style.height]).toEqual(['20px', '400px']);
        await act(async () => {
            viewport.height = 300;
            viewport.dispatchEvent(new Event('resize'));
        });
        expect(modal.overlay.style.height).toBe('300px');
        await act(async () => modal.close(false));
        viewport.dispatchEvent(new Event('resize'));
        expect(modal.overlay.style.height).toBe('');
    });

    it('is a step back over another window where neither is a drawer', async () => {
        compact = false;
        const under = Modal.create({ animate: false, type: 'overlay', component: <input /> });
        await settle();
        const over = Modal.create({ animate: false, closeOnTargetLost: false, component: <input /> });
        await settle();
        expect([over.isModal, backLayerCount()]).toEqual([false, 2]);
        await act(async () => void closeTopBackLayer());
        expect(Modal.opened).toEqual([under]);
    });

    it('defaults to a drawer and can keep a window or a target anchor', async () => {
        const drawer = Modal.create({ animate: false, component: <input /> });
        await settle();
        const window = Modal.create({ animate: false, compact: 'window', fromModal: null, component: <input /> });
        const target = document.createElement('button');
        document.body.append(target);
        const anchored = Modal.create({
            animate: false,
            target,
            closeOnTargetLost: false,
            fromModal: null,
            component: <input />,
        });
        await settle();
        expect([drawer.isDrawer, window.isDrawer, anchored.isDrawer]).toEqual([true, false, false]);
        expect(drawer.windowEl?.querySelector('[data-modal-drawer-handle]')).not.toBeNull();
        expect(window.windowEl?.querySelector('[data-modal-drawer-handle]')).toBeNull();
    });
    it('keeps the same content state when the screen changes in both directions', async () => {
        function Counter() {
            const [count, setCount] = useState(0);
            return (
                <button type="button" data-counter onClick={() => setCount(count + 1)}>
                    {count}
                </button>
            );
        }
        const modal = Modal.create({ animate: false, component: <Counter /> });
        await settle();
        const counter = modal.windowEl!.querySelector<HTMLButtonElement>('[data-counter]')!;
        await act(async () => counter.click());
        await act(async () => {
            compact = false;
            changes.dispatchEvent(new Event('change'));
        });
        expect(modal.isDrawer).toBe(false);
        expect(modal.windowEl!.querySelector('[data-counter]')).toBe(counter);
        await act(async () => {
            compact = true;
            changes.dispatchEvent(new Event('change'));
        });
        expect(modal.isDrawer).toBe(true);
        expect(counter.textContent).toBe('1');
    });
    it('closes through cancel after a downward handle drag', async () => {
        const cancelled = vi.fn();
        const modal = Modal.create({ animate: false, onCancel: cancelled, component: <input /> });
        await settle();
        await act(async () => drag(modal, 80));
        expect(modal.overlay.isConnected).toBe(false);
        expect(cancelled).toHaveBeenCalledOnce();
    });
    it('keeps the drawer open for short or cancelled gestures and while dismissal is locked', async () => {
        const modal = Modal.create({ animate: false, component: <input /> });
        await settle();
        await act(async () => drag(modal, 30));
        await act(async () => drag(modal, 80, true));
        await act(async () => modal.setDismissable(false));
        await act(async () => drag(modal, 80));
        expect(modal.overlay.isConnected).toBe(true);
        expect(modal.windowEl!.style.getPropertyValue('--drawer-drag')).toBe('');
    });
    it('closes on a tap of the handle, but not on the click that ends a short pull', async () => {
        const modal = Modal.create({ animate: false, component: <input /> });
        await settle();
        const handle = modal.windowEl!.querySelector('[data-modal-drawer-handle]')!;
        // A pointer's click counts its presses; a key's click has none.
        const click = () => handle.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
        await act(async () => {
            drag(modal, 30);
            click();
        });
        expect(modal.overlay.isConnected).toBe(true);
        await act(async () => {
            drag(modal, 0);
            click();
        });
        expect(modal.overlay.isConnected).toBe(false);
    });
    it('closes on a pull but not on a tap of the handle when outside clicks are off', async () => {
        const modal = Modal.create({ animate: false, clickOut: false, component: <input /> });
        await settle();
        const handle = modal.windowEl!.querySelector('[data-modal-drawer-handle]')!;
        await act(async () => {
            drag(modal, 0);
            handle.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
        });
        expect(modal.overlay.isConnected).toBe(true);
        await act(async () => drag(modal, 80));
        expect(modal.overlay.isConnected).toBe(false);
    });
    it('asks before discarding unsaved content on a drag', async () => {
        const modal = Modal.create({ animate: false, component: <input /> });
        await settle();
        modal.unsaved();
        const confirm = vi.spyOn(modal, 'showConfirm').mockResolvedValue(false);
        await act(async () => drag(modal, 80));
        expect(confirm).toHaveBeenCalledOnce();
        expect(modal.overlay.isConnected).toBe(true);
        confirm.mockResolvedValue(true);
        await act(async () => drag(modal, 80));
        expect(modal.overlay.isConnected).toBe(false);
    });
    it('honours Escape and outside-click options on the drawer', async () => {
        const modal = Modal.create({ animate: false, closeOnEscape: false, clickOut: false, component: <input /> });
        await settle();
        await act(async () => {
            modal.overlay.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            modal.overlay.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
            modal.overlay.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true }));
        });
        await settle();
        expect(modal.overlay.isConnected).toBe(true);
        modal.updateOptions({ closeOnEscape: true });
        await act(async () => {
            modal.overlay.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        expect(modal.overlay.isConnected).toBe(false);
    });

    it('closes on a downward touch swipe anywhere in the drawer body and cancels underlying presses', async () => {
        const cancelled = vi.fn();
        const modal = Modal.create({
            animate: false,
            onCancel: cancelled,
            component: (
                <div data-body>
                    <button type="button" data-action>
                        Action
                    </button>
                </div>
            ),
        });
        await settle();
        const button = modal.windowEl!.querySelector<HTMLButtonElement>('[data-action]')!;
        const pointerCancelled = vi.fn();
        button.addEventListener('pointercancel', pointerCancelled);

        // Short pull tracks drag offset, cancels button press, and springs back on release.
        await act(async () => {
            touchOn(button, 'touchstart', [[100, 100]]);
            touchOn(button, 'touchmove', [[100, 110]]);
            touchOn(button, 'touchmove', [[100, 140]]);
        });
        expect(modal.windowEl!.style.getPropertyValue('--drawer-drag')).toBe('30px');
        expect(pointerCancelled).toHaveBeenCalledOnce();
        await act(async () => {
            touchOn(button, 'touchend', []);
        });
        expect(modal.overlay.isConnected).toBe(true);
        expect(modal.windowEl!.style.getPropertyValue('--drawer-drag')).toBe('');

        // Long pull closes through cancel.
        await act(async () => {
            touchOn(button, 'touchstart', [[100, 100]]);
            touchOn(button, 'touchmove', [[100, 110]]);
            touchOn(button, 'touchmove', [[100, 190]]);
            touchOn(button, 'touchend', []);
        });
        expect(modal.overlay.isConnected).toBe(false);
        expect(cancelled).toHaveBeenCalledOnce();
    });

    it('dismisses on a fast downward flick and cancels dismissal on an upward flick', async () => {
        const modal = Modal.create({ animate: false, component: <div data-body>Body</div> });
        await settle();
        const body = modal.windowEl!.querySelector('[data-body]')!;

        // Dragged past 64px, then flicked back up: stays open.
        await act(async () => {
            touchOn(body, 'touchstart', [[100, 100]], 100);
            touchOn(body, 'touchmove', [[100, 110]], 110);
            touchOn(body, 'touchmove', [[100, 220]], 160);
            touchOn(body, 'touchmove', [[100, 180]], 190);
            touchOn(body, 'touchend', [], 195);
        });
        expect(modal.overlay.isConnected).toBe(true);
        expect(modal.windowEl!.style.getPropertyValue('--drawer-drag')).toBe('');

        // Short brisk downward flick (35px in 40ms = 0.875 px/ms): closes.
        await act(async () => {
            touchOn(body, 'touchstart', [[100, 100]], 300);
            touchOn(body, 'touchmove', [[100, 110]], 310);
            touchOn(body, 'touchmove', [[100, 145]], 350);
            touchOn(body, 'touchend', [], 355);
        });
        expect(modal.overlay.isConnected).toBe(false);
    });

    it('yields to scrolled nested areas, horizontal or upward swipes, drag controls, zoom, and multi-touch', async () => {
        const modal = Modal.create({
            animate: false,
            component: (
                <div data-scroller>
                    <div data-inner>Text</div>
                    <input type="range" data-range />
                    <div data-sortable-handle="1">Handle</div>
                    <div data-touch-none style={{ touchAction: 'none' }}>
                        Canvas
                    </div>
                    <div data-drawer-swipe-ignore>Ignored</div>
                </div>
            ),
        });
        await settle();
        const scroller = modal.windowEl!.querySelector<HTMLElement>('[data-scroller]')!;
        const inner = modal.windowEl!.querySelector<HTMLElement>('[data-inner]')!;
        const dragValue = () => modal.windowEl!.style.getPropertyValue('--drawer-drag');

        // Scrolled nested area blocks downward drawer pull.
        scroller.scrollTop = 40;
        await act(async () => {
            touchOn(inner, 'touchstart', [[100, 100]]);
            touchOn(inner, 'touchmove', [[100, 110]]);
            touchOn(inner, 'touchmove', [[100, 200]]);
        });
        expect(dragValue()).toBe('');
        await act(async () => touchOn(inner, 'touchend', []));

        // At top of nested area, horizontal and upward swipes still yield.
        scroller.scrollTop = 0;
        await act(async () => {
            touchOn(inner, 'touchstart', [[100, 100]]);
            touchOn(inner, 'touchmove', [[140, 110]]);
            touchOn(inner, 'touchmove', [[140, 220]]);
            touchOn(inner, 'touchend', []);
        });
        expect(dragValue()).toBe('');

        await act(async () => {
            touchOn(inner, 'touchstart', [[100, 200]]);
            touchOn(inner, 'touchmove', [[100, 180]]);
            touchOn(inner, 'touchmove', [[100, 290]]);
            touchOn(inner, 'touchend', []);
        });
        expect(dragValue()).toBe('');

        // Drag controls never pull the drawer.
        for (const selector of [
            '[data-range]',
            '[data-sortable-handle]',
            '[data-touch-none]',
            '[data-drawer-swipe-ignore]',
        ]) {
            const control = modal.windowEl!.querySelector(selector)!;
            await act(async () => {
                touchOn(control, 'touchstart', [[100, 100]]);
                touchOn(control, 'touchmove', [[100, 110]]);
                touchOn(control, 'touchmove', [[100, 200]]);
                touchOn(control, 'touchend', []);
            });
            expect(modal.overlay.isConnected).toBe(true);
            expect(dragValue()).toBe('');
        }

        // Second finger cancels an active pull.
        await act(async () => {
            touchOn(inner, 'touchstart', [[100, 100]]);
            touchOn(inner, 'touchmove', [[100, 110]]);
            touchOn(inner, 'touchmove', [[100, 150]]);
        });
        expect(dragValue()).toBe('40px');
        await act(async () => {
            touchOn(inner, 'touchstart', [
                [100, 150],
                [200, 150],
            ]);
        });
        expect(dragValue()).toBe('');

        // Zoomed viewport blocks pull.
        vi.stubGlobal('visualViewport', Object.assign(new EventTarget(), { offsetTop: 0, height: 600, scale: 1.5 }));
        await act(async () => {
            touchOn(inner, 'touchstart', [[100, 100]]);
            touchOn(inner, 'touchmove', [[100, 110]]);
            touchOn(inner, 'touchmove', [[100, 200]]);
            touchOn(inner, 'touchend', []);
        });
        expect(modal.overlay.isConnected).toBe(true);
    });

    it('pulls from the backdrop only when outside clicks are on, and a cancelled backdrop pull does not click-out close', async () => {
        const locked = Modal.create({ animate: false, clickOut: false, component: <div data-body>Body</div> });
        await settle();
        await act(async () => {
            touchOn(locked.overlay, 'touchstart', [[100, 20]]);
            touchOn(locked.overlay, 'touchmove', [[100, 30]]);
            touchOn(locked.overlay, 'touchmove', [[100, 120]]);
            touchOn(locked.overlay, 'touchend', []);
        });
        expect(locked.overlay.isConnected).toBe(true);
        await act(async () => locked.close(false));

        const modal = Modal.create({ animate: false, clickOut: true, component: <div data-body>Body</div> });
        await settle();
        await act(async () => {
            modal.overlay.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
            touchOn(modal.overlay, 'touchstart', [[100, 20]]);
            touchOn(modal.overlay, 'touchmove', [[100, 30]]);
            touchOn(modal.overlay, 'touchmove', [[100, 55]]);
            modal.overlay.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true }));
            touchOn(modal.overlay, 'touchend', []);
        });
        await settle();
        expect(modal.overlay.isConnected).toBe(true);

        await act(async () => {
            touchOn(modal.overlay, 'touchstart', [[100, 20]]);
            touchOn(modal.overlay, 'touchmove', [[100, 30]]);
            touchOn(modal.overlay, 'touchmove', [[100, 120]]);
            touchOn(modal.overlay, 'touchend', []);
        });
        expect(modal.overlay.isConnected).toBe(false);
    });

    it('yields to defaultPrevented child drags, long presses, context menus, and detached targets', async () => {
        const modal = Modal.create({
            animate: false,
            component: (
                <div data-body>
                    <div data-canvas>Canvas</div>
                    <div data-removable>Removable</div>
                </div>
            ),
        });
        await settle();
        const canvas = modal.windowEl!.querySelector<HTMLElement>('[data-canvas]')!;
        const removable = modal.windowEl!.querySelector<HTMLElement>('[data-removable]')!;
        const dragValue = () => modal.windowEl!.style.getPropertyValue('--drawer-drag');

        // Child preventing touchmove owns the gesture.
        canvas.addEventListener('touchmove', event => event.preventDefault());
        await act(async () => {
            touchOn(canvas, 'touchstart', [[100, 100]], 10);
            touchOn(canvas, 'touchmove', [[100, 104]], 20);
            touchOn(canvas, 'touchmove', [[100, 200]], 30);
            touchOn(canvas, 'touchend', [], 40);
        });
        expect(dragValue()).toBe('');

        // Long press (>400ms before moving) yields to text selection or context menu.
        await act(async () => {
            touchOn(removable, 'touchstart', [[100, 100]], 100);
            touchOn(removable, 'touchmove', [[100, 120]], 600);
            touchOn(removable, 'touchmove', [[100, 220]], 650);
            touchOn(removable, 'touchend', [], 660);
        });
        expect(dragValue()).toBe('');

        // Context menu cancels an in-flight pull.
        await act(async () => {
            touchOn(removable, 'touchstart', [[100, 100]], 700);
            touchOn(removable, 'touchmove', [[100, 110]], 710);
            touchOn(removable, 'touchmove', [[100, 150]], 720);
        });
        expect(dragValue()).toBe('40px');
        await act(async () => {
            removable.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
        });
        expect(dragValue()).toBe('');

        // Removing the touched element mid-pull still finishes cleanly when touchend fires on the detached node.
        await act(async () => {
            touchOn(removable, 'touchstart', [[100, 100]], 800);
            touchOn(removable, 'touchmove', [[100, 110]], 810);
            touchOn(removable, 'touchmove', [[100, 150]], 820);
            removable.remove();
            touchOn(removable, 'touchend', [], 900);
        });
        expect(dragValue()).toBe('');
        expect(modal.windowEl!.hasAttribute('data-drawer-dragging')).toBe(false);
        expect(modal.overlay.isConnected).toBe(true);
    });

    it('clears an in-flight drawer pull when the page hides or loses focus', async () => {
        const modal = Modal.create({ animate: false, component: <div data-body>Body</div> });
        await settle();
        const body = modal.windowEl!.querySelector<HTMLElement>('[data-body]')!;
        const dragValue = () => modal.windowEl!.style.getPropertyValue('--drawer-drag');

        await act(async () => {
            touchOn(body, 'touchstart', [[100, 100]], 10);
            touchOn(body, 'touchmove', [[100, 110]], 20);
            touchOn(body, 'touchmove', [[100, 150]], 30);
        });
        expect(dragValue()).toBe('40px');
        expect(modal.windowEl!.hasAttribute('data-drawer-dragging')).toBe(true);

        const prevVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
        try {
            Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
            await act(async () => {
                document.dispatchEvent(new Event('visibilitychange'));
            });
            expect(dragValue()).toBe('');
            expect(modal.windowEl!.hasAttribute('data-drawer-dragging')).toBe(false);
        } finally {
            if (prevVisibility) Object.defineProperty(document, 'visibilityState', prevVisibility);
            else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState;
        }
    });
});
