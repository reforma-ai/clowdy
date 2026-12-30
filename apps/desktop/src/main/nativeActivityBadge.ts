import { crc32, deflateSync } from 'node:zlib';
import * as m from '@clowdy/i18n/messages';

import { BADGE_SPRITES } from './nativeActivitySprites';

import type { NativeActivitySnapshot } from '../shared/nativeActivity';

type Counts = NativeActivitySnapshot['counts'];
type Scale = 1 | 2;
type Rgb = readonly [number, number, number];
type Sprite = keyof typeof BADGE_SPRITES;

export type MenuBarAppearance = 'dark' | 'light';

/** No background: the mark, digits and pen take the menu bar's own ink (white on a dark bar, the label color's 85%
 * black on a light one) and only the status dots are colored, with the header's tokens for that appearance. */
const PALETTES = {
    dark: {
        ink: [0xff, 0xff, 0xff],
        inkAlpha: 1,
        tones: { working: [0x5c, 0x9b, 0x6c], unread: [0xd9, 0xa4, 0x41], attention: [0x8c, 0x8a, 0xfa] },
    },
    light: {
        ink: [0x00, 0x00, 0x00],
        inkAlpha: 0.85,
        tones: { working: [0x5c, 0x9b, 0x6c], unread: [0xd9, 0xa4, 0x41], attention: [0x6d, 0x6a, 0xf8] },
    },
} as const satisfies Record<
    MenuBarAppearance,
    { ink: Rgb; inkAlpha: number; tones: Record<'working' | 'unread' | 'attention', Rgb> }
>;
const BLACK: Rgb = [0, 0, 0];
/** The dark menu's tones also color the dropdown's row dots. */
export const BADGE_TONES = PALETTES.dark.tones;

/** Image height in points: the badge is centred in it, and it fits the shortest menu bar (22pt). */
export const BADGE_IMAGE_HEIGHT = 22;

/** Layout in points, kept whole so the 1x image lands on pixels. */
const PAD_START = 1;
const PAD_END = 1;
const MARK_GAP = 7;
const COUNTER_GAP = 8;
const DOT = 8;
const COUNTDOWN = 10;
const DOT_GAP = 4;
const PEN_GAP = 3;

const decoded = new Map<string, Uint8Array>();
function mask(name: Sprite, scale: Scale): { width: number; alpha: Uint8Array } {
    const sprite = BADGE_SPRITES[name][scale];
    const key = `${name}@${scale}`;
    let alpha = decoded.get(key);
    if (!alpha) {
        alpha = Uint8Array.from(Buffer.from(sprite.alpha, 'base64'));
        decoded.set(key, alpha);
    }
    return { width: sprite.width, alpha };
}

const digitsOf = (count: number): Sprite[] =>
    [...(count > 99 ? '99+' : String(count))].map(char => (char === '+' ? 'plus' : (char as Sprite)));

export type ActivityIndicatorKind = 'drafts' | 'unread' | 'attention' | 'working';
export interface ActivityIndicatorItem {
    kind: ActivityIndicatorKind;
    count: number;
}
/** Ordered from least to most important left-to-right so `working` (green) stays rightmost. */
export const ACTIVITY_INDICATOR_ORDER: readonly ActivityIndicatorKind[] = ['drafts', 'unread', 'attention', 'working'];

/** Picks at most `limit` highest-priority non-zero counters, preserving `drafts / unread / attention / working` order. */
export function topActivityIndicators(counts: Counts, limit = 2): ActivityIndicatorItem[] {
    if (!Number.isFinite(limit)) return [];
    const cap = Math.floor(limit);
    if (cap <= 0) return [];
    const active: ActivityIndicatorItem[] = [];
    for (const kind of ACTIVITY_INDICATOR_ORDER) {
        const count = counts[kind];
        if (count > 0) active.push({ kind, count });
    }
    return active.slice(-cap);
}

/** Picks up to `limit` island indicators, omitting drafts so unsent drafts never surface the notch or island. */
export function topIslandIndicators(counts: Counts, limit = 2): ActivityIndicatorItem[] {
    return topActivityIndicators({ ...counts, drafts: 0 }, limit);
}

type Tone = keyof typeof BADGE_TONES;
type Part = { kind: 'mark' } | { kind: 'dot'; tone: Tone } | { kind: 'pen' } | { kind: 'digits'; digits: Sprite[] };

