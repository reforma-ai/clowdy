import { describe, expect, it } from 'vitest';

import {
    contrastRatio,
    ensureContrast,
    hexToRgb,
    hsvToRgb,
    normalizeHex,
    oklchToHex,
    oklchToRgb,
    pickReadableForeground,
    rgbToHex,
    rgbToHsv,
    rgbToOklch,
} from './colorMath';

describe('colorMath', () => {
    it('normalizes 3- and 6-digit hex strings and rejects invalid inputs', () => {
        expect(normalizeHex('#d97348')).toBe('#d97348');
        expect(normalizeHex('D97348')).toBe('#d97348');
        expect(normalizeHex(' #f0a ')).toBe('#ff00aa');
        expect(normalizeHex('abc')).toBe('#aabbcc');
        expect(normalizeHex('#12345')).toBeNull();
        expect(normalizeHex('not-a-color')).toBeNull();
    });

    it('round-trips sRGB <-> OKLCH accurately for neutral and chromatic colors', () => {
        for (const hex of ['#f8f7f5', '#242526', '#d97348', '#4f83f3', '#5c9b6c', '#ffffff', '#000000']) {
            const rgb = hexToRgb(hex);
            const roundTripped = oklchToRgb(rgbToOklch(rgb));
            expect(Math.abs(roundTripped.r - rgb.r)).toBeLessThanOrEqual(1);
            expect(Math.abs(roundTripped.g - rgb.g)).toBeLessThanOrEqual(1);
            expect(Math.abs(roundTripped.b - rgb.b)).toBeLessThanOrEqual(1);
        }
    });

    it('clamps out-of-gamut OKLCH chroma back into valid sRGB hex', () => {
        const clamped = oklchToHex({ l: 0.9, c: 0.35, h: 145 });
        expect(clamped).toMatch(/^#[0-9a-f]{6}$/);
        const rgb = hexToRgb(clamped);
        expect(rgb.r).toBeGreaterThanOrEqual(0);
        expect(rgb.r).toBeLessThanOrEqual(255);
    });

    it('round-trips RGB <-> HSV cleanly', () => {
        for (const hex of ['#d97348', '#5e6ad2', '#3f8a5c', '#f8f7f5', '#111214']) {
            const rgb = hexToRgb(hex);
            const next = hsvToRgb(rgbToHsv(rgb));
            expect(Math.abs(next.r - rgb.r)).toBeLessThanOrEqual(2);
            expect(Math.abs(next.g - rgb.g)).toBeLessThanOrEqual(2);
            expect(Math.abs(next.b - rgb.b)).toBeLessThanOrEqual(2);
        }
    });

    it('picks dark foreground on bright accents and guarantees WCAG AA >= 4.5:1 even on midtones', () => {
        expect(pickReadableForeground('#f7e052')).toBe('#000000');
        expect(pickReadableForeground('#a8f0c6')).toBe('#000000');
        expect(pickReadableForeground('#5e6ad2')).toBe('#ffffff');
        expect(pickReadableForeground('#1b1c1d')).toBe('#ffffff');
        // Mid-gray #777777 misses 4.5:1 against white (4.48:1) so pure black (4.69:1) must win.
        const midFg = pickReadableForeground('#777777');
        expect(midFg).toBe('#000000');
        expect(contrastRatio(hexToRgb('#777777'), hexToRgb(midFg))).toBeGreaterThanOrEqual(4.5);
    });

    it('adjusts accent text lightness to meet WCAG AA contrast against both light and dark surfaces', () => {
        const brightYellow = rgbToOklch(hexToRgb('#f7e052'));
        const onLight = ensureContrast(brightYellow, '#f8f7f5', 4.5, true);
        expect(contrastRatio(hexToRgb(onLight), hexToRgb('#f8f7f5'))).toBeGreaterThanOrEqual(4.5);

        const deepIndigo = rgbToOklch(hexToRgb('#2d29f5'));
        const onDark = ensureContrast(deepIndigo, '#14151a', 4.5, false);
        expect(contrastRatio(hexToRgb(onDark), hexToRgb('#14151a'))).toBeGreaterThanOrEqual(4.5);
    });

    it('formats rgbToHex safely with clamping', () => {
        expect(rgbToHex({ r: 300, g: -5, b: 128.4 })).toBe('#ff0080');
    });
});
