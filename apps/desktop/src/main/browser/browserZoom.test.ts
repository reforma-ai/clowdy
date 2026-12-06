import { describe, expect, it } from 'vitest';

import { stepZoomPercent, ZOOM_PERCENTS, zoomKeyStep, zoomLevel, zoomPercent } from './browserZoom';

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

describe('the zoom keys', () => {
    it('takes + and = to zoom in, - to zoom out and 0 to reset', () => {
        expect([zoomKeyStep('=', false), zoomKeyStep('+', true), zoomKeyStep('+', false)]).toEqual(['in', 'in', 'in']);
        expect(zoomKeyStep('-', false)).toBe('out');
        expect(zoomKeyStep('0', false)).toBe('reset');
    });

    it('leaves the keys with Shift that are not a plus, and every other key, to the page', () => {
        expect([zoomKeyStep('=', true), zoomKeyStep('-', true), zoomKeyStep('0', true)]).toEqual([
            undefined,
            undefined,
            undefined,
        ]);
        expect([zoomKeyStep('f', false), zoomKeyStep('1', false), zoomKeyStep('_', true)]).toEqual([
            undefined,
            undefined,
            undefined,
        ]);
    });
});
