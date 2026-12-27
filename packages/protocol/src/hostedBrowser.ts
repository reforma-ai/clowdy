import { z } from 'zod';

import { MAX_VIEWPORT_RATIO, MAX_VIEWPORT_SIZE, MIN_VIEWPORT_RATIO, MIN_VIEWPORT_SIZE } from './browserDevices';

import type { AgentMaintenance } from './agents';

export const MAX_HOSTED_BROWSER_JPEG_LENGTH = 1024 * 1024;
export const HOSTED_BROWSER_NOT_INSTALLED = 'browser_not_installed';
export const HOSTED_BROWSER_AUTO_SIZE = { width: 800, height: 600 };

export const hostedBrowserSessionIdSchema = z.uuid({ version: 'v4' });
const sessionId = hostedBrowserSessionIdSchema;
const coordinate = z.number().min(0).max(1);
const point = { x: coordinate, y: coordinate };
const address = z
    .string()
    .max(2048)
    .refine(value => {
        const url = URL.parse(value);
        return !!url && (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password;
    });

const viewportSide = z.int().min(MIN_VIEWPORT_SIZE).max(MAX_VIEWPORT_SIZE);
export const hostedBrowserAutoSizeSchema = z.strictObject({ width: viewportSide, height: viewportSide });

export const hostedBrowserViewportSchema = z
    .strictObject({
        width: viewportSide,
        height: viewportSide,
        deviceScaleFactor: z.number().min(MIN_VIEWPORT_RATIO).max(MAX_VIEWPORT_RATIO),
        mobile: z.boolean(),
        device: z.string().max(64).optional(),
    })
    .refine(({ width, height, deviceScaleFactor }) => width * height * deviceScaleFactor ** 2 <= 24_000_000);

export const hostedBrowserRequestSchema = z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('open'), sessionId, url: address }),
    z.strictObject({ action: z.literal('back'), sessionId }),
    z.strictObject({ action: z.literal('forward'), sessionId }),
    z.strictObject({ action: z.literal('reload'), sessionId }),
    z
        .strictObject({
            action: z.literal('viewport'),
            sessionId,
            viewport: hostedBrowserViewportSchema.nullable(),
            autoSize: hostedBrowserAutoSizeSchema.optional(),
        })
        .refine(value => value.autoSize === undefined || value.viewport === null),
    z.strictObject({ action: z.literal('frame'), sessionId }),
    z.strictObject({ action: z.literal('click'), sessionId, ...point }),
    z.strictObject({ action: z.literal('scroll'), sessionId, ...point, deltaY: z.number().min(-1000).max(1000) }),
    z.strictObject({ action: z.literal('close'), sessionId }),
]);

export const hostedBrowserReplySchema = z.object({
    /** Fresh support for this successfully opened streaming session; absent on legacy replies. */
    keyboard: z.literal(true).optional(),
    pointer: z.literal(true).optional(),
    inputWindow: z.literal(4).optional(),
    frame: z
        .object({
            jpeg: z
                .string()
                .min(1)
                .max(MAX_HOSTED_BROWSER_JPEG_LENGTH)
                .regex(/^[A-Za-z0-9+/]+={0,2}$/),
            url: z.string().max(2048),
            controls: z
                .object({
                    canGoBack: z.boolean(),
                    canGoForward: z.boolean(),
                    viewport: hostedBrowserViewportSchema.nullable(),
                })
                .optional(),
        })
        .optional(),
});

export type HostedBrowserRequest = z.infer<typeof hostedBrowserRequestSchema>;
export type HostedBrowserReply = z.infer<typeof hostedBrowserReplySchema>;

/** The selected device's browser engine and the last or active owner-approved installation. */
export interface HostedBrowserSetup {
    installed: boolean;
    canInstall: boolean;
    maintenance?: AgentMaintenance;
}

/** Authorized presentation reference; a session selector alone never grants scope. */
export interface HostedBrowserTarget {
    sessionId: string;
    tabId: string;
    url: string;
    title?: string;
    keyboard?: true;
    pointer?: true;
    inputWindow?: 4;
}
export interface HostedBrowserRunTargetRequest {
    runId: string;
    tabId: string;
    place: { folderId: string; workspaceId?: string };
}

const targetId = z.string().min(1).max(200);
const targetPlace = z.object({ folderId: targetId, workspaceId: targetId.optional() }).strict();
export const hostedBrowserTargetSchema = z
    .object({
        sessionId: hostedBrowserSessionIdSchema,
        tabId: targetId,
        url: address,
        title: z.string().max(2048).optional(),
        keyboard: z.literal(true).optional(),
        pointer: z.literal(true).optional(),
        inputWindow: z.literal(4).optional(),
    })
    .strict();
export const hostedBrowserTargetRequestSchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('resolve-run'), runId: targetId, tabId: targetId, place: targetPlace }).strict(),
    z
        .object({
            action: z.literal('open-manual'),
            sessionId: hostedBrowserSessionIdSchema,
            url: address,
            place: targetPlace,
        })
        .strict(),
    z
        .object({
            action: z.literal('select'),
            sessionId: hostedBrowserSessionIdSchema,
            tabId: targetId,
            place: targetPlace,
        })
        .strict(),
]);
export const hostedBrowserTargetReplySchema = z.union([
    z.object({ target: hostedBrowserTargetSchema }).strict(),
    z.object({ generation: z.string().min(1).max(200) }).strict(),
]);
export type HostedBrowserTargetRequest = z.infer<typeof hostedBrowserTargetRequestSchema>;
export type HostedBrowserTargetReply = z.infer<typeof hostedBrowserTargetReplySchema>;
