import type { BrowserBounds } from '../../bridge/browser';
import type { BrowserViewport } from '../../bridge/browserDevices';

/** What the window draws in the place of a native page it has hidden: the page as it was, at the size it had. */
export interface FrozenPage {
    image: string;
    area: Pick<BrowserBounds, 'width' | 'height'>;
    viewport?: BrowserViewport;
}

interface PageFreezerOptions {
    /** Tells the main process where the native page is, or that it is hidden. */
    send: (bounds: BrowserBounds | null) => void;
    /** A picture of the page that is on screen, or nothing. Missing in a shell that cannot make one: the page is hidden. */
    freeze: (() => Promise<FrozenPage | null>) | undefined;
    /** Draws the picture, or (with none) takes it away. */
    show: (page: FrozenPage | null) => void;
    /** Resolves once the picture that was just shown is on screen, so the native page can go without a blank in between. */
    painted?: (image: string) => Promise<void>;
}

/** The longest to wait for a picture to be on screen: the page goes after that even if the browser never said it was drawn. */
const PAINT_TIMEOUT_MS = 250;

/** The picture has to reach the screen before the page leaves it: two frames after it is decoded, so the window that shows it has painted. */
function afterPaint(image: string): Promise<void> {
    return new Promise(resolve => {
        let finished = false;
        const done = () => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        };
        const timer = setTimeout(done, PAINT_TIMEOUT_MS);
        const probe = new Image();
        probe.onload = done;
        probe.onerror = done;
        probe.src = image;
        // A picture that is decoded is drawn from its cache, so the element that shows it paints at once.
        if (typeof probe.decode === 'function') probe.decode().then(done, done);
    });
}

/**
 * Keeps the page visible while something the window draws is over it. A native view is always above the window's own layers, so while a menu, a tooltip or a dialog covers the
 * page it cannot stay as it is; this takes a picture of it first, draws that in the window (under the overlay), and only then lets the native view go. When the overlay is gone
 * the native view comes back and the picture is dropped. With no picture to be had the page is hidden, as it is for any other reason.
 */
export function createPageFreezer({ send, freeze, show, painted = afterPaint }: PageFreezerOptions) {
    // Each call outdates the one before: a picture that arrives after the overlay left is not shown.
    let generation = 0;
    // Whether the native page is on screen, as far as the main process was told.
    let shown = false;
    let frozen = false;
    let stopped = false;
    // Whether a picture is in the window right now: one that a later overlay outlived is still there, and has to go when no new one comes.
    let displayed = false;

    function draw(page: FrozenPage | null) {
        displayed = page !== null;
        show(page);
    }

    function clear() {
        if (displayed) draw(null);
    }

    function release(id: number) {
        frozen = false;
        if (!displayed) return;
        if (!shown) {
            clear();
            return;
        }
        // The native page is drawn again first; the picture goes a frame later, so the two never leave a gap.
        requestAnimationFrame(() => {
            if (!stopped && id === generation && !frozen) clear();
        });
    }

    return {
        /** Applies what the bounds watcher reports: the bounds, and whether the page is hidden only because an overlay covers it. */
        update(bounds: BrowserBounds | null, covered: boolean) {
            if (stopped) return;
            const id = ++generation;
            if (!covered) {
                shown = bounds !== null;
                send(bounds);
                release(id);
                return;
            }
            // Already drawn as a picture: it stays while the overlay does.
            if (frozen) return;
            // Nothing is on screen to take a picture of, or the shell cannot: the page stays hidden.
            if (!shown || !freeze) {
                shown = false;
                clear();
                send(null);
                return;
            }
            void freeze()
                .catch(() => null)
                .then(async page => {
                    if (stopped || id !== generation) return;
                    if (page) {
                        draw(page);
                        await painted(page.image);
                        if (stopped || id !== generation) return;
                        frozen = true;
                    } else clear();
                    shown = false;
                    send(null);
                });
        },
        stop() {
            stopped = true;
            generation++;
            draw(null);
        },
    };
}
