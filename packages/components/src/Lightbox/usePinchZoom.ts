import { clamp } from '@clowdy/lib';
import { useEffect } from 'react';

import type { Dispatch, RefObject, SetStateAction } from 'react';

/** The point on the image to keep under the pointer or the center of a pinch. */
export type LightboxZoom = {
    width: 'fit' | 'actual' | number;
    anchor: { x: number; y: number; clientX: number; clientY: number };
};

/** Small images are contained within a square, so their painted bounds can be smaller than their element. */
export function imageBounds(image: HTMLImageElement) {
    const rect = image.getBoundingClientRect();
    const ratio = image.naturalWidth / image.naturalHeight;
    const width = ratio > 0 ? Math.min(rect.width, rect.height * ratio) : rect.width;
    const height = ratio > 0 ? width / ratio : rect.height;
    return { left: rect.left + (rect.width - width) / 2, top: rect.top + (rect.height - height) / 2, width, height };
}

export function usePinchZoom(
    imageRef: RefObject<HTMLImageElement | null>,
    fittedWidth: RefObject<number>,
    loaded: boolean,
    setZoom: Dispatch<SetStateAction<LightboxZoom | null>>
) {
    useEffect(() => {
        const image = imageRef.current;
        const overlay = image?.closest<HTMLElement>('[data-modal-overlay]');
        if (!loaded || !image || !overlay) return;

        let pinch: { distance: number; width: number; x: number; y: number } | undefined;
        let frame: number | undefined;
        let viewportWidth = window.innerWidth;

        const cancelFrame = () => {
            if (frame === undefined) return;
            cancelAnimationFrame(frame);
            frame = undefined;
        };

        const onStart = (event: TouchEvent) => {
            pinch = undefined;
            if (event.touches.length !== 2 || !fittedWidth.current) return;
            // A finger on the handle of a drawer is already pulling the drawer.
            const isOnHandle = [...event.touches].some(
                ({ target }) => target instanceof Element && target.closest('[data-modal-drawer-handle]')
            );
            if (isOnHandle) return;

            // A finger can land on the backdrop. Its release is part of the pinch, not a click outside the image.
            overlay.setAttribute('data-modal-clickout-ignore', '');
            const [first, second] = [event.touches[0]!, event.touches[1]!];
            const { left, top, width, height } = imageBounds(image);
            const distance = Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);
            if (!distance || !width || !height) return;

            if (event.cancelable) event.preventDefault();
            pinch = {
                distance,
                width,
                x: ((first.clientX + second.clientX) / 2 - left) / width,
                y: ((first.clientY + second.clientY) / 2 - top) / height,
            };
        };
        const onMove = (event: TouchEvent) => {
            if (!pinch || event.touches.length !== 2) return;
            if (event.cancelable) event.preventDefault();

            const [first, second] = [event.touches[0]!, event.touches[1]!];
            const distance = Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);
            const fit = fittedWidth.current;
            const width = clamp(fit, (pinch.width * distance) / pinch.distance, Math.max(fit * 4, image.naturalWidth));
            const anchor = {
                x: pinch.x,
                y: pinch.y,
                clientX: (first.clientX + second.clientX) / 2,
                clientY: (first.clientY + second.clientY) / 2,
            };

            cancelFrame();
            frame = requestAnimationFrame(() => {
                frame = undefined;
                setZoom({ width: width <= fit + 1 ? 'fit' : width, anchor });
            });
        };
        const onEnd = (event: TouchEvent) => {
            pinch = undefined;
            if (event.touches.length === 0) overlay.removeAttribute('data-modal-clickout-ignore');
        };
        const onResize = () => {
            if (viewportWidth === window.innerWidth) return;
            viewportWidth = window.innerWidth;
            pinch = undefined;
            cancelFrame();
            // A resize across widths (such as rotation) changes the fitted image used as the minimum zoom.
            setZoom(current => (typeof current?.width === 'number' ? null : current));
        };

        overlay.addEventListener('touchstart', onStart, { passive: false });
        overlay.addEventListener('touchmove', onMove, { passive: false });
        overlay.addEventListener('touchend', onEnd);
        overlay.addEventListener('touchcancel', onEnd);
        window.addEventListener('resize', onResize);
        return () => {
            cancelFrame();
            overlay.removeAttribute('data-modal-clickout-ignore');
            overlay.removeEventListener('touchstart', onStart);
            overlay.removeEventListener('touchmove', onMove);
            overlay.removeEventListener('touchend', onEnd);
            overlay.removeEventListener('touchcancel', onEnd);
            window.removeEventListener('resize', onResize);
        };
    }, [imageRef, fittedWidth, loaded, setZoom]);
}
