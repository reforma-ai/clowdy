import type { BrowserBounds } from '../../../shared/browser';

/** Native views sit above the renderer, so app overlays must temporarily hide them. */
const OVERLAYS =
    '[data-modal-overlay], [data-modal-clickout-layer], [data-toast], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="tooltip"]';

function touchesOverlay(node: Node, host: HTMLElement): boolean {
    if (!(node instanceof Element)) return false;
    return (
        node === host ||
        node.contains(host) ||
        node.matches(OVERLAYS) ||
        node.matches('[data-browser-overlay]') ||
        node.closest(OVERLAYS) !== null ||
        node.querySelector(OVERLAYS) !== null ||
        node.querySelector('[data-browser-overlay]') !== null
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
        const overlays = [...document.querySelectorAll<HTMLElement>(OVERLAYS)];
        const covered = overlays.some(overlay => {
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
        const x = Math.max(0, Math.ceil(rect.left));
        const y = Math.max(0, Math.ceil(rect.top));
        let right = Math.min(window.innerWidth, Math.floor(rect.right));
        // Leave the native page usable beside the floating Ask panel.
        const floating = document.querySelector<HTMLElement>('[data-browser-overlay]');
        if (floating) {
            const box = floating.getBoundingClientRect();
            if (
                box.width > 0 &&
                box.height > 0 &&
                box.left < right &&
                box.right > x &&
                box.top < rect.bottom &&
                box.bottom > rect.top
            )
                right = Math.min(right, Math.floor(box.left) - 4);
        }
        const bottom = Math.min(window.innerHeight, Math.floor(rect.bottom));
        const bounds =
            !covered && document.visibilityState === 'visible' && right > x && bottom > y
                ? { x, y, width: right - x, height: bottom - y }
                : null;
        const next = JSON.stringify(bounds);
        if (next !== previous) {
            previous = next;
            send(bounds);
        }

        // Resizing observers do not fire while a CSS transform moves a panel or overlay.
        const animated: Element[] = [...overlays, ...(floating ? [floating] : [])];
        for (let node: Element | null = host; node; node = node.parentElement) animated.push(node);
        if (
            animated.some(node =>
                node.getAnimations?.().some(animation => animation.playState === 'running' || animation.pending)
            )
        )
            schedule();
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
            'data-modal-overlay',
            'data-modal-clickout-layer',
            'data-toast',
            'data-browser-overlay',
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
