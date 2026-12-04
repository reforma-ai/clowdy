import type { BrowserBounds } from '../shared/browser';

/** Convert renderer CSS pixels to native device-independent window coordinates. */
export function zoomBounds(bounds: BrowserBounds, zoom: number, width: number, height: number): BrowserBounds {
    const x = Math.min(width, Math.round(bounds.x * zoom));
    const y = Math.min(height, Math.round(bounds.y * zoom));
    const right = Math.min(width, Math.round((bounds.x + bounds.width) * zoom));
    const bottom = Math.min(height, Math.round((bounds.y + bounds.height) * zoom));
    return { x, y, width: right - x, height: bottom - y };
}
