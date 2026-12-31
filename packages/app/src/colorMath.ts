export interface Rgb {
    /** 0..255 */
    r: number;
    /** 0..255 */
    g: number;
    /** 0..255 */
    b: number;
}

export interface Hsv {
    /** 0..360 */
    h: number;
    /** 0..1 */
    s: number;
    /** 0..1 */
    v: number;
}

export interface Oklch {
    /** 0..1 */
    l: number;
    /** 0..~0.4 */
    c: number;
    /** 0..360 */
    h: number;
}

export function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

/** Parses a 3- or 6-digit hex color (with or without `#`) into canonical lowercase `#rrggbb`. */
export function normalizeHex(input: string): string | null {
    const trimmed = input.trim().replace(/^#/, '');

    if (/^[0-9a-fA-F]{3}$/.test(trimmed)) {
        const expanded = trimmed
            .split('')
            .map(ch => ch + ch)
            .join('');
        return `#${expanded.toLowerCase()}`;
    }

    if (/^[0-9a-fA-F]{6}$/.test(trimmed)) {
        return `#${trimmed.toLowerCase()}`;
    }

    return null;
}

export function hexToRgb(hex: string): Rgb {
    const normalized = normalizeHex(hex) ?? '#000000';
    const int = Number.parseInt(normalized.slice(1), 16);

    return {
        r: (int >> 16) & 255,
        g: (int >> 8) & 255,
        b: int & 255,
    };
}

export function rgbToHex({ r, g, b }: Rgb): string {
    const toByte = (v: number) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0');

    return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

export function rgbaString({ r, g, b }: Rgb, alpha: number): string {
    const a = Math.round(clamp(alpha, 0, 1) * 1000) / 1000;

    return `rgba(${clamp(Math.round(r), 0, 255)}, ${clamp(Math.round(g), 0, 255)}, ${clamp(Math.round(b), 0, 255)}, ${a})`;
}

export function rgbToHsv({ r, g, b }: Rgb): Hsv {
    const rn = r / 255;
    const gn = g / 255;
    const bn = b / 255;
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const delta = max - min;

    let h = 0;
    if (delta > 0) {
        if (max === rn) {
            h = 60 * (((gn - bn) / delta) % 6);
        } else if (max === gn) {
            h = 60 * ((bn - rn) / delta + 2);
        } else {
            h = 60 * ((rn - gn) / delta + 4);
        }
    }
    if (h < 0) h += 360;

    const s = max === 0 ? 0 : delta / max;

    return { h, s, v: max };
}

export function hsvToRgb({ h, s, v }: Hsv): Rgb {
    const hn = ((h % 360) + 360) % 360;
    const sn = clamp(s, 0, 1);
    const vn = clamp(v, 0, 1);
    const c = vn * sn;
    const x = c * (1 - Math.abs(((hn / 60) % 2) - 1));
    const m = vn - c;

    let rn = 0;
    let gn = 0;
    let bn = 0;
    if (hn < 60) {
        [rn, gn, bn] = [c, x, 0];
    } else if (hn < 120) {
        [rn, gn, bn] = [x, c, 0];
    } else if (hn < 180) {
        [rn, gn, bn] = [0, c, x];
    } else if (hn < 240) {
        [rn, gn, bn] = [0, x, c];
    } else if (hn < 300) {
        [rn, gn, bn] = [x, 0, c];
    } else {
        [rn, gn, bn] = [c, 0, x];
    }

    return {
        r: Math.round((rn + m) * 255),
        g: Math.round((gn + m) * 255),
        b: Math.round((bn + m) * 255),
    };
}

function srgbToLinear(channel: number): number {
    const c = channel / 255;

    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(linear: number): number {
    const c = clamp(linear, 0, 1);

    return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
}

function oklabToLinearRgb(L: number, a: number, b: number): [number, number, number] {
    const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = L - 0.0894841775 * a - 1.291485548 * b;

    const l = l_ * l_ * l_;
    const m = m_ * m_ * m_;
    const s = s_ * s_ * s_;

    return [
        +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ];
}

function isInSrgbGamut([r, g, b]: [number, number, number]): boolean {
    const eps = 1e-4;

    return r >= -eps && r <= 1 + eps && g >= -eps && g <= 1 + eps && b >= -eps && b <= 1 + eps;
}

export function rgbToOklch({ r, g, b }: Rgb): Oklch {
    const lr = srgbToLinear(r);
    const lg = srgbToLinear(g);
    const lb = srgbToLinear(b);

    const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
    const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
    const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);

    const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
    const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
    const bLab = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;

    const C = Math.hypot(a, bLab);
    const rawH = (Math.atan2(bLab, a) * 180) / Math.PI;
    const H = C < 1e-5 ? 0 : (rawH + 360) % 360;

    return { l: clamp(L, 0, 1), c: C, h: H };
}

/** Converts OKLCH to sRGB, clamping chroma by binary search so hue and lightness stay intact inside the sRGB gamut. */
export function oklchToRgb({ l, c, h }: Oklch): Rgb {
    const L = clamp(l, 0, 1);
    const C = Math.max(0, c);
    const rad = (h * Math.PI) / 180;
    const cosH = Math.cos(rad);
    const sinH = Math.sin(rad);

    let linear = oklabToLinearRgb(L, C * cosH, C * sinH);
    if (!isInSrgbGamut(linear)) {
        let low = 0;
        let high = C;
        for (let i = 0; i < 16; i++) {
            const mid = (low + high) / 2;
            const probe = oklabToLinearRgb(L, mid * cosH, mid * sinH);
            if (isInSrgbGamut(probe)) {
                low = mid;
                linear = probe;
            } else {
                high = mid;
            }
        }
    }

    return {
        r: Math.round(linearToSrgb(linear[0]) * 255),
        g: Math.round(linearToSrgb(linear[1]) * 255),
        b: Math.round(linearToSrgb(linear[2]) * 255),
    };
}

export function oklchToHex(color: Oklch): string {
    return rgbToHex(oklchToRgb(color));
}

export function relativeLuminance({ r, g, b }: Rgb): number {
    return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

export function contrastRatio(a: Rgb, b: Rgb): number {
    const lumA = relativeLuminance(a);
    const lumB = relativeLuminance(b);
    const lighter = Math.max(lumA, lumB);
    const darker = Math.min(lumA, lumB);

    return (lighter + 0.05) / (darker + 0.05);
}

/** Alpha-composites `fg` at `alpha` (0..1) over opaque `bg`. */
export function compositeOver(fg: Rgb, alpha: number, bg: Rgb): Rgb {
    const a = clamp(alpha, 0, 1);

    return {
        r: Math.round(fg.r * a + bg.r * (1 - a)),
        g: Math.round(fg.g * a + bg.g * (1 - a)),
        b: Math.round(fg.b * a + bg.b * (1 - a)),
    };
}

/** Picks pure white or pure black for text on a solid filled surface, guaranteeing >= 4.58:1 WCAG AA contrast. */
export function pickReadableForeground(backgroundHex: string): '#ffffff' | '#000000' {
    const bg = hexToRgb(backgroundHex);
    const whiteContrast = contrastRatio(bg, { r: 255, g: 255, b: 255 });
    const blackContrast = contrastRatio(bg, { r: 0, g: 0, b: 0 });

    return whiteContrast >= blackContrast ? '#ffffff' : '#000000';
}

/** Adjusts OKLCH lightness until the color meets `minRatio` contrast against `againstHex`, keeping its hue. */
export function ensureContrast(color: Oklch, againstHex: string, minRatio: number, preferDarker: boolean): string {
    const against = hexToRgb(againstHex);
    const initial = oklchToRgb(color);

    if (contrastRatio(initial, against) >= minRatio) {
        return rgbToHex(initial);
    }

    const direction = preferDarker ? -1 : 1;
    let bestHex = rgbToHex(initial);
    let bestRatio = contrastRatio(initial, against);

    for (let step = 1; step <= 40; step++) {
        const nextL = clamp(color.l + direction * step * 0.025, 0.05, 0.98);
        const rgb = oklchToRgb({ l: nextL, c: color.c, h: color.h });
        const ratio = contrastRatio(rgb, against);
        if (ratio > bestRatio) {
            bestRatio = ratio;
            bestHex = rgbToHex(rgb);
        }
        if (ratio >= minRatio) {
            return bestHex;
        }
    }

    return bestHex;
}
