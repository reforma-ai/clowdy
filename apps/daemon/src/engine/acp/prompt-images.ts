import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { MAX_ATTACHMENTS_PER_MESSAGE } from '@clowdy/protocol';

import { safeImageDimensions } from '../../imageDimensions';

import type { ToolImageMime } from '@clowdy/protocol';
import type { AgentFile } from '../../attachments/message';

type ImageContent = { type: 'image'; mimeType: ToolImageMime; data: string };
type TextContent = { type: 'text'; text: string };

const supported = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
// Image support does not advertise a size limit. Leave room for base64, JSON and prompt text under ACP's 32 MiB default frame limit.
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_IMAGE_TOTAL = 8 * 1024 * 1024;
const MAX_PROMPT_TEXT_BYTES = 4 * 1024 * 1024;

function hasSignature(bytes: Buffer, mime: ToolImageMime): boolean {
    if (mime === 'image/png') return bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    if (mime === 'image/jpeg') return bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
    if (mime === 'image/gif') return ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'));
    return bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP';
}

/** Load only bounded, validated image files; the original prompt retains their paths if loading fails. */
async function readImage(file: AgentFile): Promise<ImageContent | undefined> {
    if (
        !supported.has(file.mediaType) ||
        !Number.isSafeInteger(file.size) ||
        file.size < 1 ||
        file.size > MAX_IMAGE_BYTES
    )
        return undefined;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
        // A replaced upload must not turn a read into an indefinitely blocking pipe or follow a new symlink.
        handle = await open(file.path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size !== file.size || stat.size > MAX_IMAGE_BYTES) return undefined;
        const bytes = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < bytes.length) {
            const read = await handle.read(bytes, offset, bytes.length - offset, offset);
            if (!read.bytesRead) return undefined;
            offset += read.bytesRead;
        }
        const mime = file.mediaType as ToolImageMime;
        if (!hasSignature(bytes, mime) || !safeImageDimensions(bytes, mime, 8000)) return undefined;
        return { type: 'image', mimeType: mime, data: bytes.toString('base64') };
    } catch {
        return undefined;
    } finally {
        await handle?.close().catch(() => undefined);
    }
}

/** ACP v1 and v2 share content blocks; unknown capabilities leave the original text untouched. */
export async function promptImages(
    text: string,
    files: readonly AgentFile[],
    capable: boolean
): Promise<(TextContent | ImageContent)[]> {
    const content: (TextContent | ImageContent)[] = [{ type: 'text', text }];
    const annotations = files.filter(file => file.annotation);
    if (annotations.length && !capable) throw new Error('This provider cannot receive browser comment images');
    if (annotations.length && Buffer.byteLength(JSON.stringify(text)) > MAX_PROMPT_TEXT_BYTES)
        throw new Error('The message is too large to send browser comment images');
    if (!capable || Buffer.byteLength(JSON.stringify(text)) > MAX_PROMPT_TEXT_BYTES) return content;
    let total = 0;
    let count = 0;
    for (const file of [...annotations, ...files.filter(file => !file.annotation)]) {
        if (count >= MAX_ATTACHMENTS_PER_MESSAGE || total + file.size > MAX_IMAGE_TOTAL) {
            if (file.annotation) throw new Error('Browser comment images exceed the provider image limit');
            continue;
        }
        const image = await readImage(file);
        if (!image) {
            if (file.annotation) throw new Error('A browser comment image could not be read');
            continue;
        }
        total += file.size;
        count++;
        content.push({ type: 'text', text: `Attached image (attachment path: ${JSON.stringify(file.path)})` }, image);
    }
    return content;
}
