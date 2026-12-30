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
});
