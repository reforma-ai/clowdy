/** How far a finger moves (px) before it counts as a scroll and not as a tap. */
const SLOP = 8;
/** xterm reads the old `wheelDeltaY`, which a made event has with the wrong sign, and scrolls 50px for 120 of it. */
const WHEEL_DELTA_PER_PX = 120 / 50;

/**
 * Scrolls `node` with one finger, for content that knows only the wheel (a terminal, a page streamed as a picture): a drag up or down is given to it as wheel events where the
 * finger is. A drag to the side is left to the swipe of the shell.
 */
export function attachTouchWheel(node: HTMLElement): () => void {
    let last: { x: number; y: number } | null = null;
    let scrolling = false;

    const start = (event: TouchEvent) => {
        const [touch] = event.touches;

        scrolling = false;
        last = event.touches.length === 1 && touch ? { x: touch.clientX, y: touch.clientY } : null;
    };
    const move = (event: TouchEvent) => {
        const [touch] = event.touches;
        if (!last || !touch) return;

        const dx = touch.clientX - last.x;
        const dy = touch.clientY - last.y;

        if (!scrolling) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP) return;
            if (Math.abs(dx) >= Math.abs(dy)) {
                last = null;
                return;
            }
            scrolling = true;
        }

        last = { x: touch.clientX, y: touch.clientY };
        if (event.cancelable) event.preventDefault();

        const wheel: WheelEventInit & { wheelDeltaY: number } = {
            deltaY: -dy,
            wheelDeltaY: Math.round(dy * WHEEL_DELTA_PER_PX),
            clientX: touch.clientX,
            clientY: touch.clientY,
            bubbles: true,
            cancelable: true,
        };
        event.target?.dispatchEvent(new WheelEvent('wheel', wheel));
    };
    const end = () => {
        last = null;
    };

    node.addEventListener('touchstart', start, { passive: true });
    node.addEventListener('touchmove', move, { passive: false });
    node.addEventListener('touchend', end);
    node.addEventListener('touchcancel', end);

    return () => {
        node.removeEventListener('touchstart', start);
        node.removeEventListener('touchmove', move);
        node.removeEventListener('touchend', end);
        node.removeEventListener('touchcancel', end);
    };
}
