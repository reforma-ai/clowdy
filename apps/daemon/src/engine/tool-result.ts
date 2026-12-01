import { createHmac, timingSafeEqual } from 'node:crypto';

import type { AgentFile } from '../attachments/message';

const FILES = Symbol('tool-result-files');

/** Associate files without changing the tool's JSON result or exposing paths as new fields. */
export function withResultFiles<T extends object>(result: T, files: AgentFile[]): T {
    Object.defineProperty(result, FILES, { value: files });
    return result;
}

export function resultFiles(result: unknown): AgentFile[] {
    if (typeof result !== 'object' || result === null) return [];
    return (result as { [FILES]?: AgentFile[] })[FILES] ?? [];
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
