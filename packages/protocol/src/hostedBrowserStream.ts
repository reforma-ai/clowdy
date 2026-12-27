import { z } from 'zod';

import { browserActionSchema } from './browser';
import { hostedBrowserRequestSchema, hostedBrowserSessionIdSchema, hostedBrowserViewportSchema } from './hostedBrowser';

import type { HostedBrowserRequest } from './hostedBrowser';

export const HOSTED_BROWSER_STREAM_VERSION = 1;
export const HOSTED_BROWSER_STREAM_SUBPROTOCOL = 'clowdy.hosted-browser-stream.v1';
export const HOSTED_BROWSER_STREAM_REST = /^projects\/([^/]+)\/browser-preview\/stream$/;
export const HOSTED_BROWSER_STREAM_MAX_METADATA_BYTES = 16 * 1024;
export const HOSTED_BROWSER_STREAM_MAX_DATA_BYTES = 1024 * 1024;
export const HOSTED_BROWSER_STREAM_MAX_MESSAGE_BYTES = 8 * 1024;
/** Inputs a viewer may have waiting for a result. */
export const HOSTED_BROWSER_STREAM_MAX_CONTROLS = 16;
export const HOSTED_BROWSER_STREAM_HEADER_BYTES = 8;
export const HOSTED_BROWSER_STREAM_MAX_PACKET_BYTES =
    HOSTED_BROWSER_STREAM_HEADER_BYTES +
    HOSTED_BROWSER_STREAM_MAX_METADATA_BYTES +
    HOSTED_BROWSER_STREAM_MAX_DATA_BYTES;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const sequence = z.int().min(1).max(Number.MAX_SAFE_INTEGER);
const revision = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const cropPosition = z.number().min(0).max(1_000_000_000);
const cropSide = z.number().positive().max(1_000_000);

/** Receives only the small normalized PNG produced on the device, never an origin URL. */
export const hostedBrowserFaviconSchema = z
    .string()
    .max(8 * 1024)
    .regex(/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/);

export const hostedBrowserStreamFrameMetadataSchema = z.strictObject({
    sequence,
    revision,
    format: z.literal('jpeg'),
    url: z.string().max(2048),
    /** Sent when it changes: absent keeps the last one of this stream, and null removes it. */
    favicon: hostedBrowserFaviconSchema.nullable().optional(),
    controls: z.strictObject({
        canGoBack: z.boolean(),
        canGoForward: z.boolean(),
        viewport: hostedBrowserViewportSchema.nullable(),
    }),
    /** Crop in page CSS pixels; normalized pointer coordinates are interpreted against this displayed revision. */
    crop: z.strictObject({ x: cropPosition, y: cropPosition, width: cropSide, height: cropSide }),
});