/** Up to two highest-priority nonzero counters in `drafts / unread / attention / working` order; empty means plain logo. */
export function badgeParts(counts: Counts): Part[] {
    const items = topActivityIndicators(counts, 2);
    if (!items.length) return [];
    const counters = items.map<Part[]>(item =>
        item.kind === 'drafts'
            ? [{ kind: 'pen' }, { kind: 'digits', digits: digitsOf(item.count) }]
            : [
                  { kind: 'dot', tone: item.kind },
                  { kind: 'digits', digits: digitsOf(item.count) },
              ]
    );
    return [{ kind: 'mark' }, ...counters.flat()];
}

/** Width in points of each part and the gap after it. */
function measure(parts: Part[]): { x: number; part: Part }[] {
    const placed: { x: number; part: Part }[] = [];
    let x = PAD_START;
    parts.forEach((part, index) => {
        placed.push({ x, part });
        const next = parts[index + 1];
        x +=
            part.kind === 'mark'
                ? mask('markC', 1).width + MARK_GAP
                : part.kind === 'dot'
                  ? (part.tone === 'attention' ? COUNTDOWN : DOT) + DOT_GAP
                  : part.kind === 'pen'
                    ? mask('pen', 1).width + PEN_GAP
                    : part.digits.reduce<number>((width, digit) => width + mask(digit, 1).width, 0) +
                      (next ? COUNTER_GAP : 0);
    });
    placed.push({ x: x + PAD_END, part: { kind: 'mark' } });
    return placed;
}

export interface Bitmap {
    width: number;
    height: number;
    /** Straight-alpha RGBA. */
    rgba: Uint8Array;
}

const clamp = (value: number) => Math.min(1, Math.max(0, value));

/** Premultiplied floats while painting, straight 8-bit RGBA out. Coordinates are device pixels. */
class Raster {
    readonly pixels: Float32Array;
    constructor(
        readonly width: number,
        readonly height: number,
        readonly scale: Scale
    ) {
        this.pixels = new Float32Array(width * height * 4);
    }
    paint(x: number, y: number, [red, green, blue]: Rgb, alpha: number) {
        if (alpha <= 0 || x < 0 || y < 0 || x >= this.width || y >= this.height) return;
        const at = (y * this.width + x) * 4;
        const keep = 1 - alpha;
        const pixels = this.pixels;
        pixels[at] = (red / 255) * alpha + pixels[at] * keep;
        pixels[at + 1] = (green / 255) * alpha + pixels[at + 1] * keep;
        pixels[at + 2] = (blue / 255) * alpha + pixels[at + 2] * keep;
        pixels[at + 3] = alpha + pixels[at + 3] * keep;
    }
    /** A sprite column, centred vertically when the raster is shorter than the sprite. */
    stamp(name: Sprite, left: number, color: Rgb, opacity = 1) {
        const sprite = mask(name, this.scale);
        const rows = sprite.alpha.length / sprite.width;
        const top = Math.round((rows - this.height) / 2);
        for (let y = 0; y < this.height; y++)
            for (let x = 0; x < sprite.width; x++)
                this.paint(left + x, y, color, ((sprite.alpha[(y + top) * sprite.width + x] ?? 0) / 255) * opacity);
        return sprite.width;
    }
    /** A dot `size` points wide starting at `left`, vertically centred; with `ring`, only an outline `stroke` points wide. */
    dot(left: number, size: number, color: Rgb, ring = false, strokePoints = 1, share?: number) {
        const r = (size * this.scale) / 2;
        const centerX = left + r;
        const centerY = this.height / 2;
        const stroke = strokePoints * this.scale;
        for (let y = 0; y < this.height; y++)
            for (let x = Math.floor(left); x < Math.ceil(left + size * this.scale); x++) {
                const dx = x + 0.5 - centerX;
                const dy = y + 0.5 - centerY;
                const distance = Math.hypot(dx, dy) - r;
                const fill = clamp(0.5 - distance);
                const angle = (Math.atan2(dx, -dy) / (2 * Math.PI) + 1) % 1;
                const alpha = share !== undefined && angle > share ? 0.25 : 1;
                this.paint(x, y, color, alpha * (ring ? fill - clamp(0.5 - distance - stroke) : fill));
            }
    }
    /** A square on its corner, `size` points across, vertically centred. */
    diamond(left: number, size: number, color: Rgb) {
        const r = (size * this.scale) / 2;
        const centerX = left + r;
        const centerY = this.height / 2;
        for (let y = 0; y < this.height; y++)
            for (let x = Math.floor(left); x < Math.ceil(left + size * this.scale); x++) {
                // Distance to the edge of |dx| + |dy| <= r, measured across the edge.
                const distance = (Math.abs(x + 0.5 - centerX) + Math.abs(y + 0.5 - centerY) - r) / Math.SQRT2;
                this.paint(x, y, color, clamp(0.5 - distance));
            }
    }
    bitmap(): Bitmap {
        const { width, height, pixels } = this;
        const rgba = new Uint8Array(width * height * 4);
        for (let index = 0; index < width * height; index++) {
            const alpha = pixels[index * 4 + 3];
            if (alpha <= 0) continue;
            for (let channel = 0; channel < 3; channel++)
                rgba[index * 4 + channel] = Math.round((pixels[index * 4 + channel] / alpha) * 255);
            rgba[index * 4 + 3] = Math.round(alpha * 255);
        }
        return { width, height, rgba };
    }
}

