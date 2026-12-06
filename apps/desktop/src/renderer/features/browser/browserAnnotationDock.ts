import type { BrowserAnnotationPosition } from '../../../shared/browserAnnotation';

/** Guest coordinates are CSS pixels; ratios map them into the fitted native page,
 * independently of page zoom or device pixel ratio. Keep the compact card inside the page. */
export function annotationComposerDock(
    area: { x: number; y: number; width: number; height: number } | undefined,
    anchor: BrowserAnnotationPosition | undefined,
    measuredHeight = 132
) {
    const gap = 8;
    const width = Math.min(320, Math.max(0, (area?.width ?? 336) - gap * 2));
    const maxHeight = Math.max(0, Math.min(132, (area?.height ?? 148) - gap * 2));
    const height = Math.min(maxHeight, measuredHeight);
    if (!area) return { width, left: gap, top: gap, maxHeight };
    const x = anchor ? (anchor.x / anchor.viewport.width) * area.width : area.width / 2;
    const y = anchor ? (anchor.y / anchor.viewport.height) * area.height : 0;
    const clamp = (value: number, max: number) => Math.max(gap, Math.min(value, max));
    const below = y + gap + height <= area.height - gap;
    const above = y - gap - height >= gap;
    const right = x + gap + width <= area.width - gap;
    const left = x - gap - width >= gap;
    // The point is the selection’s bottom-right edge: a right dock avoids covering it even if an above dock fits.
    const side = !below && (right || (!above && left));
    return {
        width,
        maxHeight,
        left: area.x + clamp(side ? (right ? x + gap : x - width - gap) : x - width / 2, area.width - width - gap),
        top:
            area.y +
            clamp(
                side
                    ? y - height / 2
                    : below
                      ? y + gap
                      : above
                        ? y - gap - height
                        : y < area.height / 2
                          ? area.height - height - gap
                          : gap,
                area.height - height - gap
            ),
    };
}
