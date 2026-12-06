import { describe, expect, it } from 'vitest';

import { stepZoomPercent, ZOOM_PERCENTS, zoomLevel, zoomPercent } from './browserZoom';

describe('browser zoom', () => {
    it('reads zoom levels as whole percents and back', () => {
        expect(zoomPercent(0)).toBe(100);
        expect(zoomPercent(zoomLevel(33))).toBe(33);
        for (const percent of ZOOM_PERCENTS) expect(zoomPercent(zoomLevel(percent))).toBe(percent);
    });

    it('steps along Chrome’s zoom levels', () => {
        expect(stepZoomPercent(100, 'in')).toBe(110);
        expect(stepZoomPercent(100, 'out')).toBe(90);
        expect(stepZoomPercent(33, 'in')).toBe(50);
        expect(stepZoomPercent(33, 'out')).toBe(25);
        expect(stepZoomPercent(250, 'in')).toBe(300);
    });

    it('stays at the ends of the list', () => {
        expect(stepZoomPercent(500, 'in')).toBe(500);
        expect(stepZoomPercent(25, 'out')).toBe(25);
    });

    it('moves a zoom between two steps to the nearest one on that side', () => {
        expect(stepZoomPercent(105, 'in')).toBe(110);
        expect(stepZoomPercent(105, 'out')).toBe(100);
        expect(stepZoomPercent(600, 'out')).toBe(500);
    });
});
