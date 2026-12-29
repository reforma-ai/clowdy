import { ImageFailure } from './image-run';

import type { ToolImageData } from '@clowdy/protocol';
import type { AgentRegistry } from '../engine/acp/registry';
import type { ImageFailureReason, ImageRequest } from './image-run';
import type { ProvidersService } from './service';
import type { Provider } from './types';

/** An image takes a provider 25 s to a minute; one that takes this long has hung. */
const RUN_TIMEOUT_MS = 180_000;

/** What a run may take beyond its limit to end its program and clean up after itself. */
const GRACE_MS = 15_000;

/** Why no image came, as one sentence for the person and the agent. */
export class ImageGenerationError extends Error {}

export interface ImageProviderRef {
    id: string;
    name: string;
    /** The name of the provider that was asked first and failed. */
    fallbackFrom?: string;
}

export interface GeneratedImages {
    provider: ImageProviderRef;
    /** One for each variant that came: at least one. */
    images: ToolImageData[];
}

export interface ImageGenerationOptions {
    agents: Pick<AgentRegistry, 'imageProviders' | 'imageGeneration' | 'probeTarget'>;
    providers: Pick<ProvidersService, 'signedIn' | 'readNow'>;
    /** How long one image of one provider may take: 3 minutes. */
    timeoutMs?: number;
}

const FAILURES: Record<ImageFailureReason, (name: string) => string> = {
    unavailable: name => `${name} is not installed or is turned off`,
    signed_out: name => `${name} is not signed in`,
    limit: name => `${name} has reached its usage limit`,
    failed: name => `${name} could not make the image`,
    timed_out: name => `${name} took too long to make the image`,
    refused: name => `${name} declined the image because of its content policy`,
};

/**
 * Generates images for an agent that cannot, with the sign-in of a provider that can (`Provider.images`), as the person chose (`agents.setImageGeneration`). It asks the providers of this
 * daemon, so a remote device and a hosted run use their own.
 */
export class ImageGeneration {
    readonly #options: ImageGenerationOptions;
    readonly #stopper = new AbortController();

    constructor(options: ImageGenerationOptions) {
        this.#options = options;
    }

    /** Whether the person left image generation on. */
    get enabled(): boolean {
        return this.#options.agents.imageGeneration().mode !== 'off';
    }

    /** Ends the runs that are going on, and refuses new ones. */
    stop(): void {
        this.#stopper.abort();
    }

