import { conflict, unavailable } from '../errors';

import type { HostedBrowserReply } from '@clowdy/protocol';

/** How long an unread frame may be replaced by newer ones before the capture pauses. */
const STALLED_MS = 100;

/** The part of the page a frame shows, in the page's CSS pixels. */
export interface HostedBrowserCrop {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface HostedBrowserFrame {
    /** Increases through the life of the tab, also across subscriptions. Gaps are frames the consumer was too slow for. */
    sequence: number;
    /** Names the page and geometry that input is meant for. Clicks and scrolls return it, and an outdated one is refused. */
    revision: number;
    /** How `data` is encoded. Consumers must check it: another encoder can replace the first one. */
    format: 'jpeg';
    data: Buffer;
    url: string;
    favicon?: string;
    controls: NonNullable<NonNullable<HostedBrowserReply['frame']>['controls']>;
    crop: HostedBrowserCrop;
}

export interface HostedBrowserCapture {
    /** Has Chromium encode one of every so many painted frames. Above 1 it can also skip the last change of a page, and a still page shows up about a second late. */
    everyNthFrame?: number;
}

/** Actions of a live tab. `open` navigates it: a stream never launches a browser. */
export type HostedBrowserControl = import('@clowdy/protocol/hostedBrowserStream').HostedBrowserStreamControl;

/** A frame as Chromium sent it. It is decoded only when the consumer takes it. */
export interface CapturedFrame {
    sequence: number;
    revision: number;
    url: string;
    data: string;
    crop: HostedBrowserCrop;
}

interface StreamSource {
    /** Resolves to nothing for a frame that no longer matches the page. */
    present(captured: CapturedFrame): Promise<HostedBrowserFrame | undefined>;
    control(request: HostedBrowserControl, revision: number | undefined, admit: () => void): Promise<void>;
    /** Stops the capture while the consumer is behind. `resume` sends the page as it is by then. */
    pause(): void;
    resume(): void;
    /** Throws once the viewer lost its access. Runs before each action and before each frame is handed over. */
    assertCurrent?(): void;
    /** The consumer took a frame, acted or left. */
    active(): void;
    closed(stream: HostedBrowserStream): void;
}

/** One viewer of a tab. It holds at most one frame that the consumer has not taken: the newest. */
export class HostedBrowserStream implements AsyncIterableIterator<HostedBrowserFrame, undefined> {
    #latest?: CapturedFrame;
    #unreadSince = 0;
    #paused = false;
    #wake?: () => void;
    #reading = false;
    readonly #ended = new AbortController();
    /** Aborted when the stream closes, for a consumer that is not waiting for a frame. */
    readonly ended = this.#ended.signal;
    #failure?: Error;

    constructor(
        private readonly source: StreamSource,
        private readonly signals: AbortSignal[]
    ) {
        for (const signal of signals) signal.addEventListener('abort', this.close, { once: true });
        if (signals.some(signal => signal.aborted)) this.close();
    }

    get closed(): boolean {
        return this.ended.aborted;
    }

    /** Whether the consumer fell behind, so nothing is captured until it reads again. */
    get paused(): boolean {
        return this.#paused;
    }

    /** Whether the consumer is waiting for a frame, as a healthy one does on a still page. */
    get reading(): boolean {
        return this.#reading;
    }

    offer(captured: CapturedFrame): void {
        if (this.closed || this.#paused) return;
        const now = performance.now();
        if (!this.#latest) this.#unreadSince = now;
        this.#latest = captured;
        this.#wake?.();
        if (now - this.#unreadSince <= STALLED_MS) return;
        this.#paused = true;
        this.source.pause();
    }

    /** Drops the waiting frame when the page's geometry changes. */
    discard(): void {
        this.#latest = undefined;
    }

    async next(): Promise<IteratorResult<HostedBrowserFrame, undefined>> {
        if (this.closed) return this.#end();
        if (this.#reading) throw conflict('The browser stream is already waiting for a frame');
        this.#reading = true;
        this.source.active();
        if (this.#paused) {
            this.#paused = false;
            this.#latest = undefined;
            this.source.resume();
        }
        try {
            while (!this.closed) {
                const captured = this.#latest;
                this.#latest = undefined;
                if (!captured) {
                    await new Promise<void>(resolve => {
                        this.#wake = resolve;
                    });
                    continue;
                }
                const frame = await this.source.present(captured);
                this.source.assertCurrent?.();
                if (frame && !this.closed) return { done: false, value: frame };
            }
        } catch (error) {
            if (!this.closed) {
                this.close();
                throw error;
            }
        } finally {
            this.#reading = false;
        }
        return this.#end();
    }

    #end(): IteratorReturnResult<undefined> {
        if (this.#failure) throw this.#failure;
        return { done: true, value: undefined };
    }

    /** Closes the stream with an error for its consumer. */
    fail(error: Error): void {
        if (this.closed) return;
        this.#failure = error;
        this.close();
    }

    /** Runs after earlier actions of the tab, and never waits for a frame. A failed action leaves the tab open. */
    async control(request: HostedBrowserControl, revision?: number): Promise<void> {
        this.#admit();
        this.source.active();
        await this.source.control(request, revision, this.#admit);
    }

    #admit = (): void => {
        if (this.closed) throw unavailable('The browser stream has closed');
        this.source.assertCurrent?.();
    };

    close = (): void => {
        if (this.closed) return;
        this.#ended.abort();
        this.#latest = undefined;
        for (const signal of this.signals) signal.removeEventListener('abort', this.close);
        this.#wake?.();
        this.source.closed(this);
        this.source.active();
    };

    async return(): Promise<IteratorResult<HostedBrowserFrame, undefined>> {
        this.close();
        return { done: true, value: undefined };
    }

    [Symbol.asyncIterator](): this {
        return this;
    }
}
