import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { readImageFile } from '../../imageFiles';
import { runProgram } from '../../process/run';
import { ImageFailure, imageFailureOf, imagePrompt, inImageFolder } from '../image-run';

import type { ImageCapability } from '../image-run';

/** The output holds each image in base64 too, so a run with references prints several times the size of an image. */
const MAX_PRINTED_CHARS = 48 * 1024 * 1024;

const record = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** The path of the last image a run made, and what it said besides. */
function readEvents(stdout: string): { path?: string; said: string } {
    let path: string | undefined;
    const said: string[] = [];

    for (const line of stdout.split('\n')) {
        let event: unknown;

        try {
            event = JSON.parse(line);
        } catch {
            continue;
        }

        if (!record(event)) continue;
        if (event.type === 'result' && typeof event.result === 'string') said.push(event.result);
        if (event.type !== 'tool_call' || !record(event.tool_call)) continue;

        const call = event.tool_call.generateImageToolCall;
        const result = record(call) && record(call.result) ? call.result : undefined;

        if (record(result?.success) && typeof result.success.filePath === 'string') path = result.success.filePath;
        else if (result) said.push(JSON.stringify(result).slice(0, 2000));
    }

    return { path, said: said.join('\n') };
}

/**
 * Cursor's own image tool in a print run (checked on 2026.12.23, new images and one with a reference), with the configuration and data folders of `generateWithCursor`, so the image lands in the
 * folder of the run. Unlike there, `Write` is not denied: the tool saves its file under that permission and answers "permission denied" without it. The working folder is an empty one of the
 * run's own, and shell, MCP and web stay denied. `--model auto`: a Free account has no other model.
 */
export const cursorImages: ImageCapability = {
    priority: 2,
    edits: true,
    run: (request, target, signal, timeoutMs) =>
        inImageFolder(request.references, async ({ dir, cwd, files }) => {
            const config = join(dir, 'config');
            const data = join(dir, 'data');

            await Promise.all([mkdir(config), mkdir(data)]);
            await writeFile(
                join(config, 'cli-config.json'),
                JSON.stringify({
                    version: 1,
                    editor: { vimMode: false },
                    permissions: { allow: [], deny: ['Mcp(*:*)', 'Shell(*)', 'WebFetch(*)', 'WebSearch(*)'] },
                })
            );

            const run = await runProgram(
                target.program,
                ['--print', '--trust', '--sandbox', 'enabled', '--model', 'auto', '--output-format', 'stream-json'],
                {
                    env: { ...target.env, CURSOR_CONFIG_DIR: config, CURSOR_DATA_DIR: data },
                    cwd,
                    timeoutMs,
                    maxChars: MAX_PRINTED_CHARS,
                    input: imagePrompt(request, files),
                    signal,
                    untilGone: true,
                }
            );

            signal.throwIfAborted();

            const { path, said } = readEvents(run.stdout);
            const image = path === undefined ? undefined : await readImageFile(path, join(data, 'projects'));

            if (image) return image;
            if (run.timedOut) throw new ImageFailure('timed_out');

            throw imageFailureOf([said, run.stderr, run.error ?? ''].join('\n'), 'Cursor');
        }),
};
