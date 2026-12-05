import { BROWSER_ERROR } from '@clowdy/protocol';
import { z } from 'zod';

import { BrowserRepl } from '../browser/repl';
import { withResultImage } from '../engine/tool-result';
import { beginBrowserCall, finishBrowserCall } from './browser-history';
import { defineTool } from './tool-kit';

import type { Run } from '@clowdy/protocol';
import type { BrowserBroker } from '../browser/broker';
import type { ToolDefinition } from '../engine/types';
import type { Store } from '../store';
import type { RunService } from './service';

export function browserTools(broker: BrowserBroker, run: Run, runs?: RunService, store?: Store): ToolDefinition[] {
    if (!run.chatId) return [];
    const repl = new BrowserRepl(
        broker,
        { runId: run.id, chatId: run.chatId },
        runs ? (origin, signal) => runs.approveSite(run, origin, signal) : undefined
    );
    return [
        defineTool(
            'browser',
            'Control the embedded browser with JavaScript. Start with await tab.goto("https://example.com/") or await tab.attachSelected() for the selected local file page. The first script run includes a guide. Use a short title in the user’s language.',
            z.object({
                title: z.string().trim().min(1).max(120),
                code: z
                    .string()
                    .refine(value => Buffer.byteLength(value, 'utf8') <= 32 * 1024, 'Script exceeds 32 KiB'),
            }),
            async ({ code, title }, signal) => {
                const started = store && beginBrowserCall(store, run.id, title);
                try {
                    const result = await repl.execute(code, signal, title);
                    if (signal.aborted) throw new Error('Browser call was cancelled');
                    const outgoing = result.image
                        ? withResultImage(new String(result.text), result.image)
                        : result.text;
                    if (store && started)
                        finishBrowserCall(store, started, {
                            state: 'done',
                            ...((result.uiImage ?? result.image) && { screenshot: result.uiImage ?? result.image }),
                        });
                    return outgoing;
                } catch (error) {
                    const message = error instanceof Error ? error.message : '';
                    const reason = signal.aborted
                        ? 'cancelled'
                        : message.startsWith('Site access was denied')
                          ? 'denied'
                          : message === 'Browser call timed out'
                            ? 'timed_out'
                            : message === BROWSER_ERROR.paused
                              ? 'paused'
                              : 'failed';
                    if (store && started) finishBrowserCall(store, started, { state: 'error', reason });
                    throw error;
                }
            }
        ),
    ];
}