export type HostedBrowserStreamFrameMetadata = z.infer<typeof hostedBrowserStreamFrameMetadataSchema>;
export type HostedBrowserStreamFrame = HostedBrowserStreamFrameMetadata & { data: Uint8Array };
export const HOSTED_BROWSER_STREAM_MAX_TEXT_CHARS = 1024;
const editingKeys = new Set([
    'Enter',
    'Tab',
    'Escape',
    'Backspace',
    'Delete',
    'ArrowLeft',
    'ArrowRight',
    'ArrowUp',
    'ArrowDown',
    'Home',
    'End',
]);
const inputControlSchema = z.union([
    z.strictObject({
        action: z.literal('type'),
        sessionId: hostedBrowserSessionIdSchema,
        text: z.string().max(HOSTED_BROWSER_STREAM_MAX_TEXT_CHARS),
    }),
    z.strictObject({
        action: z.literal('key'),
        sessionId: hostedBrowserSessionIdSchema,
        key: z
            .string()
            .max(64)
            .refine(key => {
                const parts = key.split('+');
                return (
                    editingKeys.has(parts.pop() ?? '') &&
                    parts.every(modifier =>
                        ['alt', 'ctrl', 'control', 'meta', 'cmd', 'shift'].includes(modifier.toLowerCase())
                    ) &&
                    browserActionSchema.safeParse({ type: 'key', ref: null, key }).success
                );
            }),
    }),
]);
const point = { x: z.number().min(0).max(1), y: z.number().min(0).max(1) };
const modifiers = z.int().min(0).max(15).optional();
export const hostedBrowserPointerSchema = z.discriminatedUnion('phase', [
    z.strictObject({ action: z.literal('pointer'), sessionId: z.uuid({ version: 'v4' }), phase: z.literal('cancel') }),
    z.strictObject({
        action: z.literal('pointer'),
        sessionId: z.uuid({ version: 'v4' }),
        phase: z.literal('move'),
        ...point,
        modifiers,
    }),
    ...(['down', 'up'] as const).map(phase =>
        z.strictObject({
            action: z.literal('pointer'),
            sessionId: z.uuid({ version: 'v4' }),
            phase: z.literal(phase),
            ...point,
            button: z.enum(['left', 'middle', 'right']),
            clickCount: z.union([z.literal(1), z.literal(2)]).optional(),
            modifiers,
        })
    ),
]);
export const hostedBrowserWheelSchema = z.strictObject({
    action: z.literal('wheel'),
    sessionId: z.uuid({ version: 'v4' }),
    ...point,
    deltaX: z.number().min(-1000).max(1000),
    deltaY: z.number().min(-1000).max(1000),
    modifiers,
});
export type HostedBrowserPointer = z.infer<typeof hostedBrowserPointerSchema>;
export type HostedBrowserWheel = z.infer<typeof hostedBrowserWheelSchema>;
export type HostedBrowserStreamControl =
    | Exclude<HostedBrowserRequest, { action: 'frame' | 'close' }>
    | z.infer<typeof inputControlSchema>
    | HostedBrowserPointer
    | HostedBrowserWheel;

/** Page actions of the HTTP contract, and the input that only a stream takes. */
export const hostedBrowserStreamControlSchema = z.custom<HostedBrowserStreamControl>(value => {
    const result = hostedBrowserRequestSchema.safeParse(value);
    return (
        (result.success && result.data.action !== 'frame' && result.data.action !== 'close') ||
        inputControlSchema.safeParse(value).success ||
        hostedBrowserPointerSchema.safeParse(value).success ||
        hostedBrowserWheelSchema.safeParse(value).success
    );
});

export const hostedBrowserStreamClientMessageSchema = z.discriminatedUnion('type', [
    /** The viewer painted this frame, which also settles every earlier one it skipped. */
    z.strictObject({ type: z.literal('ack'), version: z.literal(HOSTED_BROWSER_STREAM_VERSION), sequence }),
    z.strictObject({
        type: z.literal('control'),
        version: z.literal(HOSTED_BROWSER_STREAM_VERSION),
        id: sequence,
        /** The epoch of the last result. A refusal or a cancel starts the next one, which refuses input already sent. */
        inputEpoch: revision,
        revision,
        action: hostedBrowserStreamControlSchema,
    }),
]);

export const hostedBrowserStreamServerMessageSchema = z.discriminatedUnion('type', [
    z.strictObject({
        type: z.literal('control-result'),
        version: z.literal(HOSTED_BROWSER_STREAM_VERSION),
        id: sequence,
        status: z.enum(['ok', 'conflict', 'invalid']),
        inputEpoch: revision,
    }),
    z.strictObject({
        type: z.literal('end'),
        version: z.literal(HOSTED_BROWSER_STREAM_VERSION),
        reason: z.enum(['invalid', 'timeout', 'unavailable']),
    }),
]);

export type HostedBrowserStreamClientMessage = z.infer<typeof hostedBrowserStreamClientMessageSchema>;
export type HostedBrowserStreamServerMessage = z.infer<typeof hostedBrowserStreamServerMessageSchema>;

