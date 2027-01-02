import { useEffect } from 'react';

import type { ModalInstance } from './typings';

/** A pull this long (px) closes the drawer once the finger lifts. */
export const DRAWER_CLOSE_DISTANCE = 64;

/** Touch movement (px) before picking whether the gesture pulls the drawer or scrolls. */
export const DRAWER_PULL_SLOP = 8;

/** A pull claims the touch only when its first movement is this much more vertical than horizontal. */
export const DRAWER_AXIS_RATIO = 1.2;

/** The window (ms) release velocity is measured over. A finger that paused before lifting has no velocity. */
const VELOCITY_WINDOW = 100;

/** Minimum time span (ms) before velocity counts, so synchronous synthetic events do not register as flicks. */
const MIN_VELOCITY_SPAN = 4;

/** Downward speed (px/ms) that closes on its own (a flick); the same speed upward cancels closing. */
export const DRAWER_FLICK_VELOCITY = 0.45;

/** A flick still has to move this far (px), so a twitch does not dismiss the drawer. */
export const DRAWER_FLICK_MIN_DISTANCE = 24;

/** A finger held still this long (ms) before moving is a long press (selection or context menu), not a swipe. */
const LONG_PRESS_DELAY = 400;

const DRAG_CONTROL_SELECTOR =
    '[role="slider"], [role="separator"], input[type="range"], [data-sortable-handle], [data-drawer-swipe-ignore]';

/** Tracks vertical pull speed (px/ms) over the last moments of a gesture. */
export class DrawerPullVelocity {
    private samples: { t: number; y: number }[] = [];

    reset(t?: number, y?: number) {
        this.samples = t !== undefined && y !== undefined ? [{ t, y }] : [];
    }

    push(t: number, y: number) {
        this.samples.push({ t, y });
        while (this.samples.length > 2 && t - this.samples[0]!.t > VELOCITY_WINDOW) {
            this.samples.shift();
        }
    }

    get(t: number): number {
        const recent = this.samples.filter(sample => t - sample.t <= VELOCITY_WINDOW);
        if (recent.length < 2) return 0;
        const last = recent[recent.length - 1]!;
        if (t - last.t > VELOCITY_WINDOW / 2) return 0;
        let first = recent[recent.length - 2]!;
        let direction = Math.sign(last.y - first.y);
        for (let i = recent.length - 2; i > 0; i--) {
            const stepDir = Math.sign(recent[i]!.y - recent[i - 1]!.y);
            if (direction === 0) direction = stepDir;
            else if (stepDir !== 0 && stepDir !== direction) break;
            first = recent[i - 1]!;
        }
        const span = last.t - first.t;
        if (span < MIN_VELOCITY_SPAN) return 0;
        return (last.y - first.y) / span;
    }
}

/** Whether releasing a drawer pull at `distance` (px) and `velocity` (px/ms) should dismiss the drawer. */
export function shouldCloseDrawerPull(distance: number, velocity: number): boolean {
    if (velocity <= -DRAWER_FLICK_VELOCITY) return false;
    if (distance >= DRAWER_CLOSE_DISTANCE) return true;
    return velocity >= DRAWER_FLICK_VELOCITY && distance >= DRAWER_FLICK_MIN_DISTANCE;
}

/** Something under the finger is scrolled down, so pulling down brings its start back first. */
export function hasScrolledVerticalAncestor(target: EventTarget | null, boundary: HTMLElement | null): boolean {
    for (let node = target instanceof Element ? target : null; node; node = node.parentElement) {
        if (node.scrollTop > 1) return true;
        if (node === boundary) break;
    }
    return false;
}

/** Interactive controls that own vertical drags (sliders, color pickers, sortable handles, opt-out surfaces). */
export function isDrawerPullBlockedTarget(target: EventTarget | null, boundary: HTMLElement | null): boolean {
    for (let node = target instanceof Element ? target : null; node; node = node.parentElement) {
        if (node.matches(DRAG_CONTROL_SELECTOR)) return true;
        if (!node.hasAttribute('data-modal-drawer-handle') && getComputedStyle(node).touchAction === 'none') {
            return true;
        }
        if (node === boundary) break;
    }
    return false;
}

export function beginDrawerDrag(modal: ModalInstance) {
    modal.windowEl?.setAttribute('data-drawer-dragging', '');
}

export function updateDrawerDrag(modal: ModalInstance, distance: number) {
    const win = modal.windowEl;
    if (!win) return;
    win.setAttribute('data-drawer-dragging', '');
    win.style.setProperty('--drawer-drag', `${Math.max(0, distance)}px`);
}

export function resetDrawerDrag(modal: ModalInstance) {
    modal.windowEl?.style.removeProperty('--drawer-drag');
    modal.windowEl?.removeAttribute('data-drawer-dragging');
}

export function finishDrawerDrag(modal: ModalInstance, shouldClose: boolean) {
    if (shouldClose) modal.dismissFromCloseButton();
    // A closed drawer leaves from where the finger let it go.
    if (!modal.isClosing || modal.hidden) resetDrawerDrag(modal);
}

/**
 * Lets a one-finger downward swipe anywhere on a compact drawer (or its backdrop when `clickOut` is on) pull the drawer
 * down and dismiss it, yielding whenever a nested scroll area under the finger is scrolled down or owns the gesture.
 */
