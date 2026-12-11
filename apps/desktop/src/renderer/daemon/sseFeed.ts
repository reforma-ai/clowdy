import { SSE_EVENT, SSE_RESYNC_EVENT } from '@clowdy/protocol';

import { deliverEvent } from './interactiveSocket';
import { readSse } from './sse';

import type { ClowdyEvent } from '@clowdy/protocol';
import type { FeedStatus } from './transport';

/** Native event feed for a main-owned enrolled adapter. A resync ends the subscription so the caller takes a fresh snapshot. */
export class SseFeed {
    readonly #subscriptions = new Set<{ abort: () => void; stop: () => void }>();
    #closed = false;

    constructor(
        private readonly target: () => { url: string; headers: Record<string, string> },
        private readonly fetchImpl: typeof fetch,
        private readonly sleep: (ms: number) => Promise<void>
    ) {}

    subscribe(
        cursor: number,
        onEvent: (event: ClowdyEvent) => void,
        onStatus: (status: FeedStatus) => void
    ): () => void {
        if (this.#closed) return () => undefined;
        let stopped = false;
        let controller: AbortController;
        const subscription = {
            abort: () => controller?.abort(),
            stop: () => {
                stopped = true;
                subscription.abort();
                this.#subscriptions.delete(subscription);
            },
        };
        this.#subscriptions.add(subscription);
        void (async () => {
            let backoff = 500;
            while (!stopped) {
                controller = new AbortController();
                try {
                    const { url, headers } = this.target();
                    const response = await this.fetchImpl(`${url}?cursor=${cursor}`, {
                        headers: { ...headers, accept: 'text/event-stream' },
                        signal: controller.signal,
                        redirect: 'error',
                    });
                    if (stopped || controller.signal.aborted) {
                        await response.body?.cancel();
                        if (stopped) return;
                        continue;
                    }
                    if (response.status === 410) {
                        await response.body?.cancel();
                        subscription.stop();
                        onStatus('resync');
                        return;
                    }
                    if (!response.ok || !response.body) {
                        await response.body?.cancel();
                        throw new Error('Event feed unavailable');
                    }
                    onStatus('connected');
                    backoff = 500;
                    for await (const frame of readSse(response.body, 30_000, controller.signal)) {
                        if (stopped || controller.signal.aborted) break;
                        if (frame.event === SSE_RESYNC_EVENT) {
                            subscription.stop();
                            onStatus('resync');
                            return;
                        }
                        if (frame.event !== SSE_EVENT) continue;
                        const event = JSON.parse(frame.data) as ClowdyEvent;
                        if (!Number.isSafeInteger(event.cursor) || event.cursor <= cursor || !event.data) continue;
                        deliverEvent(event, onEvent);
                        cursor = event.cursor;
                    }
                } catch {
                    // The next attempt resumes from the last event applied, never from another machine.
                }
                if (stopped) return;
                onStatus('reconnecting');
                await this.sleep(backoff);
                backoff = Math.min(backoff * 2, 10_000);
            }
        })();
        return subscription.stop;
    }

    reset(): void {
        for (const subscription of this.#subscriptions) subscription.abort();
    }

    close(): void {
        this.#closed = true;
        for (const subscription of this.#subscriptions) subscription.stop();
    }
}
