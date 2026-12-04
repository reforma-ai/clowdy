import { z } from 'zod';

import { withResultDelivery, withResultGuard, withResultImage } from '../engine/tool-result';
import { defineTool } from './tool-kit';

import type { Run, ToolImageData } from '@clowdy/protocol';
import type { BrowserAction, BrowserBroker, BrowserOwner } from '../browser/broker';
import type { ToolDefinition } from '../engine/types';

const lease = z.string().uuid();
const url = z
    .string()
    .max(8192)
    .url()
    .refine(value => {
        const parsed = URL.parse(value);
        return !!parsed && ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password;
    });
const coordinate = z.number().finite().min(0).max(32768);
const delta = z.number().finite().min(-32768).max(32768);

/** The captured run is the authority; model input can only name its own opaque lease. */
export function browserTools(broker: BrowserBroker, run: Run): ToolDefinition[] {
    if (!run.chatId) return [];
    const owner: BrowserOwner = { runId: run.id, chatId: run.chatId };
    function output(leaseId: string, value: unknown) {
        const result = value as { url: string; text?: string; image?: ToolImageData };
        const data = { leaseId, url: result.url, ...(result.text !== undefined && { text: result.text }) };
        if (result.image) withResultImage(data, result.image);
        return withResultDelivery(
            withResultGuard(data, () => broker.valid(owner, leaseId)),
            () => broker.delivery(owner, leaseId)
        );
    }
    async function act(leaseId: string, action: BrowserAction, signal: AbortSignal) {
        const result = await broker.action(owner, leaseId, action, signal);
        if (!broker.valid(owner, leaseId)) throw new Error('Browser control was revoked');
        return output(leaseId, result.result);
    }
    return [
        defineTool(
            'browser_open',
            'Open a visible browser tab for this chat and return its lease',
            z.object({ url }).strict(),
            async (input, signal) => {
                const opened = await broker.open(owner, input.url, signal);
                if (!broker.valid(owner, opened.leaseId)) throw new Error('Browser control was revoked');
                return output(opened.leaseId, opened.result);
            }
        ),
        defineTool(
            'browser_navigate',
            'Navigate an owned browser tab',
            z.object({ leaseId: lease, url }).strict(),
            (input, signal) => act(input.leaseId, { type: 'navigate', url: input.url }, signal)
        ),
        defineTool(
            'browser_inspect',
            'Read visible browser page text',
            z.object({ leaseId: lease }).strict(),
            (input, signal) => act(input.leaseId, { type: 'inspect' }, signal)
        ),
        defineTool(
            'browser_click',
            'Click viewport coordinates in an owned browser tab',
            z.object({ leaseId: lease, x: coordinate, y: coordinate }).strict(),
            (input, signal) => act(input.leaseId, { type: 'click', x: input.x, y: input.y }, signal)
        ),
        defineTool(
            'browser_type',
            'Type text into the focused browser control',
            z.object({ leaseId: lease, text: z.string().max(16000) }).strict(),
            (input, signal) => act(input.leaseId, { type: 'type', text: input.text }, signal)
        ),
        defineTool(
            'browser_key',
            'Press a browser keyboard key',
            z
                .object({
                    leaseId: lease,
                    key: z
                        .string()
                        .min(1)
                        .max(64)
                        .regex(/^[a-zA-Z0-9+ _-]+$/),
                })
                .strict(),
            (input, signal) => act(input.leaseId, { type: 'key', key: input.key }, signal)
        ),
        defineTool(
            'browser_scroll',
            'Scroll the browser viewport at coordinates',
            z.object({ leaseId: lease, x: coordinate, y: coordinate, deltaX: delta, deltaY: delta }).strict(),
            (input, signal) =>
                act(
                    input.leaseId,
                    { type: 'scroll', x: input.x, y: input.y, deltaX: input.deltaX, deltaY: input.deltaY },
                    signal
                )
        ),
        defineTool(
            'browser_screenshot',
            'Capture the owned visible browser tab',
            z.object({ leaseId: lease }).strict(),
            (input, signal) => act(input.leaseId, { type: 'screenshot' }, signal)
        ),
    ];
}
