import { safeImageDimensions } from '../../imageDimensions';

import type { ToolImageData } from '@clowdy/protocol';

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGES = 4;
const failure = 'Some image results could not be displayed';

const record = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

function imageOf(value: Record<string, unknown>): ToolImageData | undefined {
    const { data, mimeType } = value;
    if (
        typeof data !== 'string' ||
        data.length === 0 ||
        data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 ||
        data.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(data)
    )
        return undefined;
    if (mimeType !== 'image/png' && mimeType !== 'image/jpeg' && mimeType !== 'image/gif' && mimeType !== 'image/webp')
        return undefined;
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > MAX_IMAGE_BYTES || bytes.toString('base64') !== data) return undefined;
    const valid =
        mimeType === 'image/png'
            ? bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
            : mimeType === 'image/jpeg'
              ? bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
              : mimeType === 'image/gif'
                ? ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))
                : bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
                  bytes.subarray(8, 12).toString('ascii') === 'WEBP';
    return valid && safeImageDimensions(bytes, mimeType) ? { mimeType, data } : undefined;
}

/** Normalize ACP image blocks before retaining a v2 call; URI metadata is never used. */
export function boundImageContent<T>(content: T[]): { content: T[]; images: ToolImageData[]; imageError?: string } {
    const images: ToolImageData[] = [];
    let total = 0;
    let rejected = false;
    let marked = false;
    const bounded = content.flatMap(item => {
        if (!record(item) || item.type !== 'content' || !record(item.content) || item.content.type !== 'image')
            return [item];
        const image = imageOf(item.content);
        const size = image ? Buffer.byteLength(image.data, 'base64') : 0;
        if (!image || images.length >= MAX_IMAGES || total + size > MAX_IMAGE_BYTES) {
            rejected = true;
            if (marked) return [];
            marked = true;
            return [{ type: 'content', content: { type: 'image', data: '', mimeType: '' } } as T];
        }
        images.push(image);
        total += size;
        return [{ type: 'content', content: { type: 'image', mimeType: image.mimeType, data: image.data } } as T];
    });
    return { content: bounded, images, imageError: rejected ? failure : undefined };
}
