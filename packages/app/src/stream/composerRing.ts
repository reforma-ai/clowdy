import styles from './ComposerSurface.module.css';

/** The time the ring takes for one turn around a card. */
const TURN_MS = 6000;
/** The ring turns in steps of this many degrees. Two steps differ by at most three levels of 255 at any pixel of the ring, in the light and the dark theme, so no step shows. */
const STEP_DEGREES = 5;
const STEPS = 360 / STEP_DEGREES;
const STEP_MS = TURN_MS / STEPS;
/** How soon to look again for a card while there is none. */
const WAIT_MS = 250;
/** The attribute that `ComposerSurface.module.css` reads the angle of the ring from. */
const ANGLE = 'data-ring-angle';
/** What the stylesheet asks of the browser before it draws the ring from the attribute (`@supports` in `ComposerSurface.module.css`). */
const READS_ANGLE = 'conic-gradient(from attr(data-ring-angle type(<angle>), 0deg), red, blue)';

/**
 * Turns the ring of every composer card, 12 times a second.
 *
 * A CSS animation of the angle ticks the page on every frame of the display (120 times a second on a fast one): the card is styled and painted
 * each time, and the process that draws the window is woken each time, for as long as the window is open. The browser cannot do this one on its own
 * thread, as the ring is a gradient cut by a mask. Here the card is touched only when the ring moves to its next step.
 * The stylesheet draws the ring from the attribute and keeps its own animation for a browser that cannot read an angle from one.
 */
export function startComposerRing(): () => void {
    // Without it the stylesheet keeps its own animation, and there is nothing to turn.
    if (!CSS.supports('background-image', READS_ANGLE)) return () => {};

    const cards = document.getElementsByClassName(styles.surface);
    let timer: number | undefined;
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const visible = new WeakMap<Element, boolean>();
    const observed = new Set<Element>();
    const intersection =
        typeof IntersectionObserver === 'undefined'
            ? undefined
            : new IntersectionObserver(entries => {
                  for (const entry of entries) visible.set(entry.target, entry.isIntersecting);
              });

    const turn = () => {
        let delay = WAIT_MS;

        // A hidden window draws nothing, so there is no ring to move.
        if (motion?.matches || document.visibilityState === 'hidden') return;

        for (const card of observed) {
            if (card.isConnected) continue;
            intersection?.unobserve(card);
            observed.delete(card);
        }

        if (cards.length > 0) {
            delay = STEP_MS;
            const angle = `${(Math.floor(performance.now() / STEP_MS) % STEPS) * STEP_DEGREES}deg`;

            for (const card of cards) {
                if (intersection && !observed.has(card)) {
                    observed.add(card);
                    intersection.observe(card);
                }
                if (intersection && visible.get(card) !== true) continue;
                // The box of a sub-agent, which nobody can write to, has a ring that stands still.
                if (card.hasAttribute('data-disabled')) card.removeAttribute(ANGLE);
                else if (card.getAttribute(ANGLE) !== angle) card.setAttribute(ANGLE, angle);
            }
        }

        timer = window.setTimeout(turn, delay === STEP_MS ? Math.ceil(STEP_MS - (performance.now() % STEP_MS)) : delay);
    };

    const resume = () => {
        window.clearTimeout(timer);
        turn();
    };
    document.addEventListener('visibilitychange', resume);
    motion?.addEventListener('change', resume);
    turn();

    return () => {
        window.clearTimeout(timer);
        intersection?.disconnect();
        document.removeEventListener('visibilitychange', resume);
        motion?.removeEventListener('change', resume);
    };
}
