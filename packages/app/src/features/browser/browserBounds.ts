import type { BrowserBounds } from '../../bridge/browser';

/** Native views sit above the renderer, so an overlay cannot be drawn over one: while it covers the page, the page is hidden, and a picture of it is drawn in its place. */
const OVERLAYS =
    '[data-browser-annotation-fallback], [data-browser-page-overlay], [data-modal-overlay], [data-modal-clickout-layer], [data-toast], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="tooltip"]';

/** The least of the page that is worth showing above a toast: a sliver of a page is no page, so a toast that leaves less than this hides it as before. */
const MIN_PAGE_HEIGHT = 160;

function touchesOverlay(node: Node, host: HTMLElement, overlays: string): boolean {
    if (!(node instanceof Element)) return false;
    return (
        node === host ||
        node.contains(host) ||
        node.matches(overlays) ||
        node.closest(overlays) !== null ||
        node.querySelector(overlays) !== null
    );
}

/**
 * Track the browser's geometry without forcing a layout on every idle frame. `send` gets the area the native view takes, or nothing while it must be hidden. `covered` is true
 * when it is hidden only because something the window draws (a menu, a tooltip, a dialog) is over the page, so the page can be drawn as a picture in its place; a page that is
 * hidden for any other reason (a card in its place, a panel that is opening, a window that is not visible) has no picture.
 */
export function watchBrowserBounds(
    host: HTMLElement,
    send: (bounds: BrowserBounds | null, covered: boolean) => void,
    /** More of what the window draws that hides the page where it overlaps it: the compact preview sits where the app's find bar opens. */
    options: { overlays?: string; requireFullyVisible?: boolean; layoutAnchor?: Element; reserveBottom?: string } = {}
): () => void {
    const selector = [OVERLAYS, options.overlays, options.reserveBottom].filter(Boolean).join(', ');
    const reservesBottom = `[data-toast]${options.reserveBottom ? `, ${options.reserveBottom}` : ''}`;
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
        const overlays = [...document.querySelectorAll<HTMLElement>(selector)];
        const covering = overlays.filter(overlay => {
            if (
                (overlay.matches('[data-toast]') &&
                    (overlay.closest('[data-native-surface]') ||
                        (overlay.closest('[data-toast-region]') && host.closest('[data-browser-toast-anchor]')))) ||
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
        const covered = covering.some(overlay => !overlay.matches(reservesBottom));
        // A card the panel draws in the page's place (the welcome, the empty tab's servers) stands for the page: it has no picture, the page behind it is blank.
        const replaced = covering.some(overlay => overlay.matches('[data-browser-page-overlay]'));
        const toastTop = Math.min(
            rect.bottom,
            ...covering
                .filter(overlay => overlay.matches(reservesBottom))
                .map(overlay => overlay.getBoundingClientRect().top)
        );
        const x = Math.max(0, Math.ceil(rect.left));
        const y = Math.max(0, Math.ceil(rect.top));
        const right = Math.min(window.innerWidth, Math.floor(rect.right));
        const pageBottom = Math.min(window.innerHeight, Math.floor(rect.bottom));
        const bottom = Math.min(pageBottom, Math.floor(toastTop));
        const clipped =
            options.requireFullyVisible &&
            (rect.left < 0 ||
                rect.top < 0 ||
                rect.right > window.innerWidth ||
                rect.bottom > window.innerHeight ||
                ancestors.slice(1).some(node => {
                    const style = getComputedStyle(node);
                    const box = node.getBoundingClientRect();
                    const clipX = /^(auto|scroll|hidden|clip)$/.test(style.overflowX || style.overflow);
                    const clipY = /^(auto|scroll|hidden|clip)$/.test(style.overflowY || style.overflow);
                    const left = box.left + node.clientLeft;
                    const top = box.top + node.clientTop;
                    return (
                        (clipX && (rect.left < left || rect.right > left + node.clientWidth)) ||
                        (clipY && (rect.top < top || rect.bottom > top + node.clientHeight))
                    );
                }));
        // A toast that leaves too little of the page hides it, as a menu does.
        const room = bottom < pageBottom ? MIN_PAGE_HEIGHT : 1;
        const showable =
            !clipped && !panelAnimating && document.visibilityState === 'visible' && right > x && bottom - y >= room;
        const bounds = showable && !covered ? { x, y, width: right - x, height: bottom - y } : null;
        const picture = showable && covered && !replaced;
        const next = JSON.stringify([bounds, picture]);
        if (next !== previous) {
            previous = next;
            send(bounds, picture);
        }

        // Resizing observers do not fire while a CSS transform moves a panel or overlay.
        if (
            ancestors.some(isAnimating) ||
            overlays.some(isAnimating) ||
            (options.layoutAnchor && isAnimating(options.layoutAnchor))
        )
            schedule();
    };
    const visibilityChanged = () => {
        // A hidden renderer may stop running animation frames. Publish the new surface immediately.
        if (frame) cancelAnimationFrame(frame);
        update();
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(host);
    if (options.layoutAnchor) resize.observe(options.layoutAnchor);
    if (options.requireFullyVisible) {
        for (let node = host.parentElement; node; node = node.parentElement) resize.observe(node);
    }
    const mutations = new MutationObserver(records => {
        if (
            records.some(
                record =>
                    touchesOverlay(record.target, host, selector) ||
                    (record.target instanceof Element && record.target.hasAttribute('data-browser-preview')) ||
                    [...record.addedNodes, ...record.removedNodes].some(node => touchesOverlay(node, host, selector)) ||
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
            'data-browser-annotation-fallback',
            'data-modal-overlay',
            'data-modal-clickout-layer',
            'data-toast',
            'data-native-surface',
            'data-standby',
            'data-beside-browser',
        ],
    });
    window.addEventListener('resize', schedule);
    document.addEventListener('scroll', schedule, true);
    document.addEventListener('visibilitychange', visibilityChanged);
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
        document.removeEventListener('visibilitychange', visibilityChanged);
        document.removeEventListener('transitionrun', schedule, true);
        document.removeEventListener('animationstart', schedule, true);
    };
}
