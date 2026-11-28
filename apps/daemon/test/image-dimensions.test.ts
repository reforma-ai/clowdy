import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import { prepareToolImages } from '../src/db/toolImages';

const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aNsAAAAASUVORK5CYII=',
    'base64'
);

test('image dimensions are checked at the storage boundary', () => {
    const large = Buffer.from(png);
    large.writeUInt32BE(9000, 16);
    expect(prepareToolImages([{ mimeType: 'image/png', data: png.toString('base64') }])?.length).toBe(1);
    expect(prepareToolImages([{ mimeType: 'image/png', data: large.toString('base64') }])).toBeUndefined();
});

test('headers with impossible pixel counts or missing dimensions are rejected', () => {
    const pixels = Buffer.from(png);
    pixels.writeUInt32BE(8192, 16);
    pixels.writeUInt32BE(8192, 20);
    const incomplete = png.subarray(0, 8);
    expect(prepareToolImages([{ mimeType: 'image/png', data: pixels.toString('base64') }])).toBeUndefined();
    expect(prepareToolImages([{ mimeType: 'image/png', data: incomplete.toString('base64') }])).toBeUndefined();
});

// These 2×2 fixtures were generated from the desktop icon using sips and cwebp.
test.each([
    [
        'JPEG',
        'tool-image-dimensions.jpg',
        'image/jpeg',
        (bytes: Buffer) => {
            const start = bytes.indexOf(Buffer.from([0xff, 0xc0]));
            if (start < 0) throw new Error('JPEG fixture has no baseline frame');
            bytes.writeUInt16BE(9000, start + 7);
        },
    ],
    ['GIF', 'tool-image-dimensions.gif', 'image/gif', (bytes: Buffer) => bytes.writeUInt16LE(9000, 6)],
    [
        'WebP extended',
        'tool-image-dimensions-vp8x.webp',
        'image/webp',
        (bytes: Buffer) => bytes.writeUIntLE(8999, 24, 3),
    ],
    [
        'WebP lossless',
        'tool-image-dimensions-vp8l.webp',
        'image/webp',
        (bytes: Buffer) => {
            const packed = bytes.readUInt32LE(21);
            bytes.writeUInt32LE(((packed & ~0x3fff) | 8999) >>> 0, 21);
        },
    ],
    ['WebP lossy', 'tool-image-dimensions-vp8.webp', 'image/webp', (bytes: Buffer) => bytes.writeUInt16LE(9000, 26)],
] as const)(
    '%s dimensions are accepted when valid and rejected when oversized',
    (_label, filename, mimeType, enlarge) => {
        const bytes = readFileSync(new URL(`./fixtures/${filename}`, import.meta.url));
        expect(prepareToolImages([{ mimeType, data: bytes.toString('base64') }])?.length).toBe(1);
        enlarge(bytes);
        expect(prepareToolImages([{ mimeType, data: bytes.toString('base64') }])).toBeUndefined();
    }
);
