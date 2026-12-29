import { randomUUID } from 'node:crypto';
import { open, realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isTerminalRunStatus, MAX_TOOL_IMAGES, STOPPED_TOOL, STOPPED_TOOL_MESSAGE } from '@clowdy/protocol';
import { z } from 'zod';

import { getChat } from '../db/chats';
import { getItem } from '../db/items';
import { getRun, getRunWork } from '../db/runs';
import { MAX_GENERATED_IMAGE_BYTES, prepareToolImages, replaceToolImages } from '../db/toolImages';
import { recordImageOutputs } from '../domain/chatOutputs';
import { requireChat, rootChatOf } from '../domain/chats';
import { appendItem, updateItem } from '../domain/items';
import { workingFolder } from '../domain/places';
import { requireProject } from '../domain/projects';
import { placeInSpace } from '../domain/taskReferences';
import { IMAGE_ITEM } from '../engine/acp/native-images';
import { invalid } from '../errors';
import { makeFolders } from '../fs/content';
import { isBelow, locate, refuseGitPath } from '../fs/paths';
import { imageExtension, readImageFile } from '../imageFiles';
import { IMAGE_ASPECTS } from '../providers/image-run';
import { ImageGenerationError } from '../providers/images';
import { imageCopiesOf, keepImageCopy, pruneImageCopies } from './image-copies';
import { defineTool } from './tool-kit';

import type { Run, StreamItem, ToolImageData } from '@clowdy/protocol';
import type { AttachmentsService } from '../attachments/service';
import type { ToolDefinition } from '../engine/types';
import type { GeneratedImages, ImageGeneration, ImageProviderRef } from '../providers/images';
import type { Store } from '../store';
import type { ToolDeps } from './tool-kit';

/** What `image_generate` needs beside the store. A run whose agent has an image tool of its own gets none of it, and so no tool. */
export interface ImageToolDeps {
    generation: Pick<ImageGeneration, 'enabled' | 'generate'>;
    attachments: Pick<AttachmentsService, 'root' | 'pathOf' | 'sentIn'>;
}

const MAX_PROMPT = 16_000;
const IMAGE_ENDING = /\.(?:png|jpe?g|webp|gif)$/i;
/** Endings of images no provider makes: the file would not be what its name says. */
const OTHER_IMAGE_ENDING = /\.(?:svg|ico|icns|avif|heic|bmp|tiff?|pdf)$/i;
const ENDINGS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];

interface Call {
    store: Store;
    run: Run;
    chatId: string;
    rootChatId: string;
    images: ImageToolDeps;
    dataDir: string;
}

const absolute = ({ store, run, chatId }: Call, path: string): string => {
    const chat = requireChat(store, chatId);

    return isAbsolute(path)
        ? path
        : resolve(workingFolder(requireProject(store, run.projectId), chat, getRunWork(store.db, run.id).cwd), path);
};

/** Reads one reference image: a file of this chat's messages (by its ID or its path), an image generated in this chat, or a file in a folder of the space. */
async function readReference(call: Call, text: string): Promise<ToolImageData> {
    const { store, run, chatId, rootChatId, images, dataDir } = call;
    const written = text.trim();
    const path = absolute(call, written);
    const { attachments } = images;
    const attachmentId = /^att_\w+$/.test(written)
        ? written
        : isBelow(attachments.root, path)
          ? relative(attachments.root, path).split(/[\\/]/)[0]
          : undefined;
    const copies = imageCopiesOf(dataDir, rootChatId);
    let file: { path: string; root: string } | undefined;

    if (attachmentId !== undefined) {
        const [record] = attachments.sentIn(chatId, [attachmentId]);

        if (!record) throw invalid(`"${text}" is not an attachment of this chat`);

        file = { path: attachments.pathOf(record), root: attachments.root };
    } else if (isBelow(copies, path)) {
        file = { path, root: copies };
    } else {
        const place = placeInSpace(store, requireProject(store, run.projectId), path);

        if (!place) throw invalid(`"${text}" is not in a folder of this space or an attachment of this chat`);

        file = { path, root: place.root };
    }

    const image = await readImageFile(file.path, file.root);

    if (!image) throw invalid(`"${text}" is not a PNG, JPEG, WebP or GIF image of at most 4 MB`);

    return image;
}

/** Where the images go: a path in a folder of the space without its ending, which only the image that comes can give. */
interface Target {
    folderId: string;
    root: string;
    /** Inside `root`, with forward slashes and no ending. */
    stem: string;
    /** The ending that was asked for. */
    ending?: string;
}

const numbered = (stem: string, index: number, count: number) => (count > 1 ? `${stem}-${index + 1}` : stem);

