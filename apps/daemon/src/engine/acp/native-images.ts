import { MAX_TOOL_IMAGES } from '@clowdy/protocol';

import { imageFilesIn, readImageFile } from '../../imageFiles';

import type { ToolImageData } from '@clowdy/protocol';
import type { EngineEvent } from '../types';

/** The session an agent's images belong to: the environment of its process, where it works and its own id of the conversation. */
export interface ImageSession {
    env: Record<string, string | undefined>;
    cwd: string;
    sessionId: string;
}

/**
 * An agent whose image tool sends no image content over ACP v1: the call says it is done, and the image is a file on this machine. Either the agent names the file in a message of its own
 * (`report`), or it only puts it in a folder of the session (`folder`).
 */
export interface NativeImageAdapter {
    /** What a call was asked to make (empty while the agent has not said), or `undefined` when it is not a call of the image tool. */
    promptOf(name: string, input: unknown): string | undefined;
    report?: {
        method: string;
        /** The call and the file a message names, with the folder that file has to be in. The path is not to be trusted; nothing for one outside the session's folders. */
        read(params: unknown, session: ImageSession): { toolCallId: string; path?: string; root?: string } | undefined;
    };
    /** The folder the images of the session appear in, directly. */
    folder?(session: ImageSession): string | undefined;
    /** What the agent is told where native sub-agents are off, when it makes images with one. */
    subagentNote?: string;
}

type ToolEvent = Extract<EngineEvent, { type: 'tool' }>;

/** The name the app draws as an image (`isImageGenerationTool`), the same as of `image_generate`. */
export const IMAGE_ITEM = 'image_generation';

const NO_IMAGE = 'No image came back';

/** How often the folder is looked at while the agent talks. */
const LOOK_EVERY_MS = 500;

/**
 * Makes the calls of an agent's own image tool in one turn what every other image is in the stream: an `image_generation` call with its prompt, which runs until its image is here. One per turn.
 */
export class NativeImages {
    private calls = new Map<string, { event: ToolEvent; settled: boolean }>();
    /** The files that were there before the turn or belong to a call already, and those seen once, which may still be written. */
    private taken = new Set<string>();
    private seen = new Set<string>();
    private lookedAt = 0;

    private constructor(
        private adapter: NativeImageAdapter,
        private session: ImageSession,
        private folder: string | undefined
    ) {}

    static async open(adapter: NativeImageAdapter, session: ImageSession): Promise<NativeImages> {
        const images = new NativeImages(adapter, session, adapter.folder?.(session));

        if (images.folder) for (const file of await imageFilesIn(images.folder)) images.taken.add(keyOf(file));

        return images;
    }

    /** The event as the stream shows it. A call that says it is done goes on while its image is not here. */
    event(event: EngineEvent): EngineEvent {
        if (event.type !== 'tool') return event;

        const known = this.calls.get(event.toolCallId);
        const prompt = this.adapter.promptOf(event.name, event.input);

        if (!known && prompt === undefined) return event;

        const { output: _, ...rest } = event;
        const shown: ToolEvent = {
            ...rest,
            name: IMAGE_ITEM,
            input: prompt ? { prompt } : (known?.event.input ?? { prompt: '' }),
        };

        if (known?.settled) {
            shown.state = known.event.state;
            if (known.event.error !== undefined) shown.error = known.event.error;
        } else if (event.state === 'done') {
            if (event.images?.length) return this.settle({ ...shown, state: 'done' });

            shown.state = 'running';
        }

        this.calls.set(event.toolCallId, { event: shown, settled: known?.settled || event.state === 'error' });

        return shown;
    }

    /** A message that names the image of a call (`NativeImageAdapter.report`). */
    async report(params: unknown): Promise<EngineEvent[]> {
        const named = this.adapter.report?.read(params, this.session);
        const call = named && this.calls.get(named.toolCallId);

        if (!call || call.settled) return [];

        const image = named.path && named.root ? await readImageFile(named.path, named.root) : undefined;

        return [
            this.settle(
                image
                    ? { ...call.event, state: 'done', images: [image] }
                    : { ...call.event, state: 'error', error: 'The image could not be read' }
            ),
        ];
    }

    /** Looks for new files in the folder of the session, for the calls that wait. `last` takes a file that was not seen before too: nothing writes it any more. */
    async look(last = false): Promise<EngineEvent[]> {
        const waiting = [...this.calls.values()].filter(call => !call.settled);

        if (!this.folder || waiting.length === 0 || (!last && Date.now() - this.lookedAt < LOOK_EVERY_MS)) return [];

        this.lookedAt = Date.now();

        const images: ToolImageData[] = [];

        for (const file of await imageFilesIn(this.folder)) {
            const key = keyOf(file);

            if (this.taken.has(key)) continue;

            if (!last && !this.seen.has(key)) {
                this.seen.add(key);
                continue;
            }

            this.taken.add(key);

            const image = await readImageFile(file.path, this.folder);

            if (image) images.push(image);
        }

        // Nothing says which call made which file, so they go to the calls in order, and what is left over to the last of them.
        return waiting.slice(0, images.length).map(({ event }, index) =>
            this.settle({
                ...event,
                state: 'done',
                images: index === waiting.length - 1 ? images.slice(index, index + MAX_TOOL_IMAGES) : [images[index]!],
            })
        );
    }

    /** The turn is over: the calls whose image never came say so. */
    async finish(): Promise<EngineEvent[]> {
        const found = await this.look(true);
        const lost = [...this.calls.values()].filter(call => !call.settled);

        return [...found, ...lost.map(({ event }) => this.settle({ ...event, state: 'error', error: NO_IMAGE }))];
    }

    private settle(event: ToolEvent): ToolEvent {
        const { images: _, ...kept } = event;

        // The bytes are the writer's from here on.
        this.calls.set(event.toolCallId, { event: kept, settled: true });

        return event;
    }
}

const keyOf = ({ path, version }: { path: string; version: string }) => `${path}\n${version}`;
