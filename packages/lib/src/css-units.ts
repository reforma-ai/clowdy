/** A length of the design in px on this page, for code that lays out by numbers: a phone's root size is larger, and everything in `rem` is with it. */
export function remPixels(pixels: number): number {
    const root =
        typeof document === 'undefined' ? Number.NaN : parseFloat(getComputedStyle(document.documentElement).fontSize);

    return Number.isFinite(root) && root > 0 ? (pixels * root) / 16 : pixels;
}