/** Settles the save path and refuses it when one of the files it may give is there already. */
async function targetOf(call: Call, save: string, count: number): Promise<Target> {
    const written = save.trim();

    if (/[\\/]$/.test(written)) throw invalid('The save path names a file, not a folder');
    if (OTHER_IMAGE_ENDING.test(written)) throw invalid('An image is saved as .png, .jpg, .webp or .gif');

    const place = placeInSpace(call.store, requireProject(call.store, call.run.projectId), absolute(call, written));

    if (!place) throw invalid(`"${save}" is not in a folder of this space`);

    refuseGitPath(place.path);

    const ending = IMAGE_ENDING.exec(place.path)?.[0];
    const target: Target = {
        folderId: place.folderId,
        root: await realpath(place.root),
        stem: ending ? place.path.slice(0, -ending.length) : place.path,
        ending: ending?.toLowerCase(),
    };
    const endings = ending ? [...new Set([ending, ...ENDINGS])] : ENDINGS;
    const candidates = [
        ...(ending ? [] : [target.stem]),
        ...Array.from({ length: count }, (_, index) =>
            endings.map(each => `${numbered(target.stem, index, count)}${each}`)
        ).flat(),
    ];

    for (const candidate of candidates) {
        const located = await locate(target.root, candidate, false);

        if (located.blockedBy) throw invalid(`${located.blockedBy} is a file, not a folder`);
        if (located.stat) throw invalid(`${candidate} already exists: choose another path`);
    }

    return target;
}

/** Writes one image. It never replaces a file, also not one that came while the image was made. */
async function saveImage(target: Target, image: ToolImageData, index: number, count: number) {
    const natural = imageExtension(image.mimeType);
    const ending = target.ending === '.jpeg' && natural === '.jpg' ? '.jpeg' : natural;
    const path = `${numbered(target.stem, index, count)}${ending}`;
    const folder = await locate(target.root, dirname(path) === '.' ? '' : dirname(path), true);

    if (folder.stat && !folder.stat.isDirectory()) throw invalid(`${dirname(path)} is a file, not a folder`);
    if (!folder.stat) await makeFolders(folder.base, folder.rest, path);

    const full = join(folder.real, basename(path));

    const handle = await open(full, 'wx');

    try {
        // Nothing is written until the new file is known to be inside the folder: a folder on the way may have become a link since it was looked at.
        if (!isBelow(target.root, await realpath(full))) throw invalid(`${path} leaves its folder`);

        await handle.writeFile(Buffer.from(image.data, 'base64'));
    } catch (error) {
        await rm(full, { force: true }).catch(() => undefined);
        throw error;
    } finally {
        await handle.close();
    }

    return { full, file: { folderId: target.folderId, path } };
}

interface Input {
    prompt: string;
    count: number;
    edits?: true;
    provider?: string;
    providerName?: string;
    fallbackFrom?: string;
}

function begin({ store, run }: Call, input: Input): StreamItem {
    return store.tx(() => {
        const current = getRun(store.db, run.id);

        if (!current || isTerminalRunStatus(current.status)) throw new Error('This run is no longer active');

        return appendItem(store, run.id, {
            kind: 'tool',
            toolCallId: randomUUID(),
            name: IMAGE_ITEM,
            input,
            state: 'running',
        });
    });
}

/** Changes the item while its call runs. An item that went meanwhile (its message was edited, its chat deleted) stays gone. */
function change(store: Store, item: StreamItem, body: (now: Extract<StreamItem['body'], { kind: 'tool' }>) => object) {
    return store.tx(() => {
        const current = getItem(store.db, item.runId, item.seq);

        if (current?.id !== item.id || current.body.kind !== 'tool' || current.body.state !== 'running') return false;

        updateItem(store, item.runId, item.seq, { ...current.body, ...body(current.body) });

        return true;
    });
}

const withProvider = ({ id, name, fallbackFrom }: ImageProviderRef) => ({
    provider: id,
    providerName: name,
    ...(fallbackFrom && { fallbackFrom }),
});

