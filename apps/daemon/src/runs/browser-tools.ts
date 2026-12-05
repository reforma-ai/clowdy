import { z } from 'zod';

import { BrowserRepl } from '../browser/repl';
import { withResultImage } from '../engine/tool-result';
import { defineTool } from './tool-kit';

import type { Run } from '@clowdy/protocol';
import type { BrowserBroker } from '../browser/broker';
import type { ToolDefinition } from '../engine/types';

export function browserTools(broker: BrowserBroker, run: Run): ToolDefinition[] {
    if (!run.chatId) return [];
    const repl = new BrowserRepl(broker, { runId: run.id, chatId: run.chatId });
    return [
        defineTool(
            'browser',
            'Control the embedded browser with JavaScript. Use a short title in the user’s language.',
            z.object({
                title: z.string().trim().min(1).max(120),
                code: z
                    .string()
                    .refine(value => Buffer.byteLength(value, 'utf8') <= 32 * 1024, 'Script exceeds 32 KiB'),
            }),
            async ({ code }, signal) => {
                const result = await repl.execute(code, signal);
                return result.image ? withResultImage(new String(result.text), result.image) : result.text;
            }
        ),
    ];
}