/** One binary WebSocket message: HBS, version byte, big-endian metadata length, UTF-8 JSON, then encoded image bytes. */
export function encodeHostedBrowserStreamFrame(frame: HostedBrowserStreamFrame): Uint8Array<ArrayBuffer> {
    const { data, ...metadata } = frame;
    const checked = hostedBrowserStreamFrameMetadataSchema.safeParse(metadata);
    if (
        !checked.success ||
        !(data instanceof Uint8Array) ||
        !data.length ||
        data.length > HOSTED_BROWSER_STREAM_MAX_DATA_BYTES
    ) {
        throw new RangeError('Invalid hosted browser stream frame');
    }
    const json = encoder.encode(JSON.stringify(checked.data));
    if (json.length > HOSTED_BROWSER_STREAM_MAX_METADATA_BYTES)
        throw new RangeError('Invalid hosted browser stream frame');
    const packet = new Uint8Array(HOSTED_BROWSER_STREAM_HEADER_BYTES + json.length + data.length);
    packet.set([0x48, 0x42, 0x53, HOSTED_BROWSER_STREAM_VERSION]);
    new DataView(packet.buffer).setUint32(4, json.length);
    packet.set(json, HOSTED_BROWSER_STREAM_HEADER_BYTES);
    packet.set(data, HOSTED_BROWSER_STREAM_HEADER_BYTES + json.length);
    return packet;
}

/** Invalid packets on an already negotiated stream are malformed, including an unexpected version. */
export function decodeHostedBrowserStreamFrame(raw: Uint8Array): HostedBrowserStreamFrame | null {
    if (raw.length <= HOSTED_BROWSER_STREAM_HEADER_BYTES || raw.length > HOSTED_BROWSER_STREAM_MAX_PACKET_BYTES)
        return null;
    if (raw[0] !== 0x48 || raw[1] !== 0x42 || raw[2] !== 0x53 || raw[3] !== HOSTED_BROWSER_STREAM_VERSION) return null;
    const length = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(4);
    const dataOffset = HOSTED_BROWSER_STREAM_HEADER_BYTES + length;
    if (!length || length > HOSTED_BROWSER_STREAM_MAX_METADATA_BYTES || dataOffset >= raw.length) return null;
    if (raw.length - dataOffset > HOSTED_BROWSER_STREAM_MAX_DATA_BYTES) return null;
    try {
        const parsed = hostedBrowserStreamFrameMetadataSchema.safeParse(
            JSON.parse(decoder.decode(raw.subarray(HOSTED_BROWSER_STREAM_HEADER_BYTES, dataOffset)))
        );
        return parsed.success ? { ...parsed.data, data: raw.slice(dataOffset) } : null;
    } catch {
        return null;
    }
}

export function encodeHostedBrowserStreamMessage(
    value: HostedBrowserStreamClientMessage | HostedBrowserStreamServerMessage
): string {
    const parsed = z
        .union([hostedBrowserStreamClientMessageSchema, hostedBrowserStreamServerMessageSchema])
        .safeParse(value);
    if (!parsed.success) throw new RangeError('Invalid hosted browser stream message');
    const text = JSON.stringify(parsed.data);
    if (encoder.encode(text).length > HOSTED_BROWSER_STREAM_MAX_MESSAGE_BYTES) {
        throw new RangeError('Invalid hosted browser stream message');
    }
    return text;
}

function readMessage(raw: string | Uint8Array): unknown {
    if (typeof raw !== 'string' || raw.length > HOSTED_BROWSER_STREAM_MAX_MESSAGE_BYTES) return undefined;
    if (encoder.encode(raw).length > HOSTED_BROWSER_STREAM_MAX_MESSAGE_BYTES) return undefined;
    try {
        return JSON.parse(raw);
    } catch {
        return undefined;
    }
}

export function decodeHostedBrowserStreamClientMessage(
    raw: string | Uint8Array
): HostedBrowserStreamClientMessage | null {
    const parsed = hostedBrowserStreamClientMessageSchema.safeParse(readMessage(raw));
    return parsed.success ? parsed.data : null;
}

export function decodeHostedBrowserStreamServerMessage(
    raw: string | Uint8Array
): HostedBrowserStreamServerMessage | null {
    const parsed = hostedBrowserStreamServerMessageSchema.safeParse(readMessage(raw));
    return parsed.success ? parsed.data : null;
}
