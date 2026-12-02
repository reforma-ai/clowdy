import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runProgram } from '../../process/run';

import type { GenerateTarget } from '../generate';

/** A ceiling on the entire prompt, never an excerpt of a comparison. */
export const CURSOR_PROMPT_LIMIT = 450 * 1024;

export class CursorGenerationError extends Error {
    constructor(readonly reason: 'too_large' | 'failed' | 'timed_out') {
        super(reason);
    }
}

/** Cursor loads user hooks and MCP servers. The deny rules restrict tool calls, not server startup. */
export async function generateWithCursor(
    target: GenerateTarget,
    prompt: string,
    signal: AbortSignal,
    timeoutMs: number,
    beforeStart?: () => void
) {
    signal.throwIfAborted();
    if (Buffer.byteLength(prompt, 'utf8') > CURSOR_PROMPT_LIMIT) throw new CursorGenerationError('too_large');
    const dir = await mkdtemp(join(tmpdir(), 'clowdy-cursor-generate-'));
    const cwd = join(dir, 'work');
    const config = join(dir, 'config');
    const data = join(dir, 'data');
    try {
        await Promise.all([mkdir(cwd), mkdir(config), mkdir(data)]);
        await writeFile(
            join(config, 'cli-config.json'),
            JSON.stringify({
                version: 1,
                editor: { vimMode: false },
                permissions: { allow: [], deny: ['Mcp(*:*)', 'Shell(*)', 'Write(**)', 'WebFetch(*)', 'WebSearch(*)'] },
            })
        );
        signal.throwIfAborted();
        beforeStart?.();
        const result = await runProgram(
            target.program,
            ['--print', '--trust', '--mode', 'ask', '--sandbox', 'enabled', '--output-format', 'json'],
            {
                cwd,
                env: { ...target.env, CURSOR_CONFIG_DIR: config, CURSOR_DATA_DIR: data },
                timeoutMs,
                maxChars: 4 * 1024 * 1024,
                input: prompt,
                signal,
                untilGone: true,
            }
        );
        signal.throwIfAborted();
        if (result.timedOut) throw new CursorGenerationError('timed_out');
        const overflow = (text: string) =>
            /(?:context|prompt|input).{0,60}(?:too (?:large|long)|exceed|maximum|limit)|(?:maximum|exceed).{0,60}(?:context|prompt|input)/i.test(
                text
            );
        if (result.code !== 0)
            throw new CursorGenerationError(overflow(result.stderr + result.stdout) ? 'too_large' : 'failed');
        try {
            const event = JSON.parse(result.stdout) as {
                type?: unknown;
                subtype?: unknown;
                is_error?: unknown;
                result?: unknown;
            };
            if (
                (event.is_error === true || event.subtype === 'error') &&
                typeof event.result === 'string' &&
                overflow(event.result)
            )
                throw new CursorGenerationError('too_large');
            if (
                event.type !== 'result' ||
                event.subtype !== 'success' ||
                event.is_error !== false ||
                typeof event.result !== 'string' ||
                !event.result.trim()
            )
                throw new Error();
            return event.result;
        } catch (error) {
            if (error instanceof CursorGenerationError) throw error;
            throw new CursorGenerationError('failed');
        }
    } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
}