/** `template`: the menu bar's appearance is unknown, so the image is all black alpha for macOS to tint, and the
 * statuses are told apart by shape instead of color: a filled dot working, a ring unread, a diamond waiting. */
export type BadgeLook = MenuBarAppearance | 'template';

/** The badge at one scale, or undefined when every count is zero. */
export function renderActivityBadge(
    counts: Counts,
    scale: Scale,
    look: BadgeLook,
    countdownShare?: number
): Bitmap | undefined {
    const parts = badgeParts(counts);
    if (!parts.length) return;
    const palette = look === 'template' ? undefined : PALETTES[look];
    const ink = palette?.ink ?? BLACK;
    const inkAlpha = palette?.inkAlpha ?? 1;
    const placed = measure(parts);
    const raster = new Raster(placed.pop()!.x * scale, BADGE_IMAGE_HEIGHT * scale, scale);

    for (const { x, part } of placed) {
        const left = x * scale;
        if (part.kind === 'mark') {
            raster.stamp('markC', left, ink, inkAlpha);
            raster.stamp('markDiamond', left, ink, inkAlpha);
        } else if (part.kind === 'pen') raster.stamp('pen', left, ink, inkAlpha);
        else if (part.kind === 'digits') {
            let offset = left;
            for (const digit of part.digits) offset += raster.stamp(digit, offset, ink, inkAlpha);
        } else if (part.tone === 'attention') {
            const tone = palette?.tones.attention ?? BLACK;
            if (countdownShare !== undefined) {
                raster.dot(left, COUNTDOWN, tone, true, 1, countdownShare);
                raster.dot(left + 3 * scale, 4, tone);
            } else if (palette) raster.dot(left + scale, DOT, tone);
            else raster.diamond(left + scale / 2, DOT + 1, BLACK);
        } else if (palette) raster.dot(left, DOT, palette.tones[part.tone]);
        else if (part.tone === 'working') raster.dot(left, DOT, BLACK);
        else raster.dot(left, DOT, BLACK, true, 1.5);
    }
    return raster.bitmap();
}

/** A plain 8-bit RGBA PNG; nativeImage takes PNG with an explicit scale factor. */
export function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
    const chunk = (type: string, data: Buffer) => {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(data.length);
        const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(crc32(body));
        return Buffer.concat([length, body, crc]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 6;
    const rows = Buffer.alloc((width * 4 + 1) * height);
    for (let y = 0; y < height; y++)
        Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(rows, y * (width * 4 + 1) + 1);
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', header),
        chunk('IDAT', deflateSync(rows)),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

/** Words for the tooltip and VoiceOver, since the badge itself is a picture. */
export function nativeActivityLabel(counts: Counts): string {
    return (
        [
            counts.working && m.main_count_working({ count: counts.working }),
            counts.unread && m.main_count_unread({ count: counts.unread }),
            counts.attention && m.main_count_attention({ count: counts.attention }),
            counts.drafts && m.main_count_drafts({ count: counts.drafts }),
        ]
            .filter(Boolean)
            .join(', ') || m.main_no_activity()
    );
}
