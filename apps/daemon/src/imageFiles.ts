import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_TOOL_IMAGE_BYTES } from '@clowdy/protocol';

import { prepareToolImages } from './db/toolImages';
import { isBelow } from './fs/paths';

import type { ToolImageData, ToolImageMime } from '@clowdy/protocol';

const IMAGE_NAME = /\.(?:png|jpe?g|webp|gif)$/i;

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
export async function readImageFile(path: string, root: string): Promise<ToolImageData | undefined> {
    let handle: Awaited<ReturnType<typeof open>> | undefined;

    try {
        const [real, base] = await Promise.all([realpath(path), realpath(root)]);

        if (!isBelow(base, real)) return undefined;

        // The path is real now, so a link here was put in its place meanwhile; a pipe must not hold the read.
        handle = await open(real, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));

        const stat = await handle.stat();

        if (!stat.isFile() || stat.size < 1 || stat.size > MAX_TOOL_IMAGE_BYTES) return undefined;

        // A writer can grow the file after stat. Read at most the observed size plus one byte.
        const buffer = Buffer.allocUnsafe(stat.size + 1);
        let offset = 0;
        while (offset < buffer.length) {
            const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
        }
        if (offset !== stat.size) return undefined;
        const bytes = buffer.subarray(0, offset);
        const mimeType = imageMimeOf(bytes);

        if (!mimeType) return undefined;

        const image = { mimeType, data: bytes.toString('base64') };

        return prepareToolImages([image]) ? image : undefined;
    } catch {
        return undefined;
    } finally {
        await handle?.close().catch(() => undefined);
    }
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
