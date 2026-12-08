/** Node-only capture envelope, carried inside the original PNG so ownership and copies stay atomic. */
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { z } from 'zod';

import { browserAnnotationSchema, MAX_BROWSER_COMMENT_IMAGE_BYTES } from './browserAnnotations';

const MAX_PIXELS = 16_000_000;
const signature = Buffer.from('89504e470d0a1a0a', 'hex');
const schema = z
    .object({
        version: z.literal(1),
        page: browserAnnotationSchema.shape.page,
        viewport: browserAnnotationSchema.shape.viewport,
        target: browserAnnotationSchema.shape.target,
        scrollX: z.number().finite(),
        scrollY: z.number().finite(),
        layoutEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        zoom: z.number().finite().positive(),
        width: z.number().int().positive().max(8000),
        height: z.number().int().positive().max(8000),
    })
    .strict();
export type AnnotationEvidence = z.infer<typeof schema> & { pixels: Buffer };
function chunk(type: string, data: Buffer): Buffer {
    const body = Buffer.concat([Buffer.from(type), data]);
    const result = Buffer.alloc(data.length + 12);
    result.writeUInt32BE(data.length);
    body.copy(result, 4);
    result.writeUInt32BE(crc32(body), result.length - 4);
    return result;
}

/** All pixel buffers are RGBA, at scale factor one. */
export function evidencePng(evidence: AnnotationEvidence): Buffer {
    const { width, height, pixels } = evidence;
    if (width * height > MAX_PIXELS || pixels.length !== width * height * 4) throw new Error('Invalid evidence bitmap');
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 6;
    const rows = Buffer.alloc((width * 4 + 1) * height);
    for (let y = 0; y < height; y++) pixels.copy(rows, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
    return Buffer.concat([
        signature,
        chunk('IHDR', header),
        chunk('IDAT', deflateSync(rows)),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

export function attachAnnotationEvidence(png: Buffer, evidence: AnnotationEvidence): Buffer {
    const { pixels, ...metadata } = evidence;
    if (!schema.safeParse(metadata).success) return png;
    if (pixels.length !== metadata.width * metadata.height * 4 || metadata.width * metadata.height > MAX_PIXELS)
        return png;
    const json = Buffer.from(JSON.stringify(metadata));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(json.length);
    const result = Buffer.concat([
        png.subarray(0, -12),
        chunk('clOw', deflateSync(Buffer.concat([length, json, pixels]))),
        png.subarray(-12),
    ]);
    // Optional evidence must never make a previously acceptable original capture fail to upload.
    return result.length <= MAX_BROWSER_COMMENT_IMAGE_BYTES ? result : png;
}

export function readAnnotationEvidence(png: Buffer, maxPixelBytes = MAX_PIXELS * 4): AnnotationEvidence | undefined {
    try {
        if (png.length > MAX_BROWSER_COMMENT_IMAGE_BYTES || !png.subarray(0, 8).equals(signature)) return;
        if (png.length < 33 || png.readUInt32BE(8) !== 13 || png.toString('ascii', 12, 16) !== 'IHDR') return;
        const width = png.readUInt32BE(16),
            height = png.readUInt32BE(20);
        if (!width || !height || width * height > MAX_PIXELS || width * height * 4 > maxPixelBytes) return;
        // The clean RGBA envelope is only accepted with the standard non-interlaced PNG format we produce.
        if (png[24] !== 8 || ![2, 6].includes(png[25]!) || png[26] || png[27] || png[28]) return;
        let found: AnnotationEvidence | undefined;
        let hasData = false;
        for (let offset = 8; offset + 12 <= png.length; ) {
            const size = png.readUInt32BE(offset);
            const end = offset + size + 12;
            if (end > png.length) return;
            const type = png.toString('ascii', offset + 4, offset + 8);
            if (crc32(png.subarray(offset + 4, end - 4)) !== png.readUInt32BE(end - 4)) return;
            if (type === 'IDAT') hasData = true;
            else if (type !== 'IHDR' && type !== 'IEND' && type[0] === type[0]?.toUpperCase()) return;
            if (type === 'IHDR' && offset !== 8) return;
            if (type === 'clOw') {
                if (found) return;
                const raw = inflateSync(png.subarray(offset + 8, end - 4), {
                    maxOutputLength: width * height * 4 + 65536,
                });
                const length = raw.readUInt32BE(0);
                if (length > 65532 || length + 4 > raw.length) return;
                const parsed = schema.safeParse(JSON.parse(raw.toString('utf8', 4, length + 4)));
                if (!parsed.success) return;
                const metadata = parsed.data;
                if (
                    metadata.width * metadata.height > MAX_PIXELS ||
                    raw.length - length - 4 !== metadata.width * metadata.height * 4
                )
                    return;
                if (metadata.width !== png.readUInt32BE(16) || metadata.height !== png.readUInt32BE(20)) return;
                found = { ...metadata, pixels: raw.subarray(length + 4) };
            }
            if (type === 'IEND') return size === 0 && hasData && end === png.length ? found : undefined;
            offset = end;
        }
    } catch {
        /* Legacy, malformed or unsupported evidence stays separate */
    }
}

function rects(e: AnnotationEvidence) {
    return (e.target.kind === 'element' ? [e.target.rect] : e.target.rects).map(r => ({
        x: Math.max(0, Math.floor((r.x * e.width) / e.viewport.width)),
        y: Math.max(0, Math.floor((r.y * e.height) / e.viewport.height)),
        right: Math.min(e.width, Math.ceil(((r.x + r.width) * e.width) / e.viewport.width)),
        bottom: Math.min(e.height, Math.ceil(((r.y + r.height) * e.height) / e.viewport.height)),
    }));
}

/** Compare the union of both selections, in both historical images, never unselected animation. */
export function equivalentAnnotationEvidence(a: AnnotationEvidence, b: AnnotationEvidence): boolean {
    const state = ({ page, viewport, scrollX, scrollY, layoutEpoch, zoom, width, height }: AnnotationEvidence) =>
        JSON.stringify({
            page: { url: page.url, document: page.document, frame: page.frame },
            viewport,
            scrollX,
            scrollY,
            layoutEpoch,
            zoom,
            width,
            height,
        });
    if (state(a) !== state(b)) return false;
    for (const r of [...rects(a), ...rects(b)]) {
        if (r.right <= r.x || r.bottom <= r.y) return false;
        for (let y = r.y; y < r.bottom; y++) {
            const start = (y * a.width + r.x) * 4;
            const end = (y * a.width + r.right) * 4;
            if (!a.pixels.subarray(start, end).equals(b.pixels.subarray(start, end))) return false;
        }
    }
    return true;
}

/** Render a fresh marked image from the last compatible historical clean bitmap. */
export function groupedAnnotationPng(group: readonly { evidence: AnnotationEvidence; number: number }[]): Buffer {
    const first = group.at(-1)!.evidence;
    const pixels = Buffer.from(first.pixels);
    const digits = [
        '010111101101111',
        '010110010010111',
        '111001111100111',
        '111001111001111',
        '101101111001001',
        '111100111001111',
        '111100111101111',
        '111001010010010',
        '111101111101111',
    ];
    const paint = (x: number, y: number, white = false) => {
        if (x < 0 || y < 0 || x >= first.width || y >= first.height) return;
        const i = (y * first.width + x) * 4;
        pixels.set(white ? [255, 255, 255, 255] : [109, 106, 248, 255], i);
    };
    const labels: { x: number; y: number; number: number }[] = [];
    for (const { evidence, number } of group)
        for (const r of rects(evidence)) {
            for (let x = r.x; x < r.right; x++)
                for (let d = 0; d < 2; d++) {
                    paint(x, r.y + d);
                    paint(x, r.bottom - 1 - d);
                }
            for (let y = r.y; y < r.bottom; y++)
                for (let d = 0; d < 2; d++) {
                    paint(r.x + d, y);
                    paint(r.right - 1 - d, y);
                }
            const label = {
                x: Math.max(0, Math.min(first.width - 18, r.x)),
                y: Math.max(0, Math.min(first.height - 18, r.y - 18)),
                number,
            };
            // Ambiguous overlapping number badges are not merged.
            if (labels.some(p => p.number !== number && Math.abs(p.x - label.x) < 18 && Math.abs(p.y - label.y) < 18))
                throw new Error('Overlapping annotation labels');
            labels.push(label);
        }
    for (const { x, y, number } of labels) {
        if (!digits[number] || first.width < 18 || first.height < 18) throw new Error('Unsupported annotation label');
        for (let dy = 0; dy < 18; dy++)
            for (let dx = 0; dx < 18; dx++) {
                const gx = Math.floor((dx - 6) / 2),
                    gy = Math.floor((dy - 4) / 2);
                paint(x + dx, y + dy, gx >= 0 && gx < 3 && gy >= 0 && gy < 5 && digits[number]![gy * 3 + gx] === '1');
            }
    }
    return evidencePng({ ...first, pixels });
}
