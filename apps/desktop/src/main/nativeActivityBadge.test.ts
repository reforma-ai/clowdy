import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import {
    BADGE_TONES,
    badgeHeight,
    badgeParts,
    encodePng,
    nativeActivityLabel,
    renderActivityBadge,
    renderActivityRowIcon,
    rowStatus,
} from './nativeActivityBadge';

const none = { working: 0, unread: 0, attention: 0, drafts: 0 };
const dark = { appearance: 'dark', height: 24, capsule: true } as const;
const light = { ...dark, appearance: 'light' } as const;
const pixel = (badge: NonNullable<ReturnType<typeof renderActivityBadge>>, x: number, y: number) => [
    ...badge.rgba.subarray((y * badge.width + x) * 4, (y * badge.width + x) * 4 + 4),
];

describe('native activity badge', () => {
    it('draws nothing when every count is zero, so the template logo stays', () => {
        expect(badgeParts(none)).toEqual([]);
        expect(renderActivityBadge(none, 2, dark)).toBeUndefined();
    });

    it('omits zero counters and keeps the menu order', () => {
        const kinds = badgeParts({ working: 0, unread: 2, attention: 0, drafts: 1 }).map(part =>
            part.kind === 'dot' ? part.tone : part.kind
        );
        expect(kinds).toEqual(['mark', 'unread', 'digits', 'pen', 'digits']);
    });

    it('lays the 2x image out exactly twice as large as the 1x one', () => {
        const counts = { working: 12, unread: 4, attention: 1, drafts: 2 };
        const small = renderActivityBadge(counts, 1, dark)!;
        const large = renderActivityBadge(counts, 2, dark)!;
        expect(small.height).toBe(24);
        expect([large.width, large.height]).toEqual([small.width * 2, small.height * 2]);
    });

    it('widens with the count and caps it at 99+', () => {
        const one = renderActivityBadge({ ...none, working: 1 }, 1, dark)!.width;
        const many = renderActivityBadge({ ...none, working: 42 }, 1, dark)!.width;
        expect(many).toBeGreaterThan(one);
        expect(renderActivityBadge({ ...none, working: 100 }, 1, dark)!.width).toBe(
            renderActivityBadge({ ...none, working: 5000 }, 1, dark)!.width
        );
    });

    it('tints like the system capsule: light on a dark menu bar, dark on a light one, none while it shows its own', () => {
        const counts = { ...none, working: 1 };
        const middleRow = (badge: NonNullable<ReturnType<typeof renderActivityBadge>>) =>
            Array.from({ length: badge.width }, (_, x) => pixel(badge, x, badge.height / 2));
        const onDark = renderActivityBadge(counts, 2, dark)!;
        expect(middleRow(onDark)).toContainEqual([...BADGE_TONES.working, 255]);
        // Inside the capsule between the end and the mark: a translucent white, as macOS draws it.
        expect(pixel(onDark, onDark.height / 2, 3)).toEqual([255, 255, 255, Math.round(0.16 * 255)]);
        const onLight = renderActivityBadge(counts, 2, light)!;
        expect(pixel(onLight, onLight.height / 2, 3)).toEqual([0, 0, 0, Math.round(0.09 * 255)]);
        // The light bar's ink is dark, so the mark is legible there.
        expect(middleRow(onLight).some(([r, g, b, a]) => a === 255 && r < 40 && g < 40 && b < 40)).toBe(true);
        // Rounded ends: the corner stays clear.
        expect(pixel(onDark, 0, 0)[3]).toBe(0);
        // Unknown appearance: a dark capsule with white ink that reads on any bar, never dropped.
        const unknown = renderActivityBadge(counts, 2, { appearance: 'unknown', height: 24, capsule: false })!;
        expect(pixel(unknown, unknown.height / 2, 3)).toEqual([0x1b, 0x1c, 0x1d, Math.round(0.74 * 255)]);
        expect(middleRow(unknown).some(([r, g, b, a]) => a === 255 && r === 255 && g === 255 && b === 255)).toBe(true);
        const bare = renderActivityBadge(counts, 2, { ...dark, capsule: false })!;
        expect(bare.width).toBe(onDark.width);
        expect(pixel(bare, bare.height / 2, 3)[3]).toBe(0);
    });

    it('sizes the capsule like the system one for the menu bar it is in', () => {
        expect(badgeHeight(33)).toBe(24);
        expect(badgeHeight(24)).toBe(18);
        expect(badgeHeight(undefined)).toBe(18);
        expect(badgeHeight(0)).toBe(18);
        expect(renderActivityBadge({ ...none, drafts: 1 }, 1, { ...dark, height: 18 })!.height).toBe(18);
    });

    it('keeps every sprite inside the capsule at both scales, with straight alpha', () => {
        const counts = { working: 100, unread: 99, attention: 88, drafts: 77 };
        for (const scale of [1, 2] as const) {
            const badge = renderActivityBadge(counts, scale, dark)!;
            expect(badge.rgba.length).toBe(badge.width * badge.height * 4);
            // The ends are clear at the corners and no color is stored where the pixel is transparent.
            expect(pixel(badge, badge.width - 1, 0)[3]).toBe(0);
            for (let index = 0; index < badge.width * badge.height; index++)
                if (!badge.rgba[index * 4 + 3])
                    expect([...badge.rgba.subarray(index * 4, index * 4 + 3)]).toEqual([0, 0, 0]);
        }
    });

    it('encodes a PNG that round-trips its pixels', () => {
        const badge = renderActivityBadge({ ...none, attention: 3 }, 1, dark)!;
        const png = encodePng(badge.width, badge.height, badge.rgba);
        expect([...png.subarray(1, 4)].map(byte => String.fromCharCode(byte)).join('')).toBe('PNG');
        expect(png.readUInt32BE(16)).toBe(badge.width);
        expect(png.readUInt32BE(20)).toBe(badge.height);
        const dataLength = png.readUInt32BE(33);
        const rows = inflateSync(png.subarray(41, 41 + dataLength));
        const stride = badge.width * 4 + 1;
        const y = badge.height / 2;
        expect([...rows.subarray(y * stride + 1, y * stride + 1 + badge.width * 4)]).toEqual([
            ...badge.rgba.subarray(y * badge.width * 4, (y + 1) * badge.width * 4),
        ]);
    });

    it('says the counts in words for the tooltip', () => {
        expect(nativeActivityLabel({ working: 2, unread: 0, attention: 1, drafts: 1 })).toBe(
            '2 working, 1 waiting for you, 1 draft'
        );
        expect(nativeActivityLabel(none)).toBe('No activity');
    });

    it('picks one row dot in the header order', () => {
        const flags = { working: true, unread: true, attention: true, context: true };
        expect(rowStatus(flags)).toBe('attention');
        expect(rowStatus({ ...flags, attention: false })).toBe('inside');
        expect(rowStatus({ ...flags, attention: false, context: false })).toBe('unread');
        expect(rowStatus({ ...flags, attention: false, context: false, unread: false })).toBe('working');
        expect(rowStatus({ working: false, unread: false, attention: false, context: false })).toBeUndefined();
    });

    it('draws row icons of one width per menu, with a ring for work inside and the pen cropped whole', () => {
        for (const scale of [1, 2] as const) {
            const plain = renderActivityRowIcon('working', false, false, scale);
            const widths = new Set(
                [undefined, 'unread', 'inside'].map(
                    status => renderActivityRowIcon(status as never, false, false, scale).width
                )
            );
            expect([...widths]).toEqual([plain.width]);
            expect(plain.height).toBe(16 * scale);
            const middle = plain.height / 2;
            const at = (icon: typeof plain, x: number, y: number) => [
                ...icon.rgba.subarray((y * icon.width + x) * 4, (y * icon.width + x) * 4 + 4),
            ];
            expect(at(plain, plain.width / 2, middle)).toEqual([...BADGE_TONES.working, 255]);
            const ring = renderActivityRowIcon('inside', false, false, scale);
            expect(at(ring, ring.width / 2, middle)[3]).toBe(0);
            expect(at(ring, scale, middle)[3]).toBeGreaterThan(0);
            const padded = renderActivityRowIcon(undefined, true, true, scale);
            expect(padded.width).toBeGreaterThan(plain.width);
            const inked = (icon: typeof plain, from: number) =>
                Array.from({ length: icon.width * icon.height }, (_, i) => i).filter(
                    i => i % icon.width >= from && icon.rgba[i * 4 + 3] > 0
                );
            expect(inked(padded, 8 * scale).length).toBeGreaterThan(0);
            // Without a draft the pen column stays empty, and the dot column never reaches into it.
            expect(inked(renderActivityRowIcon('attention', false, true, scale), 8 * scale)).toEqual([]);
        }
    });
});
