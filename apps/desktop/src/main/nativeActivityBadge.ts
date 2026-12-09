import { crc32, deflateSync } from 'node:zlib';

import { BADGE_HEIGHT, BADGE_SPRITES } from './nativeActivitySprites';

import type { NativeActivityEntry, NativeActivitySnapshot } from '../shared/nativeActivity';

type Counts = NativeActivitySnapshot['counts'];
type Scale = 1 | 2;
type Rgb = readonly [number, number, number];
type Sprite = keyof typeof BADGE_SPRITES;

export type MenuBarAppearance = 'dark' | 'light';

/** The menu bar's own capsule, as macOS draws it behind a hovered or open status item: a light tint on a dark menu bar
 * and a dark one on a light bar, no edge. The ink is the menu bar's, the dots are the header's tokens for that
 * appearance, and the diamond is the icon's own orange. */
const PALETTES = {
    dark: {
        tint: [0xff, 0xff, 0xff],
        tintAlpha: 0.16,
        ink: [0xff, 0xff, 0xff],
        tones: { working: [0x5c, 0x9b, 0x6c], unread: [0xd9, 0xa4, 0x41], attention: [0x8c, 0x8a, 0xfa] },
    },
    light: {
        tint: [0x00, 0x00, 0x00],
        tintAlpha: 0.09,
        ink: [0x1d, 0x1d, 0x1f],
        tones: { working: [0x5c, 0x9b, 0x6c], unread: [0xd9, 0xa4, 0x41], attention: [0x6d, 0x6a, 0xf8] },
    },
    /** The menu bar's appearance is unknown (no addon, no status button found): a capsule that carries its own
     * contrast, dark enough for light ink on a light, dark or opaque menu bar alike. */
    unknown: {
        tint: [0x1b, 0x1c, 0x1d],
        tintAlpha: 0.74,
        ink: [0xff, 0xff, 0xff],
        tones: { working: [0x5c, 0x9b, 0x6c], unread: [0xd9, 0xa4, 0x41], attention: [0x8c, 0x8a, 0xfa] },
    },
} as const satisfies Record<
    MenuBarAppearance | 'unknown',
    { tint: Rgb; tintAlpha: number; ink: Rgb; tones: Record<'working' | 'unread' | 'attention', Rgb> }
>;
const DIAMOND: Rgb = [0xd9, 0x73, 0x48];
/** The dark menu's tones also color the dropdown's row dots. */
export const BADGE_TONES = PALETTES.dark.tones;

/** The system capsule's height on a 33pt menu bar, measured: 23.5pt. Shorter bars get a proportionally shorter one. */
export const badgeHeight = (menuBarHeight: number | undefined) =>
    Math.max(18, Math.min(BADGE_HEIGHT, Math.round((menuBarHeight || 24) * 0.72)));

/** Layout in points, kept whole so the 1x image lands on pixels. */
const PAD_START = 8;
const PAD_END = 9;
const MARK_GAP = 7;
const COUNTER_GAP = 8;
const DOT = 8;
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

type Tone = keyof typeof BADGE_TONES;
type Part = { kind: 'mark' } | { kind: 'dot'; tone: Tone } | { kind: 'pen' } | { kind: 'digits'; digits: Sprite[] };

