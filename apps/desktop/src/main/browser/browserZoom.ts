/** Chrome's zoom steps, in percent: what Zoom in and Zoom out walk along. */
export const ZOOM_PERCENTS = [25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500] as const;

/** Chromium's zoom level is the power of 1.2 that the page's size is scaled by: 0 is 100%. */
const LEVEL_BASE = 1.2;

/** A zoom level as the percent the person reads, to the whole percent. */
export function zoomPercent(level: number): number {
    return Math.round(LEVEL_BASE ** level * 100);
}

/** The zoom level that shows a page at this percent. */
export function zoomLevel(percent: number): number {
    return Math.log(percent / 100) / Math.log(LEVEL_BASE);
}

/**
 * The step after `percent` along `ZOOM_PERCENTS`, in or out. A zoom that is between two steps (another window set it, or a site is zoomed in a way the list lacks)
 * goes to the nearest step on that side, and the ends of the list stay where they are.
 */
export function stepZoomPercent(percent: number, step: 'in' | 'out'): number {
    if (step === 'in')
        return ZOOM_PERCENTS.find(candidate => candidate > percent) ?? ZOOM_PERCENTS[ZOOM_PERCENTS.length - 1];

    return [...ZOOM_PERCENTS].reverse().find(candidate => candidate < percent) ?? ZOOM_PERCENTS[0];
}

/** What a key does to the zoom, held with Cmd (Ctrl): `+` (typed with Shift on most keyboards) or `=` zoom in, `-` zooms out and `0` goes back to 100%. */
export function zoomKeyStep(key: string, shift: boolean): 'in' | 'out' | 'reset' | undefined {
    if (key === '+' || (key === '=' && !shift)) return 'in';
    if (shift) return undefined;
    if (key === '-') return 'out';

    return key === '0' ? 'reset' : undefined;
}
