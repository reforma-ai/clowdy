import { inflateSync } from 'node:zlib';
import * as m from '@clowdy/i18n/messages';
import { describe, expect, it } from 'vitest';

import {
    BADGE_TONES,
    badgeParts,
    encodePng,
    nativeActivityLabel,
    renderActivityBadge,
    renderActivityRowIcon,
    rowStatus,
    topActivityIndicators,
    topIslandIndicators,
} from './nativeActivityBadge';
import { BADGE_SPRITES } from './nativeActivitySprites';

const none = { working: 0, unread: 0, attention: 0, drafts: 0 };
const dark = 'dark' as const;
const pixel = (badge: NonNullable<ReturnType<typeof renderActivityBadge>>, x: number, y: number) => [
    ...badge.rgba.subarray((y * badge.width + x) * 4, (y * badge.width + x) * 4 + 4),
];

describe('native activity badge', () => {
    it('draws nothing when every count is zero, so the template logo stays', () => {
        expect(badgeParts(none)).toEqual([]);
        expect(renderActivityBadge(none, 2, dark)).toBeUndefined();
    });

    it('omits zero counters and keeps at most two in drafts/unread/attention/working order', () => {
        expect(topActivityIndicators({ working: 2, unread: 1, attention: 1, drafts: 3 })).toEqual([
            { kind: 'attention', count: 1 },
            { kind: 'working', count: 2 },
        ]);
        expect(topActivityIndicators({ working: 0, unread: 1, attention: 2, drafts: 3 })).toEqual([
            { kind: 'unread', count: 1 },
            { kind: 'attention', count: 2 },
        ]);
        expect(topIslandIndicators({ working: 0, unread: 1, attention: 0, drafts: 3 })).toEqual([
            { kind: 'unread', count: 1 },
        ]);
        expect(topIslandIndicators({ working: 0, unread: 0, attention: 0, drafts: 3 })).toEqual([]);
        const kinds = badgeParts({ working: 0, unread: 2, attention: 0, drafts: 1 }).map(part =>
            part.kind === 'dot' ? part.tone : part.kind
        );
        expect(kinds).toEqual(['mark', 'pen', 'digits', 'unread', 'digits']);
        const capped = badgeParts({ working: 3, unread: 2, attention: 1, drafts: 4 }).map(part =>
            part.kind === 'dot' ? part.tone : part.kind
        );
        expect(capped).toEqual(['mark', 'attention', 'digits', 'working', 'digits']);
    });

    it('lays the 2x image out exactly twice as large as the 1x one', () => {
        const counts = { working: 12, unread: 4, attention: 1, drafts: 2 };
        const small = renderActivityBadge(counts, 1, dark)!;
        const large = renderActivityBadge(counts, 2, dark)!;
        expect(small.height).toBe(22);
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

    it('draws no background: ink in the menu bar color, colored dots only when the appearance is known', () => {
        const counts = { working: 1, unread: 0, attention: 1, drafts: 0 };
        const opaque = (badge: NonNullable<ReturnType<typeof renderActivityBadge>>) => {
            const colors = new Set<string>();
            for (let index = 0; index < badge.width * badge.height; index++)
                if (badge.rgba[index * 4 + 3] === 255) colors.add(badge.rgba.subarray(index * 4, index * 4 + 4).join());
            return colors;
        };
        const onDark = renderActivityBadge(counts, 2, 'dark')!;
        // Nothing between the parts and around them: no capsule.
        expect(pixel(onDark, 0, 0)[3]).toBe(0);
        expect(pixel(onDark, onDark.width - 1, onDark.height / 2)[3]).toBe(0);
        expect(opaque(onDark)).toEqual(
            new Set(['255,255,255,255', [...BADGE_TONES.working, 255].join(), [...BADGE_TONES.attention, 255].join()])
        );
        // On a light bar the ink is the label color, 85% black, and waiting for you takes the light theme's purple.
        const onLight = renderActivityBadge({ working: 1, unread: 1, attention: 1, drafts: 0 }, 2, 'light')!;
        expect(opaque(onLight)).toEqual(new Set(['92,155,108,255', '109,106,248,255']));
        expect(opaque(renderActivityBadge({ working: 0, unread: 1, attention: 0, drafts: 0 }, 2, 'light')!)).toEqual(
            new Set(['217,164,65,255'])
        );
        const ink = Array.from({ length: onLight.width * onLight.height }, (_, index) =>
            onLight.rgba.subarray(index * 4, index * 4 + 4).join()
        );
        expect(ink).toContain('0,0,0,217');
    });

    it('draws a monochrome template with a shape per status when the appearance is unknown', () => {
        const shapes = (tone: 'working' | 'unread' | 'attention') => {
            const badge = renderActivityBadge({ ...none, [tone]: 1 }, 2, 'template')!;
            expect(badge.rgba.every((value, index) => index % 4 === 3 || value === 0)).toBe(true);
            // The status mark sits after the start padding, the mark and its gap, and is 8 points wide.
            const center = (1 + BADGE_SPRITES.markC[1].width + 7 + 4) * 2;
            return {
                middle: pixel(badge, center, badge.height / 2)[3],
                corner: pixel(badge, center - 5, badge.height / 2 - 5)[3],
                edge: pixel(badge, center - 6, badge.height / 2)[3],
            };
        };
        // Working: a filled dot. Unread: a ring with a clear middle. Waiting: a diamond whose box corners stay clear.
        expect(shapes('working')).toMatchObject({ middle: 255, edge: 255 });
        expect(shapes('unread')).toMatchObject({ middle: 0, edge: 255 });
        expect(shapes('attention')).toMatchObject({ middle: 255, corner: 0 });
        expect(shapes('working').corner).toBeGreaterThan(0);
    });

    it('keeps every sprite inside the image at both scales, with straight alpha', () => {
        const counts = { working: 100, unread: 99, attention: 88, drafts: 77 };
        for (const scale of [1, 2] as const) {
            const badge = renderActivityBadge(counts, scale, dark)!;
            expect(badge.rgba.length).toBe(badge.width * badge.height * 4);
            // No color is stored where the pixel is transparent.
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
            [
                m.main_count_working({ count: 2 }),
                m.main_count_attention({ count: 1 }),
                m.main_count_drafts({ count: 1 }),
            ].join(', ')
        );
        expect(nativeActivityLabel(none)).toBe(m.main_no_activity());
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
            expect(inked(padded, 0).some(i => i % padded.width < 8 * scale)).toBe(true);
            expect(inked(renderActivityRowIcon('working', true, true, scale), 12 * scale).length).toBeGreaterThan(0);
            // Without a draft the pen column stays empty, and the dot column never reaches into it.
            expect(inked(renderActivityRowIcon('attention', false, true, scale), 8 * scale)).toEqual([]);
        }
    });
});
