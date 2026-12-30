import { useLayoutEffect } from 'react';

import type { RefObject } from 'react';

/** Keep one fixed shell inside the visible viewport while the keyboard covers or pans the layout viewport. */
export function watchVisualViewport(element: HTMLElement, win: Window = window): () => void {
    const viewport = win.visualViewport;
    if (!viewport) return () => {};

    const original = { top: element.style.top, height: element.style.height, bottom: element.style.bottom };
    const restore = () => Object.assign(element.style, original);
    const update = () => {
        // Android adjustResize already reduces innerHeight, so it needs no additional keyboard clearance.
        if (win.innerHeight - viewport.height <= 1 && viewport.offsetTop <= 0) {
            restore();
            return;
        }

        element.style.top = `${viewport.offsetTop}px`;
        element.style.height = `${viewport.height}px`;
        element.style.bottom = 'auto';
    };

    update();
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    win.addEventListener('resize', update);

    return () => {
        viewport.removeEventListener('resize', update);
        viewport.removeEventListener('scroll', update);
        win.removeEventListener('resize', update);
        restore();
    };
}

/** The shell is the sole keyboard-clearance owner, rather than each composer or scroll container. */
export function useVisualViewportFrame(ref: RefObject<HTMLElement | null>): void {
    useLayoutEffect(() => {
        if (ref.current) return watchVisualViewport(ref.current);
    }, [ref]);
}
