/**
 * Whether text is typed on a keyboard drawn on the screen: a phone or a tablet with no keyboard connected. Such a keyboard comes up over the page with the focus of a text field, has
 * no shortcuts, and its Enter is a new line. The browser does not say which one a device has, so it is worked out: a screen worked with a finger has a drawn one, until a key of a
 * real one is pressed, and again once a drawn one is seen to take its part of the page. What was found is kept for the next visit.
 */

// An iPad keeps a touchscreen when a trackpad becomes its primary pointer; also check `(pointer: coarse)` directly.
const ANY_TOUCH_QUERY = '(any-pointer: coarse)';
const PRIMARY_TOUCH_QUERY = '(pointer: coarse)';
const STORAGE_KEY = 'clowdy:hardware-keyboard';

/** The least a drawn keyboard takes from the height of the page, in px: more than the browser's own bars, and than the strip of buttons a tablet has over a real keyboard. */
const KEYBOARD_MIN_HEIGHT = 150;

const EDITABLE = 'input, textarea, [contenteditable]:not([contenteditable="false"])';

let hardware = false;

const isTouch = () =>
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    (window.matchMedia(ANY_TOUCH_QUERY).matches || window.matchMedia(PRIMARY_TOUCH_QUERY).matches);

/** Whether a text field that takes the focus now would bring a keyboard up on the screen. */
export function usesScreenKeyboard(): boolean {
    return !hardware && isTouch();
}

/**
 * Follows which keyboard is in use, and says it to the stylesheets as `data-screen-keyboard` on the page. Call once for the window, before the first screen is drawn; returns a
 * function that stops it.
 */
export function watchScreenKeyboard(win: Window = window): () => void {
    const page = win.document.documentElement;
    /** The tallest the page has been at each width: turning the device over is not a keyboard. */
    const tallest = new Map<number, number>();

    const show = () => page.toggleAttribute('data-screen-keyboard', usesScreenKeyboard());
    const set = (next: boolean) => {
        if (hardware === next) return;

        hardware = next;

        try {
            if (next) win.localStorage.setItem(STORAGE_KEY, 'true');
            else win.localStorage.removeItem(STORAGE_KEY);
        } catch {
            // What was found holds for this visit at least.
        }

        show();
    };
    const isDrawn = () => {
        const view = win.visualViewport;
        const scale = view?.scale ?? 1;
        const width = Math.round((view?.width ?? win.innerWidth) * scale);
        const height = (view?.height ?? win.innerHeight) * scale;
        const full = Math.max(tallest.get(width) ?? 0, height);

        tallest.set(width, full);

        return full - height > KEYBOARD_MIN_HEIGHT && Boolean(win.document.activeElement?.matches(EDITABLE));
    };
    const onResize = () => {
        if (isDrawn()) set(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
        // A key of a drawn keyboard has no place on a real one (`code`), or comes while the keyboard is in sight.
        const isReal = event.code !== '' && event.code !== 'Unidentified' && event.key !== 'Unidentified';

        if (!event.isTrusted || !isTouch()) return;

        // A floating iPad keyboard does not resize the viewport, but its keys still lack a physical code.
        if (event.code === '' && event.key !== 'Unidentified' && win.document.activeElement?.matches(EDITABLE))
            set(false);
        else if (isReal && !event.isComposing && !isDrawn()) set(true);
    };

    try {
        hardware = win.localStorage.getItem(STORAGE_KEY) === 'true';
    } catch {
        hardware = false;
    }

    isDrawn();
    show();

    // A tablet put on a stand with a trackpad, or taken off it.
    const anyPointer = win.matchMedia(ANY_TOUCH_QUERY);
    const primaryPointer = win.matchMedia(PRIMARY_TOUCH_QUERY);

    anyPointer.addEventListener('change', show);
    primaryPointer.addEventListener('change', show);

    const view: EventTarget = win.visualViewport ?? win;

    view.addEventListener('resize', onResize);
    win.addEventListener('keydown', onKeyDown, true);

    return () => {
        anyPointer.removeEventListener('change', show);
        primaryPointer.removeEventListener('change', show);
        view.removeEventListener('resize', onResize);
        win.removeEventListener('keydown', onKeyDown, true);
        page.removeAttribute('data-screen-keyboard');
        hardware = false;
    };
}
