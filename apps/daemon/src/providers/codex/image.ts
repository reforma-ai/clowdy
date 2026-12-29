import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { imageFilesIn, readImageFile } from '../../imageFiles';
import { runProgram } from '../../process/run';
import { homeOf, ImageFailure, imageFailureOf, imagePrompt, inImageFolder } from '../image-run';

import type { ImageCapability } from '../image-run';

/** Everything a run for one image does without, as in `codexCommitRecipe`: the person's configuration, project documents, agents, the shell. */
const LEAN = [
    'agents.enabled=false',
    'tools.experimental_request_user_input.enabled=false',
    'tools.update_plan.enabled=false',
    'skills.include_instructions=false',
    'include_environment_context=false',
    'include_collaboration_mode_instructions=false',
    'include_apps_instructions=false',
    'project_doc_max_bytes=0',
    'features.shell_tool=false',
    'features.sleep_tool=false',
    'features.plugins=false',
    'features.apps=false',
    'features.goals=false',
];

interface CodexEvent {
    type?: unknown;
    thread_id?: unknown;
    message?: unknown;
    error?: { message?: unknown };
    item?: { type?: unknown; text?: unknown; message?: unknown };
}

/** The thread of a run, and all it said that can tell why there is no image. */
function readEvents(stdout: string): { threadId?: string; said: string } {
    let threadId: string | undefined;
    const said: unknown[] = [];

    for (const line of stdout.split('\n')) {
        let event: CodexEvent | null;

        try {
            event = JSON.parse(line) as CodexEvent | null;
        } catch {
            continue;
        }

        if (event?.type === 'thread.started' && typeof event.thread_id === 'string') threadId = event.thread_id;

        said.push(event?.message, event?.error?.message, event?.item?.text, event?.item?.message);
    }

    return { threadId, said: said.filter(text => typeof text === 'string').join('\n') };
}

/**
 * `codex exec` with its built-in image tool (checked on codex-cli 0.180.0). The events do not say where the image is: Codex writes it to `generated_images/<thread id>/` in its home, and the
 * id comes with `thread.started`. The folder is this run's alone, so it goes once the image is read; one that was there before the run is another conversation's and is not touched.
 */
export const codexImages: ImageCapability = {
    priority: 0,
    edits: true,
    run: (request, target, signal, timeoutMs) =>
        inImageFolder(request.references, async ({ cwd, files }) => {
            const root = join(target.env.CODEX_HOME || join(homeOf(target), '.codex'), 'generated_images');
            const before = new Set(await readdir(root).catch(() => []));
            const run = await runProgram(
                target.program,
                [
                    'exec',
                    ...files.flatMap(file => ['-i', join(cwd, file)]),
                    '--ephemeral',
                    '--skip-git-repo-check',
                    '-s',
                    'read-only',
                    '--ignore-user-config',
                    '--ignore-rules',
                    '-m',
                    'gpt-6-luna',
                    ...['model_reasoning_effort=low', ...LEAN].flatMap(value => ['-c', value]),
                    '--json',
                    '-',
                ],
                { env: target.env, cwd, timeoutMs, input: imagePrompt(request), signal, untilGone: true }
            );
            const { threadId, said } = readEvents(run.stdout);
            const folder =
                threadId && /^[\w-]{8,64}$/.test(threadId) && !before.has(threadId) ? join(root, threadId) : undefined;

            try {
                signal.throwIfAborted();

                const file = folder && (await imageFilesIn(folder)).at(-1);
                const image = file && (await readImageFile(file.path, folder));

                if (image) return image;
                if (run.timedOut) throw new ImageFailure('timed_out');

                throw imageFailureOf([said, run.stderr, run.error ?? ''].join('\n'), 'Codex');
            } finally {
                if (folder) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
            }
        }),
};
