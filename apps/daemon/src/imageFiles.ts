import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_TOOL_IMAGE_BYTES } from '@clowdy/protocol';

import { isBelow } from './fs/paths';
import { safeImageDimensions } from './imageDimensions';

import type { ToolImageData, ToolImageMime } from '@clowdy/protocol';
import type { ToolImageSource } from './db/toolImages';

const IMAGE_NAME = /\.(?:png|jpe?g|webp|gif)$/i;
const SVG_NAME = /\.svg$/i;

export type SafeImageMime = ToolImageMime | 'image/svg+xml';

function isSvgPayload(bytes: Buffer): boolean {
    const text = bytes.toString('utf8');
    let i = text.startsWith('\uFEFF') ? 1 : 0;

    while (i < text.length) {
        while (i < text.length && /\s/.test(text[i]!)) i++;
        if (text.startsWith('<!--', i)) {
            const end = text.indexOf('-->', i + 4);
            if (end < 0) return false;
            i = end + 3;
            continue;
        }
        if (text.startsWith('<?', i)) {
            const end = text.indexOf('?>', i + 2);
            if (end < 0) return false;
            i = end + 2;
            continue;
        }
        if (text.slice(i, i + 9).toLowerCase() === '<!doctype') {
            const end = text.indexOf('>', i + 9);
            if (end < 0) return false;
            i = end + 1;
            continue;
        }
        break;
    }

    return /^<svg(?=[\s/>])/i.test(text.slice(i, i + 5));
}

/** Names of the tools that generate images, as the app draws them (`isImageGenerationTool` in `packages/app/src/stream/toolView.ts`): the agents' own, and `image_generation` for the rest. */
export const isImageGenerationTool = (name: string): boolean =>
    ['imagegeneration', 'imagegen', 'imagegenimagegen'].includes(name.toLowerCase().replace(/[^a-z0-9]/g, ''));

/** The type of an image by its first bytes: a program can give a JPEG the name of a PNG. */
export function imageMimeOf(bytes: Buffer): ToolImageMime | undefined {
    if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
    if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
    if (['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('latin1'))) return 'image/gif';

    return bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP'
        ? 'image/webp'
        : undefined;
}

/** The ending of a file that holds an image of this type. */
export const imageExtension = (mime: ToolImageMime): string =>
    ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' })[mime];

/** Detect an unfinished file without decoding it. The caller has already checked its format and dimensions. */
export function hasImagePayload(bytes: Buffer, mime: ToolImageMime): boolean {
    switch (mime) {
        case 'image/png': {
            if (!bytes.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex'))) return false;
            let hasData = false;
            for (let offset = 8; offset < bytes.length - 12; ) {
                const length = bytes.readUInt32BE(offset);
                const next = offset + 12 + length;
                if (next > bytes.length - 12) return false;
                if (length > 0 && bytes.toString('ascii', offset + 4, offset + 8) === 'IDAT') hasData = true;
                offset = next;
            }
            return hasData;
        }
        case 'image/jpeg':
            return bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
        case 'image/gif':
            return bytes.at(-1) === 0x3b;
        case 'image/webp':
            return bytes.readUInt32LE(4) + 8 === bytes.length;
    }
}

/**
 * Reads an image from a path that is not to be trusted (a program reported it, or a model wrote it). It has to be a regular file that really lies below the folder `root`, of at most
 * `MAX_TOOL_IMAGE_BYTES`, whose bytes are an image; anything else is `undefined`.
 */
async function readImageBytes(path: string, root: string, options?: { allowSvg?: boolean }) {
    let handle: Awaited<ReturnType<typeof open>> | undefined;

    try {
        const [real, base] = await Promise.all([realpath(path), realpath(root)]);

        if (!isBelow(base, real)) return undefined;

        // The path is real now, so a link here was put in its place meanwhile; a pipe must not hold the read.
        handle = await open(real, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));

        const stat = await handle.stat({ bigint: true });

        if (!stat.isFile() || stat.size < 1n || stat.size > BigInt(MAX_TOOL_IMAGE_BYTES)) return undefined;

        // A writer can grow the file after stat. Read at most the observed size plus one byte.
        const size = Number(stat.size);
        const buffer = Buffer.allocUnsafe(size + 1);
        let offset = 0;
        while (offset < buffer.length) {
            const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
        }
        if (offset !== size) return undefined;
        const data = buffer.subarray(0, offset);
        const mimeType = imageMimeOf(data);

        if (mimeType) {
            if (!safeImageDimensions(data, mimeType)) return undefined;
            return {
                mimeType: mimeType as SafeImageMime,
                data,
                identity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`,
            };
        }

        if (options?.allowSvg && SVG_NAME.test(real) && isSvgPayload(data)) {
            return {
                mimeType: 'image/svg+xml' as const,
                data,
                identity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`,
            };
        }

        return undefined;
    } catch {
        return undefined;
    } finally {
        await handle?.close().catch(() => undefined);
    }
}

export async function readImageFile(path: string, root: string): Promise<ToolImageData | undefined> {
    const image = await readImageBytes(path, root);
    return image && image.mimeType !== 'image/svg+xml'
        ? { mimeType: image.mimeType, data: image.data.toString('base64') }
        : undefined;
}

/** Reads a raster or SVG image confined to `root`, for safe Markdown image display. */
export async function readSafeImage(
    path: string,
    root: string
): Promise<{ mimeType: SafeImageMime; data: Buffer } | undefined> {
    const image = await readImageBytes(path, root, { allowSvg: true });
    return image && { mimeType: image.mimeType, data: image.data };
}

/** Serve only the exact image the agent had access to when it shared this path. */
export async function readImageSource({
    path,
    root,
    digest,
    identity,
}: Omit<ToolImageSource, 'identity'> & { identity?: string }) {
    const image = await readImageBytes(path, root);
    if (!image || image.mimeType === 'image/svg+xml' || (identity !== undefined && image.identity !== identity))
        return undefined;
    if (createHash('sha256').update(image.data).digest('hex') !== digest) return undefined;
    return image as { mimeType: ToolImageMime; data: Buffer; identity: string };
}

/** The image files directly in `folder`, oldest first. Links are not files here. A folder that is not there has none. */
export async function imageFilesIn(folder: string): Promise<{ path: string; version: string }[]> {
    const names = await readdir(folder).catch(() => []);
    const files = await Promise.all(
        names
            .filter(name => IMAGE_NAME.test(name))
            .map(async name => {
                const path = join(folder, name);
                const stat = await lstat(path).catch(() => undefined);

                return stat?.isFile() ? [{ path, at: stat.mtimeMs, version: `${stat.size}:${stat.mtimeMs}` }] : [];
            })
    );

    return files
        .flat()
        .sort((a, b) => a.at - b.at || a.path.localeCompare(b.path))
        .map(({ path, version }) => ({ path, version }));
}
