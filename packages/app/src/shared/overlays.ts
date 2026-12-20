/**
 * A dialog that has taken the page over. React Aria draws a toast as a non-modal `alertdialog` too; `Toast` marks it `data-toast`, and it is left out: a toast
 * shows beside the page and takes nothing over, so a swipe or a key must still work while it is on the screen.
 */
export const ALERT_DIALOG = '[role="alertdialog"]:not([data-toast])';

/** What a swipe stands aside for: a dialog, a menu, or a `Modal` and its click-out layer. */
export const SWIPE_OVERLAYS = `[role="dialog"], ${ALERT_DIALOG}, [role="menu"], [data-modal-overlay], [data-modal-clickout-layer]`;