export function useDrawerPullToClose(modal: ModalInstance) {
    const isDrawer = modal.isDrawer;

    useEffect(() => {
        const overlay = modal.overlay;
        if (!isDrawer || !overlay) return;

        let start: { x: number; y: number; t: number; origin: EventTarget | null } | null = null;
        let pulling = false;
        let originY = 0;
        let distance = 0;
        let unbindOrigin: (() => void) | null = null;
        const velocity = new DrawerPullVelocity();

        const clear = () => {
            unbindOrigin?.();
            unbindOrigin = null;
            start = null;
            pulling = false;
            distance = 0;
            velocity.reset();
        };

        const cancel = () => {
            const wasPulling = pulling;
            clear();
            if (wasPulling) resetDrawerDrag(modal);
        };

        const onStart = (event: TouchEvent) => {
            if (start || pulling) cancel();
            if (event.touches.length !== 1) return;
            if (!modal.dismissable || modal.disabled || modal.hidden || modal.isClosing) return;
            // In a page zoomed with two fingers, one finger pans around it.
            if ((window.visualViewport?.scale ?? 1) > 1.01) return;
            // Zoomed lightbox images pan under one finger.
            if (overlay.querySelector('[data-zoomed]') !== null) return;

            const target = event.target;
            // The drawer handle owns its own pointer drag (supporting mouse and touch).
            if (target instanceof Element && target.closest('[data-modal-drawer-handle]')) return;

            const insideWindow = target instanceof Node && Boolean(modal.windowEl?.contains(target));
            if (!insideWindow && !modal.currentOptions.clickOut) return;

            if (isDrawerPullBlockedTarget(target, overlay) || hasScrolledVerticalAncestor(target, overlay)) return;

            const touch = event.touches[0]!;
            start = { x: touch.clientX, y: touch.clientY, t: event.timeStamp, origin: target };
            // If the touched node is removed mid-pull, follow-up touch events still dispatch on it without bubbling here.
            if (target instanceof Node && target !== overlay) {
                const onDetachedMove = (moveEvent: Event) => {
                    if (!overlay.contains(target)) onMove(moveEvent as TouchEvent);
                };
                const onDetachedEnd = (endEvent: Event) => onEnd(endEvent as TouchEvent);
                target.addEventListener('touchmove', onDetachedMove, { passive: false });
                target.addEventListener('touchend', onDetachedEnd);
                target.addEventListener('touchcancel', cancel);
                unbindOrigin = () => {
                    target.removeEventListener('touchmove', onDetachedMove);
                    target.removeEventListener('touchend', onDetachedEnd);
                    target.removeEventListener('touchcancel', cancel);
                };
            }
        };

        const onMove = (event: TouchEvent) => {
            if (!start) return;
            if (event.touches.length !== 1) {
                cancel();
                return;
            }

            if (!pulling && (event.defaultPrevented || event.timeStamp - start.t > LONG_PRESS_DELAY)) {
                clear();
                return;
            }

            const touch = event.touches[0]!;

            if (!pulling) {
                const dx = touch.clientX - start.x;
                const dy = touch.clientY - start.y;
                if (Math.hypot(dx, dy) < DRAWER_PULL_SLOP) return;

                if (
                    dy <= 0 ||
                    dy <= Math.abs(dx) * DRAWER_AXIS_RATIO ||
                    !modal.dismissable ||
                    modal.disabled ||
                    hasScrolledVerticalAncestor(start.origin, overlay)
                ) {
                    clear();
                    return;
                }

                pulling = true;
                originY = touch.clientY;
                distance = 0;
                velocity.reset(event.timeStamp, 0);
                // End any press started on a button or list row so releasing the pull never activates it.
                start.origin?.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerType: 'touch' }));
                beginDrawerDrag(modal);
            }

            if (event.cancelable) event.preventDefault();
            distance = Math.max(0, touch.clientY - originY);
            velocity.push(event.timeStamp, distance);
            updateDrawerDrag(modal, distance);
        };

        const onEnd = (event: TouchEvent) => {
            if (!pulling) {
                clear();
                return;
            }

            const shouldClose = shouldCloseDrawerPull(distance, velocity.get(event.timeStamp));
            clear();
            finishDrawerDrag(modal, shouldClose);
        };

        const onVisibilityChange = () => {
            if (document.visibilityState === 'hidden') cancel();
        };

        overlay.addEventListener('touchstart', onStart, { capture: true, passive: true });
        overlay.addEventListener('touchmove', onMove, { passive: false });
        overlay.addEventListener('touchend', onEnd);
        overlay.addEventListener('touchcancel', cancel);
        overlay.addEventListener('contextmenu', cancel, true);
        window.addEventListener('blur', cancel);
        document.addEventListener('visibilitychange', onVisibilityChange);

        return () => {
            cancel();
            overlay.removeEventListener('touchstart', onStart, true);
            overlay.removeEventListener('touchmove', onMove);
            overlay.removeEventListener('touchend', onEnd);
            overlay.removeEventListener('touchcancel', cancel);
            overlay.removeEventListener('contextmenu', cancel, true);
            window.removeEventListener('blur', cancel);
            document.removeEventListener('visibilitychange', onVisibilityChange);
        };
    }, [modal, isDrawer]);
}
