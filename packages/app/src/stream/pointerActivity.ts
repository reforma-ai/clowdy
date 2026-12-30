/** Minimum pointer travel in CSS pixels before pointer motion counts as active presence rather than a layout reflow under a stationary cursor. */
export const POINTER_ACTIVITY_THRESHOLD_PX = 4;

export interface PointerPoint {
    x: number;
    y: number;
}

const MODIFIER_KEYS = new Set(['Alt', 'CapsLock', 'Control', 'Meta', 'Shift']);

/**
 * Checks whether a pointermove event represents real user motion past `POINTER_ACTIVITY_THRESHOLD_PX`,
 * recording the first observed point so synthetic moves over a stationary cursor do not fire.
 */
export function hasPointerMoved(
    event: { clientX: number; clientY: number; movementX?: number; movementY?: number },
    anchor: PointerPoint | null
): { moved: boolean; anchor: PointerPoint } {
    const point: PointerPoint = { x: event.clientX, y: event.clientY };
    if (!anchor) {
        const delta = Math.hypot(event.movementX ?? 0, event.movementY ?? 0);
        return { moved: delta >= POINTER_ACTIVITY_THRESHOLD_PX, anchor: point };
    }
    return {
        moved: Math.hypot(point.x - anchor.x, point.y - anchor.y) >= POINTER_ACTIVITY_THRESHOLD_PX,
        anchor,
    };
}

/**
 * Ignores bare modifier presses and OS/app shortcuts (such as Cmd+Tab or Cmd+H when leaving the window)
 * so switching away from the app does not look like activity inside the chat.
 */
export function isActivityKey(event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean }): boolean {
    if (event.metaKey || event.ctrlKey || event.altKey) return false;
    return !MODIFIER_KEYS.has(event.key);
}