export function imageTools(deps: ToolDeps, run: Run): ToolDefinition[] {
    const { store, images } = deps;
    const chat = run.chatId ? getChat(store.db, run.chatId) : undefined;

    if (!images?.generation.enabled || !chat) return [];

    const call: Call = {
        store,
        run,
        chatId: chat.id,
        rootChatId: rootChatOf(store, chat).id,
        images,
        dataDir: deps.config.dataDir,
    };

    return [
        defineTool(
            'image_generate',
            'Generate an image, or change existing ones, with another agent the user is signed in to. The user sees the result in the chat. It takes up to a few minutes: give the shell command a timeout of 10 minutes.',
            z.object({
                prompt: z
                    .string()
                    .trim()
                    .min(1)
                    .max(MAX_PROMPT)
                    .describe('What the image shows, its style, and any text in it; with a reference, what to change'),
                reference: z
                    .array(z.string().trim().min(1).max(4096))
                    .max(MAX_TOOL_IMAGES)
                    .optional()
                    .describe(
                        'Images to change or follow: paths inside a folder of the space, or the ID or path of an attachment of this chat'
                    ),
                aspect: z.enum(IMAGE_ASPECTS).optional().describe('The shape of the image'),
                count: z.number().int().min(1).max(MAX_TOOL_IMAGES).default(1).describe('How many variants to make'),
                save: z
                    .string()
                    .trim()
                    .min(1)
                    .max(4096)
                    .optional()
                    .describe(
                        'Where to save the image, inside a folder of the space, when the task needs the file. An existing file is never replaced; the ending follows the image, and variants are numbered'
                    ),
            }),
            async ({ prompt, reference = [], aspect, count, save }, signal) => {
                // The choice can change while the session is open.
                if (!images.generation.enabled) throw invalid('Image generation is turned off');

                const references: ToolImageData[] = [];

                for (const path of reference) references.push(await readReference(call, path));

                const target = save === undefined ? undefined : await targetOf(call, save, count);

                signal.throwIfAborted();

                const item = begin(call, { prompt, count, ...(references.length > 0 && { edits: true as const }) });
                let result: GeneratedImages;

                try {
                    result = await images.generation.generate(
                        { prompt, aspect, references, count },
                        signal,
                        provider =>
                            void change(store, item, ({ input }) => ({
                                input: { ...(input as Input), ...withProvider(provider) },
                            }))
                    );
                    signal.throwIfAborted();
                } catch (error) {
                    const stopped = signal.aborted;
                    const said =
                        error instanceof ImageGenerationError ? error.message : 'The image could not be generated';

                    change(store, item, () => ({
                        state: 'error',
                        error: stopped ? STOPPED_TOOL : said,
                        ...(stopped && { errorMessage: STOPPED_TOOL_MESSAGE }),
                    }));

                    throw stopped || error instanceof ImageGenerationError ? error : new Error(said);
                }

                return settle(call, item, result, { prompt, count, target });
            },
            { cli: { positional: ['prompt'], stdin: 'prompt' } }
        ),
    ];
}

/** Saves what came, shows it in the item, lists it in the outputs, and says where it is. */
async function settle(
    call: Call,
    item: StreamItem,
    { provider, images }: GeneratedImages,
    { prompt, count, target }: { prompt: string; count: number; target?: Target }
) {
    const { store, run, rootChatId, dataDir } = call;
    const prepared = prepareToolImages(images, MAX_GENERATED_IMAGE_BYTES);

    if (!prepared) {
        const error = `${provider.name} returned an image that cannot be used`;

        change(store, item, () => ({ state: 'error', error }));
        throw new Error(error);
    }

    const notes: string[] = images.length < count ? [`Only ${images.length} of ${count} variants came`] : [];
    const placed: { path?: string; file?: { folderId: string; path: string } }[] = [];

    for (const [index, image] of images.entries()) {
        const saved =
            target &&
            (await saveImage(target, image, index, count).catch((error: Error) => {
                notes.push(`Not saved: ${error.message}`);

                return undefined;
            }));

        // An image that was paid for is never lost over a file: the conversation has it, and the agent gets a copy to look at.
        placed.push(
            saved
                ? { path: saved.full, file: saved.file }
                : { path: await keepImageCopy(dataDir, rootChatId, image).catch(() => undefined) }
        );
    }

    void pruneImageCopies(store, dataDir).catch(() => undefined);

    // Two variants can be the same image.
    const kept = prepared.flatMap(({ id, mimeType }, index) =>
        prepared.findIndex(other => other.id === id) === index ? [{ id, mimeType, file: placed[index]!.file }] : []
    );

    const shown = store.tx(() => {
        const done = change(store, item, () => ({
            state: 'done',
            images: kept.map(({ id, mimeType }) => ({ id, mimeType })),
        }));

        if (done) {
            replaceToolImages(store.db, item.id, prepared);
            recordImageOutputs(store, run.id, item.id, kept, prompt);
        }

        return done;
    });

    // The run was stopped, or the message went, while the files were written: they go too, since nothing shows them.
    if (!shown) {
        await Promise.all(placed.map(({ path }) => path && rm(path, { force: true }).catch(() => undefined)));
        throw new Error(STOPPED_TOOL);
    }

    return {
        provider: provider.name,
        images: placed.flatMap(({ path }) => (path ? [path] : [])),
        ...(notes.length > 0 && { note: [...new Set(notes)].join('. ') }),
    };
}
