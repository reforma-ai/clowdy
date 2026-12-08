import { MAX_BROWSER_COMMENT_IMAGE_BYTES } from '@clowdy/protocol';
import { attachAnnotationEvidence } from '@clowdy/protocol/browserAnnotationEvidence';
import { nativeImage } from 'electron';

import type { BrowserAnnotation } from '@clowdy/protocol';
import type { AnnotationEvidence } from '@clowdy/protocol/browserAnnotationEvidence';
import type { NativeImage, WebContents } from 'electron';

type Viewport = BrowserAnnotation['viewport'];
type Rect = Extract<BrowserAnnotation['target'], { kind: 'element' }>['rect'];

/** The selection uses viewport CSS pixels; the captured bitmap can have a different scale on each axis. */
export function annotationImageRects(
    viewport: Viewport,
    target: BrowserAnnotation['target'],
    bitmap: Viewport
): Rect[] {
    if (
        ![viewport.width, viewport.height, bitmap.width, bitmap.height].every(n => Number.isFinite(n) && n > 0) ||
        !Number.isSafeInteger(bitmap.width) ||
        !Number.isSafeInteger(bitmap.height)
    )
        throw new Error('Invalid annotation viewport');
    const rects = target.kind === 'element' ? [target.rect] : target.rects;
    if (rects.length < 1 || rects.length > 32) throw new Error('Invalid annotation selection');
    const sx = bitmap.width / viewport.width;
    const sy = bitmap.height / viewport.height;
    return rects.flatMap(rect => {
        if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0)
            throw new Error('Invalid annotation selection');
        const x = Math.max(0, Math.floor(rect.x * sx));
        const y = Math.max(0, Math.floor(rect.y * sy));
        const right = Math.min(bitmap.width, Math.ceil((rect.x + rect.width) * sx));
        const bottom = Math.min(bitmap.height, Math.ceil((rect.y + rect.height) * sy));
        return right > x && bottom > y ? [{ x, y, width: right - x, height: bottom - y }] : [];
    });
}

/** Draw marks in main, not by asking the website to paint the evidence. */
export function markAnnotationImage(
    image: NativeImage,
    viewport: Viewport,
    target: BrowserAnnotation['target'],
    label?: number,
    color = '#6d6af8'
): NativeImage {
    const size = image.getSize(1);
    if (image.isEmpty() || size.width * size.height > 16_000_000) throw new Error('Annotation image is too large');
    const rects = annotationImageRects(viewport, target, size);
    if (!rects.length) throw new Error('The selected area is outside the viewport');
    const pixels = image.toBitmap({ scaleFactor: 1 });
    if (pixels.length !== size.width * size.height * 4) throw new Error('Invalid annotation image');
    // Electron's native bitmap is BGRA. Use an opaque accent with a dark outer edge for contrast.
    const [blue, green, red] = color === '#8c8afa' ? [250, 138, 140] : [248, 106, 109];
    function paint(x: number, y: number, accent: boolean) {
        const index = (y * size.width + x) * 4;
        pixels[index] = accent ? blue : 40;
        pixels[index + 1] = accent ? green : 40;
        pixels[index + 2] = accent ? red : 40;
        pixels[index + 3] = 255;
    }
    for (const rect of rects) {
        for (let x = rect.x; x < rect.x + rect.width; x++) {
            for (let offset = 0; offset < Math.min(3, rect.height); offset++) {
                paint(x, rect.y + offset, offset !== 0);
                paint(x, rect.y + rect.height - 1 - offset, offset !== 0);
            }
        }
        for (let y = rect.y; y < rect.y + rect.height; y++) {
            for (let offset = 0; offset < Math.min(3, rect.width); offset++) {
                paint(rect.x + offset, y, offset !== 0);
                paint(rect.x + rect.width - 1 - offset, y, offset !== 0);
            }
        }
    }
    // Draw a small numeric label in the trusted bitmap. The same comment number labels every selected region.
    const digits = [
        '010111101101111',
        '010110010010111',
        '111001111100111',
        '111001111001111',
        '101101111001001',
        '111100111001111',
        '111100111101111',
        '111001010010010',
        '111101111101111',
        '111101111001111',
    ];
    if (
        label !== undefined &&
        Number.isSafeInteger(label) &&
        label >= 1 &&
        label <= 9 &&
        size.width >= 18 &&
        size.height >= 18
    ) {
        const anchors = target.kind === 'regions' ? rects : rects.slice(0, 1);
        for (const rect of anchors) {
            const x = Math.max(0, Math.min(size.width - 18, rect.x));
            const y = Math.max(0, Math.min(size.height - 18, rect.y - 18));
            for (let dy = 0; dy < 18; dy++) {
                for (let dx = 0; dx < 18; dx++) {
                    paint(x + dx, y + dy, dx !== 0 && dy !== 0 && dx !== 17 && dy !== 17);
                    const gx = Math.floor((dx - 6) / 2);
                    const gy = Math.floor((dy - 4) / 2);
                    if (gx >= 0 && gx < 3 && gy >= 0 && gy < 5 && digits[label]?.[gy * 3 + gx] === '1') {
                        const index = ((y + dy) * size.width + x + dx) * 4;
                        pixels.fill(255, index, index + 4);
                    }
                }
            }
        }
    }
    return nativeImage.createFromBitmap(pixels, { ...size, scaleFactor: 1 });
}

/** The caller's check must reject a changed document, tab, visibility or selection before and after capture. */
export async function captureAnnotationImage(
    contents: WebContents,
    viewport: Viewport,
    target: BrowserAnnotation['target'],
    check: () => void,
    label?: number,
    color = '#6d6af8',
    evidence?: Omit<AnnotationEvidence, 'pixels' | 'width' | 'height'>
): Promise<Buffer> {
    check();
    const image = await contents.capturePage();
    check();
    const marked = markAnnotationImage(image, viewport, target, label, color);
    const png = marked.toPNG();
    if (png.length <= MAX_BROWSER_COMMENT_IMAGE_BYTES) {
        if (!evidence) return png;
        const pixels = image.toBitmap({ scaleFactor: 1 });
        // Electron uses BGRA; the portable envelope uses RGBA.
        for (let i = 0; i < pixels.length; i += 4) {
            const blue = pixels[i]!;
            pixels[i] = pixels[i + 2]!;
            pixels[i + 2] = blue;
        }
        return attachAnnotationEvidence(png, { ...evidence, ...image.getSize(1), pixels });
    }
    throw new Error('The marked screenshot is too large; try a smaller viewport');
}
