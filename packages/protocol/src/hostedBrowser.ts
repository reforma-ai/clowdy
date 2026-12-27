import { z } from 'zod';

import type { AgentMaintenance } from './agents';

export const MAX_HOSTED_BROWSER_JPEG_LENGTH = 1024 * 1024;
export const HOSTED_BROWSER_NOT_INSTALLED = 'browser_not_installed';

const sessionId = z.uuid({ version: 'v4' });
const coordinate = z.number().min(0).max(1);
const point = { x: coordinate, y: coordinate };
const address = z
    .string()
    .max(2048)
    .refine(value => {
        const url = URL.parse(value);
        return !!url && (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password;
    });

export const hostedBrowserRequestSchema = z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('open'), sessionId, url: address }),
    z.strictObject({ action: z.literal('frame'), sessionId }),
    z.strictObject({ action: z.literal('click'), sessionId, ...point }),
    z.strictObject({ action: z.literal('scroll'), sessionId, ...point, deltaY: z.number().min(-1000).max(1000) }),
    z.strictObject({ action: z.literal('close'), sessionId }),
]);

export const hostedBrowserReplySchema = z.object({
    frame: z
        .object({
            jpeg: z
                .string()
                .min(1)
                .max(MAX_HOSTED_BROWSER_JPEG_LENGTH)
                .regex(/^[A-Za-z0-9+/]+={0,2}$/),
            url: z.string().max(2048),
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
