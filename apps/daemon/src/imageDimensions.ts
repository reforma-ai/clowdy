import type { ToolImageMime } from '@clowdy/protocol';

const MAX_SIDE = 8192;
const MAX_PIXELS = 40_000_000;

function exifSwapsAxes(segment: Buffer): boolean {
    if (segment.length < 14 || segment.toString('binary', 0, 6) !== 'Exif\0\0') return false;
    const tiff = segment.subarray(6);
    const byteOrder = tiff.toString('ascii', 0, 2);
    if (byteOrder !== 'II' && byteOrder !== 'MM') return false;
    const littleEndian = byteOrder === 'II';
    const short = (offset: number) => (littleEndian ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset));
    const long = (offset: number) => (littleEndian ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset));

    const directory = long(4);
    if (short(2) !== 42 || directory < 8 || directory + 2 > tiff.length) return false;
    const count = short(directory);
    const first = directory + 2;
    if (first + count * 12 > tiff.length) return false;
    for (let offset = first; offset < first + count * 12; offset += 12) {
        if (short(offset) !== 0x0112 || short(offset + 2) !== 3 || long(offset + 4) !== 1) continue;
        const orientation = short(offset + 8);
        return orientation >= 5 && orientation <= 8;
    }
    return false;
}

/** Read dimensions before asking the renderer to decode untrusted image data. */
export function readImageDimensions(bytes: Uint8Array, mime: ToolImageMime, maxSide = MAX_SIDE) {
    const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let width = 0;
    let height = 0;
    if (mime === 'image/png') {
        if (b.length < 24 || b.toString('ascii', 12, 16) !== 'IHDR') return undefined;
        width = b.readUInt32BE(16);
        height = b.readUInt32BE(20);
    } else if (mime === 'image/gif') {
        if (b.length < 10) return undefined;
        width = b.readUInt16LE(6);
        height = b.readUInt16LE(8);
    } else if (mime === 'image/jpeg') {
        let offset = 2;
        let swapsAxes = false;
        while (offset + 4 <= b.length) {
            if (b[offset] !== 0xff) return undefined;
            while (offset < b.length && b[offset] === 0xff) offset++;
            if (offset >= b.length) return undefined;
            const marker = b[offset++];
            if (marker === 0xd9 || marker === 0xda) break;
            if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
            if (offset + 2 > b.length) return undefined;
            const length = b.readUInt16BE(offset);
            if (length < 2 || offset + length > b.length) return undefined;
            if (marker === 0xe1) swapsAxes ||= exifSwapsAxes(b.subarray(offset + 2, offset + length));
            if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
                if (length < 7) return undefined;
                height = b.readUInt16BE(offset + 3);
                width = b.readUInt16BE(offset + 5);
                if (swapsAxes) [width, height] = [height, width];
                break;
            }
            offset += length;
        }
    } else {
        if (b.length < 25) return undefined;
        const tag = b.toString('ascii', 12, 16);
        if (tag === 'VP8X') {
            if (b.length < 30) return undefined;
            width = 1 + b.readUIntLE(24, 3);
            height = 1 + b.readUIntLE(27, 3);
        } else if (tag === 'VP8L') {
            if (b[20] !== 0x2f || b.length < 25) return undefined;
            const bits = b.readUInt32LE(21);
            width = (bits & 0x3fff) + 1;
            height = ((bits >>> 14) & 0x3fff) + 1;
        } else if (tag === 'VP8 ') {
            if (b.length < 30 || b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return undefined;
            width = b.readUInt16LE(26) & 0x3fff;
            height = b.readUInt16LE(28) & 0x3fff;
        }
    }
    if (width <= 0 || height <= 0 || width > maxSide || height > maxSide || width * height > MAX_PIXELS) {
        return undefined;
    }

    return { width, height };
}

export function safeImageDimensions(bytes: Uint8Array, mime: ToolImageMime, maxSide = MAX_SIDE): boolean {
    return readImageDimensions(bytes, mime, maxSide) !== undefined;
}
