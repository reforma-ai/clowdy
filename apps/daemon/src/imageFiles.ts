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

        const bytes = await handle.readFile();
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
