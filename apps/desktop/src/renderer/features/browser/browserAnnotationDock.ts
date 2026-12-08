import type { BrowserAnnotationPosition } from '../../../shared/browserAnnotation';

/** Guest coordinates are CSS pixels; ratios map them into the fitted native page,
 * independently of page zoom or device pixel ratio. Keep the compact card inside the page. */
export function annotationComposerDock(
    area: { x: number; y: number; width: number; height: number } | undefined,
    anchor: BrowserAnnotationPosition | undefined,
    measuredHeight = 132,
    preferredWidth = 320,
    joinPin = false
) {
    const gap = 8;
    const maxWidth = Math.min(preferredWidth, Math.max(0, (area?.width ?? 336) - gap * 2));
    let width = maxWidth;
    const maxHeight = Math.max(0, Math.min(132, (area?.height ?? 148) - gap * 2));
    const height = Math.min(maxHeight, measuredHeight);
    if (!area) return { width, left: gap, top: gap, maxHeight };
    const x = anchor ? (anchor.x / anchor.viewport.width) * area.width : area.width / 2;
    const y = anchor ? (anchor.y / anchor.viewport.height) * area.height : 0;
    const clamp = (value: number, max: number) => Math.max(gap, Math.min(value, max));
    // The annotation pin is a droplet rooted at its bottom-left hotspot.
    // Align the composer to the pin's centre and flip to the left near the viewport edge.
    const pinSize = 24;
    const pinGap = joinPin ? -8 : gap;
    const rightRoom = area.width - gap - x - pinSize - pinGap;
    const leftRoom = x - gap - pinGap;
    const side = Math.max(rightRoom, leftRoom) >= Math.min(maxWidth, 220);
    const right = rightRoom >= maxWidth || (leftRoom < maxWidth && rightRoom >= leftRoom);
    if (side) width = Math.min(maxWidth, right ? rightRoom : leftRoom);
    const above = y - pinSize - gap - height >= gap;
    return {
        width,
        maxHeight,
        left:
            area.x +
            clamp(side ? (right ? x + pinSize + pinGap : x - width - pinGap) : x - width / 2, area.width - width - gap),
        top:
            area.y +
            clamp(
                side ? y - pinSize / 2 - height / 2 : above ? y - pinSize - gap - height : y + gap,
                area.height - height - gap
            ),
    };
}
