import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { classifyFailure } from '../engine/acp/failure';
import { imageExtension } from '../imageFiles';

import type { ToolImageData } from '@clowdy/protocol';
import type { GenerateTarget } from './recipe';

/*
 * What the image runs of the providers share: what is asked for, why a run gave no image, and the words of the prompt. A leaf like `recipe.ts`: it imports nothing of the providers.
 */

export const IMAGE_ASPECTS = ['square', 'landscape', 'portrait'] as const;

/** One image to make. `references` are images to change or follow, already checked. */
export interface ImageRequest {
    prompt: string;
    aspect?: (typeof IMAGE_ASPECTS)[number];
    references: readonly ToolImageData[];
}

/**
 * Why a run gave no image. `refused` is the provider's answer to the content; it is not asked again elsewhere. After every other reason the fallback may try.
 */
export type ImageFailureReason = 'unavailable' | 'signed_out' | 'limit' | 'failed' | 'timed_out' | 'refused';

export class ImageFailure extends Error {
    constructor(readonly reason: ImageFailureReason) {
        super(reason);
        this.name = 'ImageFailure';
    }
}

/** How a provider makes one image with the person's own sign-in (`Provider.images`). */
export interface ImageCapability {
    /** The place in the automatic order: the lowest that is ready is asked. */
    priority: number;
    /** It also takes images to change or follow. */
    edits?: true;
    /** One run of the program, one image. Rejects with an `ImageFailure`, or with the reason of `signal` once that fires, and by then the program is gone. */
    run(request: ImageRequest, target: GenerateTarget, signal: AbortSignal, timeoutMs: number): Promise<ToolImageData>;
}

const ASPECTS = { square: 'square, 1:1', landscape: 'landscape, 16:9', portrait: 'portrait, 9:16' } as const;

const REFUSED = 'IMAGE_REFUSED';

/** What a run is told. `files` are the names of the reference images in its working folder; empty when they are attached to the message. */
export function imagePrompt({ prompt, aspect, references }: ImageRequest, files: readonly string[] = []): string {
    const source =
        files.length > 0
            ? `Give these files in the current folder to the image generation tool as reference images: ${files.join(', ')}.`
            : 'The attached images are the reference images.';

    return [
        'Make exactly one image with your image generation tool, then stop. Use no other tool unless the image generation tool needs it, and ask no questions. If it fails, do not try again.',
        `If the content policy does not allow the image, reply with the single word ${REFUSED}.`,
        ...(references.length > 0 ? [source] : []),
        ...(aspect ? [`Aspect ratio: ${ASPECTS[aspect]}.`] : []),
        `What the image is to be:\n<image>\n${prompt}\n</image>`,
    ].join('\n');
}

/** Sorts what a run that made no image said: its answer, its events and its errors. */
export function imageFailureOf(said: string, agent: string): ImageFailure {
    if (said.includes(REFUSED) || /content[ _-]?policy|safety (?:system|polic)|moderation_blocked/i.test(said))
        return new ImageFailure('refused');

    const { code } = classifyFailure({ agent, text: said });

    if (code === 'not_logged_in' || code === 'auth_failed') return new ImageFailure('signed_out');
    if (code === 'usage_limit' || code === 'rate_limited' || code === 'billing') return new ImageFailure('limit');

    return new ImageFailure('failed');
}

/** The home folder the program of a run sees. */
export const homeOf = ({ env }: { env: Record<string, string | undefined> }): string =>
    env.HOME || env.USERPROFILE || homedir();

/** Runs `use` in a folder made for one run, with an empty `work` folder in it that holds only the reference images. The folder goes when the run ends, however it ends. */
export async function inImageFolder<T>(
    references: readonly ToolImageData[],
    use: (folder: { dir: string; cwd: string; files: string[] }) => Promise<T>
): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), 'clowdy-image-'));

    try {
        const cwd = join(dir, 'work');
        const files = references.map((image, index) => `reference-${index + 1}${imageExtension(image.mimeType)}`);

        await mkdir(cwd);
        await Promise.all(
            references.map((image, index) => writeFile(join(cwd, files[index]!), Buffer.from(image.data, 'base64')))
        );

        return await use({ dir, cwd, files });
    } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
}