/** Nonzero counters in the menu's order; an empty list means the plain template logo is shown instead. */
export function badgeParts(counts: Counts): Part[] {
    const counters: Part[][] = [];
    if (counts.working)
        counters.push([
            { kind: 'dot', tone: 'working' },
            { kind: 'digits', digits: digitsOf(counts.working) },
        ]);
    if (counts.unread)
        counters.push([
            { kind: 'dot', tone: 'unread' },
            { kind: 'digits', digits: digitsOf(counts.unread) },
        ]);
    if (counts.attention)
        counters.push([
            { kind: 'dot', tone: 'attention' },
            { kind: 'digits', digits: digitsOf(counts.attention) },
        ]);
    if (counts.drafts) counters.push([{ kind: 'pen' }, { kind: 'digits', digits: digitsOf(counts.drafts) }]);
    return counters.length ? [{ kind: 'mark' }, ...counters.flat()] : [];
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
                  ? DOT + DOT_GAP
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
    stamp(name: Sprite, left: number, color: Rgb) {
        const sprite = mask(name, this.scale);
        const rows = sprite.alpha.length / sprite.width;
        const top = Math.round((rows - this.height) / 2);
        for (let y = 0; y < this.height; y++)
            for (let x = 0; x < sprite.width; x++)
                this.paint(left + x, y, color, (sprite.alpha[(y + top) * sprite.width + x] ?? 0) / 255);
        return sprite.width;
    }
    /** A dot `size` points wide starting at `left`, vertically centred; with `ring`, only a one-point outline. */
    dot(left: number, size: number, color: Rgb, ring = false) {
        const r = (size * this.scale) / 2;
        const centerX = left + r;
        const centerY = this.height / 2;
        const stroke = this.scale;
        for (let y = 0; y < this.height; y++)
            for (let x = Math.floor(left); x < Math.ceil(left + size * this.scale); x++) {
                const distance = Math.hypot(x + 0.5 - centerX, y + 0.5 - centerY) - r;
                const fill = clamp(0.5 - distance);
                this.paint(x, y, color, ring ? fill - clamp(0.5 - distance - stroke) : fill);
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

export interface BadgeLook {
    appearance: MenuBarAppearance | 'unknown';
    /** Capsule height in points, from `badgeHeight`. */
    height: number;
    /** False while the system draws its own capsule behind the item (hover, open menu), so only one shows. An unknown
     * appearance always draws its capsule: without it the ink could match the bar. */
    capsule: boolean;
}

/** The badge at one scale, or undefined when every count is zero. */
export function renderActivityBadge(counts: Counts, scale: Scale, look: BadgeLook): Bitmap | undefined {
    const parts = badgeParts(counts);
    if (!parts.length) return;
    const palette = PALETTES[look.appearance];
    const placed = measure(parts);
    const raster = new Raster(placed.pop()!.x * scale, look.height * scale, scale);
    const { width, height } = raster;

    if (look.capsule || look.appearance === 'unknown') {
        const radius = height / 2;
        for (let y = 0; y < height; y++)
            for (let x = 0; x < width; x++) {
                const cx = Math.min(Math.max(x + 0.5, radius), width - radius);
                const distance = Math.hypot(x + 0.5 - cx, y + 0.5 - radius) - radius;
                raster.paint(x, y, palette.tint, clamp(0.5 - distance) * palette.tintAlpha);
            }
    }

    for (const { x, part } of placed) {
        const left = x * scale;
        if (part.kind === 'mark') {
            raster.stamp('markC', left, palette.ink);
            raster.stamp('markDiamond', left, DIAMOND);
        } else if (part.kind === 'pen') raster.stamp('pen', left, palette.ink);
        else if (part.kind === 'digits') {
            let offset = left;
            for (const digit of part.digits) offset += raster.stamp(digit, offset, palette.ink);
        } else raster.dot(left, DOT, palette.tones[part.tone]);
    }
    return raster.bitmap();
}

/** Row icons of the dropdown: the header row's dot and draft pen, in a menu that may be light or dark. */
const ROW_HEIGHT = 16;
const ROW_DOT = 8;
const ROW_PEN_AT = 12;
/** A mid gray that reads on light and dark menus alike; a template image cannot also carry the colored dot. */
const ROW_PEN: Rgb = [0x8e, 0x8e, 0x93];

export type RowStatus = 'working' | 'inside' | 'unread' | 'attention' | undefined;

/** One dot per row, picked as the header picks it: waiting for you, then agents working inside, then unread, then
 * working. A row with only a draft has no dot. */
export function rowStatus(entry: Pick<NativeActivityEntry, 'working' | 'unread' | 'attention' | 'context'>): RowStatus {
    if (entry.attention) return 'attention';
    if (entry.context) return 'inside';
    if (entry.unread) return 'unread';
    if (entry.working) return 'working';
}

/** A fixed-width icon so every title starts in the same column; `withPen` widens it for menus that list drafts. */
export function renderActivityRowIcon(status: RowStatus, draft: boolean, withPen: boolean, scale: Scale): Bitmap {
    const raster = new Raster(
        (withPen ? ROW_PEN_AT + mask('pen', 1).width : ROW_DOT) * scale,
        ROW_HEIGHT * scale,
        scale
    );
    if (status === 'inside') raster.dot(0, ROW_DOT, BADGE_TONES.working, true);
    else if (status) raster.dot(0, ROW_DOT, BADGE_TONES[status]);
    if (draft && withPen) raster.stamp('pen', ROW_PEN_AT * scale, ROW_PEN);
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
            counts.working && `${counts.working} working`,
            counts.unread && `${counts.unread} unread`,
            counts.attention && `${counts.attention} waiting for you`,
            counts.drafts && `${counts.drafts} ${counts.drafts === 1 ? 'draft' : 'drafts'}`,
        ]
            .filter(Boolean)
            .join(', ') || 'No activity'
    );
}
