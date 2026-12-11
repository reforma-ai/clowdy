import { createHmac, timingSafeEqual } from 'node:crypto';
import { MAX_ATTACHMENTS_PER_MESSAGE } from '@clowdy/protocol';

import { prepareToolImages } from '../db/toolImages';
import { safeImageDimensions } from '../imageDimensions';

import type { ToolImageData } from '@clowdy/protocol';
import type { AgentFile } from '../attachments/message';

const FILES = Symbol('tool-result-files');
const IMAGES = Symbol('tool-result-images');
const MAX_RESULT_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_RESULT_IMAGES_TOTAL = 8 * 1024 * 1024;

/** Associate files without changing the tool's JSON result or exposing paths as new fields. */
export function withResultFiles<T extends object>(result: T, files: AgentFile[]): T {
    Object.defineProperty(result, FILES, { value: files });
    return result;
}

export function resultFiles(result: unknown): AgentFile[] {
    if (typeof result !== 'object' || result === null) return [];
    return (result as { [FILES]?: AgentFile[] })[FILES] ?? [];
}

/** Attach validated captures without embedding them in the tool's JSON text or using temporary files. */
export function withResultImages<T extends object>(result: T, images: readonly ToolImageData[]): T {
    const validated: ToolImageData[] = [];
    let total = 0;
    for (const image of images) {
        const item = prepareToolImages([image])?.[0];
        if (
            !item ||
            item.bytes.length > MAX_RESULT_IMAGE_BYTES ||
            !safeImageDimensions(item.bytes, item.mimeType, 8000)
        )
            throw new Error('Invalid or oversized tool result image');
        total += item.bytes.length;
        if (validated.length >= MAX_ATTACHMENTS_PER_MESSAGE || total > MAX_RESULT_IMAGES_TOTAL)
            throw new Error('Too many or oversized tool result images');
        validated.push(Object.freeze({ mimeType: item.mimeType, data: item.bytes.toString('base64') }));
    }
    Object.defineProperty(result, IMAGES, { value: Object.freeze(validated) });
    return result;
}

/** Attach one validated capture without embedding it in the tool's JSON text or using a temporary file. */
export function withResultImage<T extends object>(result: T, image: ToolImageData): T {
    return withResultImages(result, [image]);
}

export function resultImages(result: unknown): readonly ToolImageData[] {
    if (typeof result !== 'object' || result === null) return [];
    return (result as { [IMAGES]?: readonly ToolImageData[] })[IMAGES] ?? [];
}

export function resultImage(result: unknown): ToolImageData | undefined {
    return resultImages(result)[0];
}

/** Elicitation carries only text, so the MCP bridge exchanges this short session-bound ticket for the real result. */
function signature(ticket: string, text: string, secret: string): string {
    return createHmac('sha256', secret).update(ticket).update('\0').update(text).digest('hex');
}

export function deferredAnswer(ticket: string, text: string, secret: string): string {
    return JSON.stringify({ clowdyResultTicket: ticket, text, signature: signature(ticket, text, secret) });
}

export function readDeferredAnswer(value: string, secret: string): { ticket: string; text: string } | undefined {
    try {
        const data = JSON.parse(value) as { clowdyResultTicket?: unknown; text?: unknown; signature?: unknown };
        if (
            typeof data?.clowdyResultTicket === 'string' &&
            /^[0-9a-f]{64}$/.test(data.clowdyResultTicket) &&
            typeof data.text === 'string' &&
            typeof data.signature === 'string' &&
            /^[0-9a-f]{64}$/.test(data.signature) &&
            timingSafeEqual(
                Buffer.from(data.signature, 'hex'),
                Buffer.from(signature(data.clowdyResultTicket, data.text, secret), 'hex')
            )
        )
            return { ticket: data.clowdyResultTicket, text: data.text };
    } catch {
        // Normal answers are plain text, not an encoded result.
    }
    return undefined;
}
