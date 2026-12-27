import { z } from 'zod';

import {
    browserActionRequestSchema,
    browserActivityRequestSchema,
    browserEndRequestSchema,
    browserHelloSchema,
    browserResultMessageSchema,
    browserStateMessageSchema,
} from './browser';

/** Version of the negotiated scoped remote Desktop browser controller wire contract. */
export const REMOTE_BROWSER_CONTROL_VERSION = 1;
export const REMOTE_BROWSER_CONTROL_SUBPROTOCOL = 'clowdy.browser-control.v1';
export const REMOTE_BROWSER_CONTROL_OPERATION = 'remote-browser-control';
export const REMOTE_BROWSER_CONTROL_PATH = '/v1/browser/remote-control';
export const REMOTE_BROWSER_CONTROL_REST = 'browser/remote-control';
export const REMOTE_BROWSER_TURN_OPERATION = 'remote-browser-turn';
export const REMOTE_BROWSER_TURN_PATH = '/v1/browser/remote-turn';
export const REMOTE_BROWSER_TURN_REST = 'browser/remote-turn';
export const REMOTE_BROWSER_TURN_HEADER = 'x-clowdy-remote-browser-admission';

/** Largest JSON text frame the worker may send to Desktop (`action`, `end`, `activity`). */
export const REMOTE_BROWSER_CONTROL_MAX_REQUEST_BYTES = 128 * 1024;
/** Largest JSON text frame Desktop may send to the worker (`hello`, `result` with screenshot, `state`). */
export const REMOTE_BROWSER_CONTROL_MAX_MESSAGE_BYTES = 4 * 1024 * 1024 + 32 * 1024;

/** Bounded concurrent scoped remote Desktop controller registrations held by one worker. */
export const MAX_REMOTE_BROWSER_CONTROLLERS = 16;
export const MAX_REMOTE_BROWSER_CONTROLLERS_PER_BACKEND = 8;

/** Bounded per-controller lease tracking and concurrency ceilings. */
export const MAX_REMOTE_BROWSER_LEASES_PER_CONTROLLER = 64;
export const MAX_REMOTE_BROWSER_IN_FLIGHT_ACTIONS = 32;
export const MAX_REMOTE_BROWSER_ENDED_LEASES = 256;

const placeId = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);

/**
 * Exact registered place on the enrolled device, derived strictly from `HostedExecution.place` on the daemon.
 * Never inferred from incoming URLs or renderer claims.
 */
export const remoteBrowserPlaceSchema = z
    .object({
        folderId: placeId,
        workspaceId: placeId.optional(),
    })
    .strict();
export type RemoteBrowserPlace = z.infer<typeof remoteBrowserPlaceSchema>;

const turnId = z
    .string()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z0-9_-]+$/);
const turnKey = { requestId: turnId, chatId: turnId };

/** The Cloud request identifies a direct command without carrying chat content or attachments. */
export const remoteBrowserTurnSchema = z.discriminatedUnion('type', [
    z.strictObject({ ...turnKey, type: z.literal('chat.send') }),
    z.strictObject({ ...turnKey, type: z.literal('chat.edit'), itemId: turnId }),
    z.strictObject({ ...turnKey, type: z.literal('chat.sendQueued'), itemId: turnId }),
]);
export type RemoteBrowserTurn = z.infer<typeof remoteBrowserTurnSchema>;
export const remoteBrowserTurnReplySchema = z.strictObject({ admissionId: z.uuid() });

export function remoteBrowserTurnOf(command: unknown): RemoteBrowserTurn | undefined {
    if (!command || typeof command !== 'object') return;
    const { type, requestId, chatId, itemId } = command as Record<string, unknown>;
    const parsed = remoteBrowserTurnSchema.safeParse({
        type,
        requestId,
        chatId,
        ...(type !== 'chat.send' && { itemId }),
    });
    return parsed.success ? parsed.data : undefined;
}

/** Canonical comparison key for binding one lease to `(spaceId, place.folderId, place.workspaceId)`. */
export function remoteBrowserPlaceKey(spaceId: string, place: RemoteBrowserPlace): string {
    return JSON.stringify([spaceId, place.folderId, place.workspaceId ?? null]);
}

/**
 * Remote-only browser action request carrying the daemon-derived registered `place` alongside `spaceId`
 * (device project ID). Preserves the shared local `browserActionRequestSchema` unchanged.
 */
export const remoteBrowserActionRequestSchema = browserActionRequestSchema
    .extend({
        place: remoteBrowserPlaceSchema,
    })
    .strict();
export type RemoteBrowserActionRequest = z.infer<typeof remoteBrowserActionRequestSchema>;

/**
 * Strictly browser-scoped daemon -> Desktop control requests.
 * Excludes `native-computer` / `native-computer-cancel` and raw CDP so host computer-use can never
 * travel over a remote controller channel.
 */
export const remoteBrowserControlRequestSchema = z.discriminatedUnion('type', [
    remoteBrowserActionRequestSchema,
    browserEndRequestSchema,
    browserActivityRequestSchema,
]);
export type RemoteBrowserControlRequest = z.infer<typeof remoteBrowserControlRequestSchema>;

/**
 * Strictly browser-scoped Desktop -> daemon control messages.
 * Excludes `native-computer-result`.
 */
export const remoteBrowserControlDesktopMessageSchema = z.discriminatedUnion('type', [
    browserHelloSchema,
    browserResultMessageSchema,
    browserStateMessageSchema,
]);
export type RemoteBrowserControlDesktopMessage = z.infer<typeof remoteBrowserControlDesktopMessageSchema>;
export type BrowserStateMessage = z.infer<typeof browserStateMessageSchema>;