    /**
     * Makes `count` images of one request. `onProvider` hears who is asked, before each provider starts. After a failure the chosen fallback is asked once; not after a refusal of the
     * content, which is no fault of the provider. Rejects with an `ImageGenerationError`, or with the reason of `signal`.
     */
    async generate(
        { count, ...request }: ImageRequest & { count: number },
        signal: AbortSignal,
        onProvider: (provider: ImageProviderRef) => void
    ): Promise<GeneratedImages> {
        const stop = AbortSignal.any([signal, this.#stopper.signal]);
        const { candidates, missing } = await this.#candidates(request.references.length > 0);
        const failed: { name: string; reason: ImageFailureReason }[] = missing
            ? [{ name: missing, reason: 'unavailable' }]
            : [];

        stop.throwIfAborted();

        for (const provider of candidates) {
            const { id, name } = provider.spec;
            const ref = { id, name, ...(failed[0] && { fallbackFrom: failed[0].name }) };

            try {
                if (!(await this.#ready(id, true))) {
                    const target = await this.#options.agents.probeTarget(id);

                    throw new ImageFailure(target ? 'signed_out' : 'unavailable');
                }

                stop.throwIfAborted();
                onProvider(ref);

                return { provider: ref, images: await this.#variants(provider, request, count, stop) };
            } catch (error) {
                stop.throwIfAborted();
                if (!(error instanceof ImageFailure)) throw error;

                failed.push({ name, reason: error.reason });
                if (error.reason === 'refused') break;
            }
        }

        throw new ImageGenerationError(failed.map(({ name, reason }) => FAILURES[reason](name)).join(', and '));
    }

    /** Who to ask, in order: the chosen provider, or the first that is ready, and then the fallback. Automatic takes the fallback first only when no other is ready, so it stays a second try. `missing` is a chosen provider this daemon no longer has: the choice is the person's, so only the fallback stands in for it. */
    async #candidates(edits: boolean): Promise<{ candidates: Provider[]; missing?: string }> {
        const choice = this.#options.agents.imageGeneration();

        if (choice.mode === 'off') throw new ImageGenerationError('Image generation is turned off');

        const able = this.#options.agents.imageProviders().filter(provider => !edits || provider.images!.edits);
        const fallback = able.find(provider => provider.spec.id === choice.fallback);
        const first =
            choice.mode === 'provider'
                ? able.find(provider => provider.spec.id === choice.provider)
                : await this.#firstReady([
                      ...able.filter(provider => provider !== fallback),
                      ...(fallback ? [fallback] : []),
                  ]);
        const candidates = [...new Set([first, fallback])].filter(provider => provider !== undefined);

        if (choice.mode === 'automatic' && !first) {
            throw new ImageGenerationError(
                `No agent that can ${edits ? 'edit' : 'generate'} images is signed in: sign in to ${new Intl.ListFormat('en', { type: 'disjunction' }).format(able.map(provider => provider.spec.name))}`
            );
        }

        return { candidates, ...(choice.mode === 'provider' && !first && { missing: choice.provider }) };
    }

    /** The first that is ready by the last reads; when none is, the accounts are read again, since somebody may have signed in meanwhile. */
    async #firstReady(providers: readonly Provider[]): Promise<Provider | undefined> {
        for (const again of [false, true]) {
            const ready = await Promise.all(providers.map(provider => this.#ready(provider.spec.id, again)));
            const first = providers.find((_, index) => ready[index]);

            if (first) return first;
        }

        return undefined;
    }

    async #ready(id: string, again: boolean): Promise<boolean> {
        const { agents, providers } = this.#options;

        if (!(await agents.probeTarget(id))) return false;
        if (await providers.signedIn(id)) return true;
        if (!again) return false;

        await providers.readNow(id);

        return providers.signedIn(id);
    }

    /** A run for each variant, at the same time. The ones that came count; when none did, the reason is a refusal if there was one, else the first. */
    async #variants(
        provider: Provider,
        request: ImageRequest,
        count: number,
        signal: AbortSignal
    ): Promise<ToolImageData[]> {
        const results = await Promise.allSettled(
            Array.from({ length: count }, () => this.#one(provider, request, signal))
        );

        signal.throwIfAborted();

        const images = results.flatMap(result => (result.status === 'fulfilled' ? [result.value] : []));

        if (images.length > 0) return images;

        const reasons = results.flatMap(result => (result.status === 'rejected' ? [result.reason] : []));

        throw reasons.find(reason => reason instanceof ImageFailure && reason.reason === 'refused') ?? reasons[0];
    }

    async #one(provider: Provider, request: ImageRequest, signal: AbortSignal): Promise<ToolImageData> {
        const timeoutMs = this.#options.timeoutMs ?? RUN_TIMEOUT_MS;
        const target = await this.#options.agents.probeTarget(provider.spec.id);

        if (!target) throw new ImageFailure('unavailable');

        const late = AbortSignal.timeout(timeoutMs + GRACE_MS);

        try {
            return await provider.images!.run(request, target, AbortSignal.any([signal, late]), timeoutMs);
        } catch (error) {
            signal.throwIfAborted();
            if (late.aborted) throw new ImageFailure('timed_out');
            if (error instanceof ImageFailure) throw error;

            console.warn(`[clowdy] ${provider.spec.name} made no image:`, error);
            throw new ImageFailure('failed');
        }
    }
}
