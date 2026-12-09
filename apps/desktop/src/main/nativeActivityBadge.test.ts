import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import {
    BADGE_TONES,
    badgeParts,
    encodePng,
    nativeActivityLabel,
    renderActivityBadge,
    renderActivityRowIcon,
    rowStatus,
} from './nativeActivityBadge';

const none = { working: 0, unread: 0, attention: 0, drafts: 0 };
const pixel = (badge: NonNullable<ReturnType<typeof renderActivityBadge>>, x: number, y: number) => [
    ...badge.rgba.subarray((y * badge.width + x) * 4, (y * badge.width + x) * 4 + 4),
];

describe('native activity badge', () => {
    it('draws nothing when every count is zero, so the template logo stays', () => {
        expect(badgeParts(none)).toEqual([]);
        expect(renderActivityBadge(none, 2)).toBeUndefined();
    });

    it('omits zero counters and keeps the menu order', () => {
        const kinds = badgeParts({ working: 0, unread: 2, attention: 0, drafts: 1 }).map(part =>
            part.kind === 'dot' ? part.tone : part.kind
        );
        expect(kinds).toEqual(['mark', BADGE_TONES.unread, 'digits', 'pen', 'digits']);
    });

    it('lays the 2x image out exactly twice as large as the 1x one', () => {
        const counts = { working: 12, unread: 4, attention: 1, drafts: 2 };
        const small = renderActivityBadge(counts, 1)!;
        const large = renderActivityBadge(counts, 2)!;
        expect(small.height).toBe(18);
        expect([large.width, large.height]).toEqual([small.width * 2, small.height * 2]);
    });

    it('widens with the count and caps it at 99+', () => {
        const one = renderActivityBadge({ ...none, working: 1 }, 1)!.width;
        const many = renderActivityBadge({ ...none, working: 42 }, 1)!.width;
        expect(many).toBeGreaterThan(one);
        expect(renderActivityBadge({ ...none, working: 100 }, 1)!.width).toBe(
            renderActivityBadge({ ...none, working: 5000 }, 1)!.width
        );
    });

    it('paints the working dot in the header green inside an opaque-enough dark capsule', () => {
        const badge = renderActivityBadge({ ...none, working: 1 }, 2)!;
        // The first dot starts after the start padding, the mark and its gap; find it by its color in the middle row.
        const row = Array.from({ length: badge.width }, (_, x) => pixel(badge, x, badge.height / 2));
        expect(row).toContainEqual([...BADGE_TONES.working, 255]);
        const capsule = pixel(badge, badge.height / 2, 2);
        expect(capsule[3]).toBeGreaterThan(170);
        expect(Math.max(...capsule.slice(0, 3))).toBeLessThan(60);
        // Rounded ends: the corner stays clear.
        expect(pixel(badge, 0, 0)[3]).toBe(0);
    });

    it('keeps every sprite inside the capsule at both scales, with straight alpha', () => {
        const counts = { working: 100, unread: 99, attention: 88, drafts: 77 };
        for (const scale of [1, 2] as const) {
            const badge = renderActivityBadge(counts, scale)!;
            expect(badge.rgba.length).toBe(badge.width * badge.height * 4);
            // The ends are clear at the corners and no color is stored where the pixel is transparent.
            expect(pixel(badge, badge.width - 1, 0)[3]).toBe(0);
            for (let index = 0; index < badge.width * badge.height; index++)
                if (!badge.rgba[index * 4 + 3])
                    expect([...badge.rgba.subarray(index * 4, index * 4 + 3)]).toEqual([0, 0, 0]);
        }
    });

    it('encodes a PNG that round-trips its pixels', () => {
        const badge = renderActivityBadge({ ...none, attention: 3 }, 1)!;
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

    it('picks one row dot as the header does', () => {
        const row = { working: true, unread: true, attention: false, context: false };
        expect(rowStatus(row)).toBe('unread');
        expect(rowStatus({ ...row, attention: true })).toBe('attention');
        expect(rowStatus({ ...row, context: true })).toBe('inside');
        expect(rowStatus({ ...row, unread: false })).toBe('working');
        expect(rowStatus({ working: false, unread: false, attention: false, context: false })).toBeUndefined();
    });

    it('draws row icons of one width per menu, with a hollow ring for agents working inside', () => {
        const dot = renderActivityRowIcon('working', false, false, 2);
        const pen = renderActivityRowIcon(undefined, true, true, 2);
        expect([dot.width, dot.height]).toEqual([16, 32]);
        expect(renderActivityRowIcon('unread', false, true, 2).width).toBe(pen.width);
        const center = (icon: typeof dot) => [
            ...icon.rgba.subarray((16 * icon.width + 8) * 4, (16 * icon.width + 8) * 4 + 4),
        ];
        expect(center(dot)).toEqual([...BADGE_TONES.working, 255]);
        expect(center(renderActivityRowIcon('inside', false, false, 2))[3]).toBe(0);
        // The pen sits after the dot's column, and a row with no state leaves the dot column clear.
        expect(pen.rgba.some((value, index) => index % 4 === 3 && value > 0)).toBe(true);
        expect(center(pen)[3]).toBe(0);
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
