/**
 * Normalize wheel event delta based on deltaMode
 *
 * @param e
 * @param winWidth
 * @param winHeight
 * @returns
 */
export function normalizeWheelDelta(
    e: { deltaX: number; deltaY: number; deltaMode?: number; shiftKey?: boolean },
    winWidth: number = window.innerWidth,
    winHeight: number = window.innerHeight
) {
    const factorY = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? winHeight : 1;
    const factorX = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? winWidth : 1;

    let dx = e.deltaX * factorX;
    let dy = e.deltaY * factorY;

    // Shift-scroll: if deltaX is 0 and shift is pressed, convert vertical scroll to horizontal
    if (e.shiftKey && dx === 0) {
        dx = dy;
        dy = 0;
    }

    return { dx, dy };
}
