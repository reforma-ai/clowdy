import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { imageFilesIn, readImageFile } from '../imageFiles';
import { AUTHENTICATION_REQUIRED, promptAntigravity } from './antigravity-text';
import { RpcError, RpcTimeout } from './appserver';
import { homeOf, ImageFailure, imageFailureOf, imagePrompt, inImageFolder } from './image-run';

import type { ToolImageData } from '@clowdy/protocol';
import type { NativeImageAdapter } from '../engine/acp/native-images';
import type { ImageCapability } from './image-run';

const INSTRUCTIONS =
    'You make one image for another program. Follow the message, hand its reference images to the image generator by their full paths, and do nothing else.';

const CONVERSATION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Where Antigravity keeps what a conversation made: the images of a session are files directly in it, also those a sub-agent generated for it. */
export const antigravityBrain = (home: string, conversationId: string): string | undefined =>
    CONVERSATION.test(conversationId) ? join(home, '.gemini', 'antigravity-cli', 'brain', conversationId) : undefined;

/** The conversations of the sub-agents a session started, by the notes it keeps of them. */
async function subagentsOf(brain: string): Promise<string[]> {
    const names = await readdir(join(brain, '.system_generated', 'subagents')).catch(() => []);

    return names.map(name => name.replace(/\.json$/, '')).filter(id => CONVERSATION.test(id));
}

/**
 * One prompt over `agy acp`, which gives the work to its `image-generator` sub-agent (checked on 1.6.4, new images and one with a reference). ACP does not say where the image is: it is a file in
 * the session's `brain` folder. The session is this run's own, so its folder and conversation go, with those of the sub-agents it started.
 */
export const antigravityImages: ImageCapability = {
    priority: 1,
    edits: true,
    run: (request, target, signal, timeoutMs) =>
        inImageFolder(request.references, async ({ cwd, files }) => {
            const home = homeOf(target);
            let image: ToolImageData | undefined;
            let said = '';

            try {
                said = await promptAntigravity({
                    instructions: INSTRUCTIONS,
                    target,
                    prompt: imagePrompt(
                        request,
                        files.map(file => join(cwd, file))
                    ),
                    signal,
                    timeoutMs,
                    cwd,
                    settled: async sessionId => {
                        const brain = antigravityBrain(home, sessionId);

                        if (!brain) return [];

                        const file = (await imageFilesIn(brain)).at(-1);
                        const started = await subagentsOf(brain);

                        image = file && (await readImageFile(file.path, brain));

                        await Promise.all(
                            [brain, ...started.map(id => antigravityBrain(home, id)!)].map(folder =>
                                rm(folder, { recursive: true, force: true }).catch(() => undefined)
                            )
                        );

                        return started;
                    },
                });
            } catch (error) {
                signal.throwIfAborted();

                // The image can be there although the session ended badly after it.
                if (!image) {
                    if (error instanceof RpcTimeout) throw new ImageFailure('timed_out');
                    if (error instanceof RpcError && error.code === AUTHENTICATION_REQUIRED)
                        throw new ImageFailure('signed_out');

                    throw imageFailureOf(error instanceof Error ? error.message : String(error), 'Antigravity');
                }
            }

            signal.throwIfAborted();
            if (!image) throw imageFailureOf(said, 'Antigravity');

            return image;
        }),
};

const record = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * How Antigravity makes an image in a chat (checked on 1.6.4): it calls `invoke_subagent` for its `image-generator`, which is "completed" at once, and the image appears later in the folder of the
 * session. Its transcripts name the tool of that sub-agent `generate_image`; a call of it on the session itself was not seen, and is taken for the same.
 */
export const antigravityNativeImages: NativeImageAdapter = {
    promptOf(name, input) {
        const generates =
            name === 'generate_image' ||
            (name === 'invoke_subagent' && record(input) && input.TypeName === 'image-generator');

        return generates ? (record(input) && typeof input.Prompt === 'string' ? input.Prompt : '') : undefined;
    },
    folder: ({ env, sessionId }) => antigravityBrain(homeOf({ env }), sessionId),
    subagentNote: 'The one exception is the image-generator sub-agent: use it when an image has to be generated.',
};
