import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ nativeImage: {} }));

import { annotationImageRects } from './browserAnnotationImage';

describe('annotation image coordinates', () => {
    it('maps CSS viewport geometry to a fitted bitmap and clips partially visible targets', () => {
        expect(
            annotationImageRects(
                { width: 400, height: 200 },
                { kind: 'element', rect: { x: -20, y: 100, width: 100, height: 200 } },
                { width: 200, height: 100 }
            )
        ).toEqual([{ x: 0, y: 50, width: 40, height: 50 }]);
    });

    it('preserves multiple regions and rounds outward on a retina capture', () => {
        expect(
            annotationImageRects(
                { width: 100, height: 100 },
                {
                    kind: 'regions',
                    rects: [
                        { x: 0.2, y: 0.2, width: 5, height: 5 },
                        { x: 99, y: 99, width: 5, height: 5 },
                    ],
                },
                { width: 200, height: 300 }
            )
        ).toEqual([
            { x: 0, y: 0, width: 11, height: 16 },
            { x: 198, y: 297, width: 2, height: 3 },
        ]);
    });

    it('does not manufacture a marker for a fully invisible region', () => {
        expect(
            annotationImageRects(
                { width: 100, height: 100 },
                { kind: 'regions', rects: [{ x: 110, y: 0, width: 10, height: 10 }] },
                { width: 200, height: 200 }
            )
        ).toEqual([]);
    });

    it('refuses nonfinite or nonpositive bounds', () => {
        expect(() =>
            annotationImageRects(
                { width: 100, height: 100 },
                { kind: 'element', rect: { x: NaN, y: 0, width: 1, height: 1 } },
                { width: 200, height: 200 }
            )
        ).toThrow('Invalid annotation selection');
    });
});
