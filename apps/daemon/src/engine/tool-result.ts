import { createHmac, timingSafeEqual } from 'node:crypto';

import { prepareToolImages } from '../db/toolImages';
import { safeImageDimensions } from '../imageDimensions';

import type { ToolImageData } from '@clowdy/protocol';
import type { AgentFile } from '../attachments/message';

const FILES = Symbol('tool-result-files');
const IMAGE = Symbol('tool-result-image');
const GUARD = Symbol('tool-result-guard');
const DELIVERY = Symbol('tool-result-delivery');
const MAX_RESULT_IMAGE_BYTES = 3 * 1024 * 1024;

/** Associate files without changing the tool's JSON result or exposing paths as new fields. */
export function withResultFiles<T extends object>(result: T, files: AgentFile[]): T {
    Object.defineProperty(result, FILES, { value: files });
    return result;
}

export function resultFiles(result: unknown): AgentFile[] {
    if (typeof result !== 'object' || result === null) return [];
    return (result as { [FILES]?: AgentFile[] })[FILES] ?? [];
}

/** Attach one validated capture without embedding it in the tool's JSON text or using a temporary file. */
export function withResultImage<T extends object>(result: T, image: ToolImageData): T {
    const validated = prepareToolImages([image])?.[0];
    if (
        !validated ||
        validated.bytes.length > MAX_RESULT_IMAGE_BYTES ||
        !safeImageDimensions(validated.bytes, validated.mimeType, 8000)
    )
        throw new Error('Invalid or oversized tool result image');
    Object.defineProperty(result, IMAGE, {
        value: Object.freeze({ mimeType: validated.mimeType, data: validated.bytes.toString('base64') }),
    });
    return result;
}

export function resultImage(result: unknown): ToolImageData | undefined {
    if (typeof result !== 'object' || result === null) return undefined;
    return (result as { [IMAGE]?: ToolImageData })[IMAGE];
}

/** The authority to publish a result can expire while the bridge is preparing its response. */
export function withResultGuard<T extends object>(result: T, valid: () => boolean): T {
    Object.defineProperty(result, GUARD, { value: valid });
    return result;
}

export function resultIsCurrent(result: unknown): boolean {
    if (typeof result !== 'object' || result === null) return true;
    const valid = (result as { [GUARD]?: () => boolean })[GUARD];
    return valid === undefined || valid();
}

/** A guarded result must stay under the browser lease until its MCP output is written or suppressed. */
export function withResultDelivery<T extends object>(result: T, acquire: () => (() => void) | undefined): T {
    Object.defineProperty(result, DELIVERY, { value: acquire });
    return result;
}

export function resultDelivery(result: unknown): (() => (() => void) | undefined) | undefined {
    if (typeof result !== 'object' || result === null) return undefined;
    return (result as { [DELIVERY]?: () => (() => void) | undefined })[DELIVERY];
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
