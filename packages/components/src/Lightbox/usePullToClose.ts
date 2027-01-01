import { useEffect, useRef } from 'react';

import type { RefObject } from 'react';

/** Movement (px) before a touch is taken for a pull. */
const SLOP = 8;

/** A pull this long (px) closes once the finger lifts, as it does on the handle of a drawer. */
const CLOSE_DISTANCE = 64;

/** Something under the finger is scrolled down, so pulling down brings its start back first. */
function isScrolled(target: EventTarget | null, overlay: HTMLElement): boolean {
    for (let node = target instanceof Element ? target : null; node; node = node.parentElement) {
        if (node.scrollTop > 0) return true;
        if (node === overlay) break;
    }
    return false;
}

/**
 * Pulling down with one finger anywhere over a non-drawer Lightbox overlay closes it. The stylesheet moves the content by `--lightbox-pull` and lets the page show through by
 * `--lightbox-fade` (0 to 1). Compact drawers handle pull-to-close on `Modal` itself. `close` says whether it closed: when it did not, the content goes back.
 */
export function usePullToClose(viewer: RefObject<HTMLElement | null>, close: () => boolean) {
    const latest = useRef(close);

    useEffect(() => {
        latest.current = close;
    });

    useEffect(() => {
        const overlay = viewer.current?.closest<HTMLElement>('[data-modal-overlay]');
        if (!overlay) return;

        let start: { x: number; y: number } | null = null;
        let pulling = false;
        let distance = 0;

        const sheetOf = () => overlay.querySelector<HTMLElement>('[data-modal-window]');
        const drawer = () => (overlay.hasAttribute('data-modal-drawer') ? sheetOf() : null);
        const moveTo = (pull: number) => {
            const sheet = drawer();
            if (sheet) {
                sheet.style.setProperty('--drawer-drag', `${pull}px`);
                return;
            }
            overlay.style.setProperty('--lightbox-pull', `${pull}px`);
            overlay.style.setProperty('--lightbox-fade', `${Math.min(1, pull / (overlay.clientHeight || 1))}`);
        };
        const letGo = () => {
            start = null;
            pulling = false;
            overlay.removeAttribute('data-lightbox-pulling');
            // The screen can stop being a phone's during a pull, so this does not ask whether it is a drawer.
            sheetOf()?.removeAttribute('data-drawer-dragging');
        };
        const goBack = () => {
            letGo();
            sheetOf()?.style.removeProperty('--drawer-drag');
            overlay.style.removeProperty('--lightbox-pull');
            overlay.style.removeProperty('--lightbox-fade');
        };

        const onStart = (event: TouchEvent) => {
            if (start) goBack();
            // Compact drawers handle pull-to-close on the modal itself.
            if (overlay.hasAttribute('data-modal-drawer')) return;
            // In a page zoomed with two fingers, one finger moves around it.
            const isZoomed = (window.visualViewport?.scale ?? 1) > 1.01;
            // So it does around an image shown at its own size.
            const isImageZoomed = overlay.querySelector('[data-zoomed]') !== null;
            // The handle of a drawer has a pull of its own.
            const isHandle = event.target instanceof Element && event.target.closest('[data-modal-drawer-handle]');
            if (isHandle) return;
            if (event.touches.length !== 1 || isZoomed || isImageZoomed || isScrolled(event.target, overlay)) return;
            start = { x: event.touches[0]!.clientX, y: event.touches[0]!.clientY };
        };
        const onMove = (event: TouchEvent) => {
            if (!start) return;
            const { clientX, clientY } = event.touches[0]!;

            if (!pulling) {
                const x = clientX - start.x;
                const y = clientY - start.y;
                if (Math.hypot(x, y) < SLOP) return;
                if (y <= Math.abs(x)) {
                    start = null;
                    return;
                }
                pulling = true;
                start.y = clientY;
                overlay.setAttribute('data-lightbox-pulling', '');
                drawer()?.setAttribute('data-drawer-dragging', '');
            }

            if (event.cancelable) event.preventDefault();
            distance = Math.max(0, clientY - start.y);
            moveTo(distance);
        };
        const onEnd = () => {
            if (!pulling || distance < CLOSE_DISTANCE || !latest.current()) {
                goBack();
                return;
            }
            // It leaves the way it was pulled.
            letGo();
            // A drawer slides out from where the finger let it go by itself.
            if (!drawer()) moveTo(overlay.clientHeight);
        };

        overlay.addEventListener('touchstart', onStart, { capture: true, passive: true });
        overlay.addEventListener('touchmove', onMove, { passive: false });
        overlay.addEventListener('touchend', onEnd);
        overlay.addEventListener('touchcancel', goBack);

        return () => {
            overlay.removeEventListener('touchstart', onStart, true);
            overlay.removeEventListener('touchmove', onMove);
            overlay.removeEventListener('touchend', onEnd);
            overlay.removeEventListener('touchcancel', goBack);
        };
    }, [viewer]);
}
