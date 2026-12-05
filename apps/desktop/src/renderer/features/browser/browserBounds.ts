import type { BrowserBounds } from '../../../shared/browser';

/** Native views sit above the renderer, so app overlays must temporarily hide them. */
const OVERLAYS =
    '[data-browser-page-overlay], [data-modal-overlay], [data-modal-clickout-layer], [data-toast], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="tooltip"]';

/** The least of the page that is worth showing above a toast: a sliver of a page is no page, so a toast that leaves less than this hides it as before. */
const MIN_PAGE_HEIGHT = 160;

function touchesOverlay(node: Node, host: HTMLElement): boolean {
    if (!(node instanceof Element)) return false;
    return (
        node === host ||
        node.contains(host) ||
        node.matches(OVERLAYS) ||
        node.closest(OVERLAYS) !== null ||
        node.querySelector(OVERLAYS) !== null
    );
}

/** Track the browser's geometry without forcing a layout on every idle frame. */
export function watchBrowserBounds(host: HTMLElement, send: (bounds: BrowserBounds | null) => void): () => void {
    let frame = 0;
    let previous = '';
    let stopped = false;
    const schedule = () => {
        if (!stopped && !frame) frame = requestAnimationFrame(update);
    };
    const update = () => {
        frame = 0;
        if (stopped) return;
        const rect = host.getBoundingClientRect();
        const ancestors: Element[] = [];
        for (let node: Element | null = host; node; node = node.parentElement) ancestors.push(node);
        const isAnimating = (node: Element) =>
            node.getAnimations?.().some(animation => animation.playState === 'running' || animation.pending);
        // Native views cannot inherit the panel's opening opacity or clipping.
        const panelAnimating = ancestors.some(node => node.hasAttribute('data-side-panel') && isAnimating(node));
        const overlays = [...document.querySelectorAll<HTMLElement>(OVERLAYS)];
        const covering = overlays.filter(overlay => {
            if (
                (overlay.matches('[data-toast]') && overlay.closest('[data-native-surface]')) ||
                (overlay.matches('[role="tooltip"]') && overlay.querySelector('[data-native-surface]'))
            )
                return false;
            const box = overlay.getBoundingClientRect();
            return (
                box.width > 0 &&
                box.height > 0 &&
                box.left < rect.right &&
                box.right > rect.left &&
                box.top < rect.bottom &&
                box.bottom > rect.top &&
                getComputedStyle(overlay).visibility !== 'hidden'
            );
        });
        // A toast is a small note that comes and goes, and a progress toast stays for as long as the work lasts. It does not take the page away: the page ends where the toast
        // begins, and both show. Anything else that covers the page (a menu, a dialog) hides it.
        const covered = covering.some(overlay => !overlay.matches('[data-toast]'));
        const toastTop = Math.min(
            rect.bottom,
            ...covering
                .filter(overlay => overlay.matches('[data-toast]'))
                .map(overlay => overlay.getBoundingClientRect().top)
        );
        const x = Math.max(0, Math.ceil(rect.left));
        const y = Math.max(0, Math.ceil(rect.top));
        const right = Math.min(window.innerWidth, Math.floor(rect.right));
        const pageBottom = Math.min(window.innerHeight, Math.floor(rect.bottom));
        const bottom = Math.min(pageBottom, Math.floor(toastTop));
        // A toast that leaves too little of the page hides it, as a menu does.
        const room = bottom < pageBottom ? MIN_PAGE_HEIGHT : 1;
        const bounds =
            !covered && !panelAnimating && document.visibilityState === 'visible' && right > x && bottom - y >= room
                ? { x, y, width: right - x, height: bottom - y }
                : null;
        const next = JSON.stringify(bounds);
        if (next !== previous) {
            previous = next;
            send(bounds);
        }

        // Resizing observers do not fire while a CSS transform moves a panel or overlay.
        if (ancestors.some(isAnimating) || overlays.some(isAnimating)) schedule();
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(host);
    const mutations = new MutationObserver(records => {
        if (
            records.some(
                record =>
                    touchesOverlay(record.target, host) ||
                    [...record.addedNodes, ...record.removedNodes].some(node => touchesOverlay(node, host)) ||
                    (record.type === 'attributes' && record.attributeName === 'role')
            )
        )
            schedule();
    });
    mutations.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: [
            'role',
            'class',
            'style',
            'hidden',
            'aria-hidden',
            'data-browser-page-overlay',
            'data-modal-overlay',
            'data-modal-clickout-layer',
            'data-toast',
            'data-native-surface',
        ],
    });
    window.addEventListener('resize', schedule);
    document.addEventListener('scroll', schedule, true);
    document.addEventListener('visibilitychange', schedule);
    document.addEventListener('transitionrun', schedule, true);
    document.addEventListener('animationstart', schedule, true);
    schedule();
    return () => {
        stopped = true;
        if (frame) cancelAnimationFrame(frame);
        resize.disconnect();
        mutations.disconnect();
        window.removeEventListener('resize', schedule);
        document.removeEventListener('scroll', schedule, true);
        document.removeEventListener('visibilitychange', schedule);
        document.removeEventListener('transitionrun', schedule, true);
        document.removeEventListener('animationstart', schedule, true);
    };
}
