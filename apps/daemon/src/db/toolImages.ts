import { createHash } from 'node:crypto';
import { MAX_TOOL_IMAGE_BYTES, MAX_TOOL_IMAGES } from '@clowdy/protocol';

import { safeImageDimensions } from '../imageDimensions';

import type { Database } from 'bun:sqlite';
import type { ToolImageData, ToolImageMime, ToolImageRef } from '@clowdy/protocol';

interface ImageBytes extends ToolImageRef {
    bytes: Buffer;
}

export interface ToolImageSource {
    path: string;
    root: string;
    digest: string;
    identity: string;
}

/** What the images of one call that generates images may take together: every one of them as large as an image may be. */
export const MAX_GENERATED_IMAGE_BYTES = MAX_TOOL_IMAGES * MAX_TOOL_IMAGE_BYTES;

/** Validate at the storage boundary as well as at the provider boundary. `maxTotal` bounds the images together; one is never larger than `MAX_TOOL_IMAGE_BYTES`. */
export function prepareToolImages(images: ToolImageData[], maxTotal = MAX_TOOL_IMAGE_BYTES): ImageBytes[] | undefined {
    if (!Array.isArray(images) || images.length > MAX_TOOL_IMAGES) return undefined;
    let total = 0;
    const result: ImageBytes[] = [];
    for (const image of images) {
        if (!image || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(image.mimeType))
            return undefined;
        if (
            typeof image.data !== 'string' ||
            image.data.length > Math.ceil(MAX_TOOL_IMAGE_BYTES / 3) * 4 ||
            !image.data ||
            image.data.length % 4 !== 0 ||
            !/^[A-Za-z0-9+/]*={0,2}$/.test(image.data)
        )
            return undefined;
        const bytes = Buffer.from(image.data, 'base64');
        total += bytes.length;
        if (bytes.length > MAX_TOOL_IMAGE_BYTES || total > maxTotal || bytes.toString('base64') !== image.data)
            return undefined;
        const valid =
            image.mimeType === 'image/png'
                ? bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
                : image.mimeType === 'image/jpeg'
                  ? bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
                  : image.mimeType === 'image/gif'
                    ? ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))
                    : bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
                      bytes.subarray(8, 12).toString('ascii') === 'WEBP';
        if (!valid || !safeImageDimensions(bytes, image.mimeType)) return undefined;
        const id = createHash('sha256').update(image.mimeType).update(bytes).digest('hex');
        result.push({ id, mimeType: image.mimeType, bytes });
    }
    return result;
}

/** Replace a call's payloads in the same transaction as its item update. */
export function replaceToolImages(db: Database, itemId: string, images: ImageBytes[]): void {
    db.query('DELETE FROM tool_images WHERE item_id = ?').run(itemId);
    db.query('DELETE FROM tool_image_sources WHERE item_id = ?').run(itemId);
    const insert = db.query(
        'INSERT OR IGNORE INTO tool_images (item_id, image_id, mime_type, data) VALUES (?, ?, ?, ?)'
    );
    for (const image of images) insert.run(itemId, image.id, image.mimeType, image.bytes);
}

export function copyToolImages(db: Database, fromId: string, toId: string): void {
    db.query(
        'INSERT INTO tool_images (item_id, image_id, mime_type, data) SELECT ?, image_id, mime_type, data FROM tool_images WHERE item_id = ?'
    ).run(toId, fromId);
    db.query(`
        INSERT INTO tool_image_sources (item_id, image_id, path, root, digest, identity)
        SELECT ?, image_id, path, root, digest, identity FROM tool_image_sources WHERE item_id = ?
    `).run(toId, fromId);
}

export function insertToolImageSource(db: Database, itemId: string, imageId: string, source: ToolImageSource): void {
    db.query(`
        INSERT INTO tool_image_sources (item_id, image_id, path, root, digest, identity)
        VALUES (?, ?, ?, ?, ?, ?)
    `).run(itemId, imageId, source.path, source.root, source.digest, source.identity);
}

export function getToolImageSource(
    db: Database,
    runId: string,
    itemId: string,
    imageId: string
): ToolImageSource | null {
    return db
        .query(`
        SELECT i.path, i.root, i.digest, i.identity
        FROM tool_image_sources i JOIN stream_items s ON s.id = i.item_id
        WHERE s.run_id = ? AND i.item_id = ? AND i.image_id = ?
    `)
        .get(runId, itemId, imageId) as ToolImageSource | null;
}

export function getToolImage(
    db: Database,
    runId: string,
    itemId: string,
    imageId: string
): { mimeType: ToolImageMime; data: Uint8Array } | undefined {
    const row = db
        .query(
            'SELECT i.mime_type, i.data FROM tool_images i JOIN stream_items s ON s.id = i.item_id WHERE s.run_id = ? AND i.item_id = ? AND i.image_id = ?'
        )
        .get(runId, itemId, imageId) as { mime_type: ToolImageMime; data: Uint8Array } | null;
    return row ? { mimeType: row.mime_type, data: row.data } : undefined;
}
