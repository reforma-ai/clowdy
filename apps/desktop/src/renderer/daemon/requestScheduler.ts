/** Metadata reads share Chromium's six HTTP/1 connections with chat and its event feed.
 * Admit only two at once, retaining the permit until the body has arrived. Writes and
 * streams keep their own cancellation and retry contracts and never enter this queue.
 */
export function scheduleMetadataReads(
    fetchImpl: typeof fetch,
    timeoutMs = 30_000,
    consume: (response: Response) => Response = response => response
): typeof fetch {
    let active = 0;
    const waiting = new Set<() => void>();
    return async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (
            (init?.method ?? 'GET') !== 'GET' ||
            new Headers(init?.headers).get('accept') === 'text/event-stream' ||
            !/\/(git(?:hub|lab)?|info|skills|agents|docs|servers|files|worktrees)(\/|$)/.test(path)
        )
            return fetchImpl(input, init);

        // Include queue time: an obsolete read must not wait indefinitely behind a slow remote.
        const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(init?.signal ? [init.signal] : [])]);
        await new Promise<void>((resolve, reject) => {
            const abort = () => {
                waiting.delete(admit);
                reject(signal.reason);
            };
            const admit = () => {
                if (active >= 2) return;
                waiting.delete(admit);
                signal.removeEventListener('abort', abort);
                active++;
                resolve();
            };
            signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted) abort();
            else {
                waiting.add(admit);
                admit();
            }
        });
        try {
            signal.throwIfAborted();
            const response = await fetchImpl(input, { ...init, signal });
            // These endpoints return finite metadata, not event or file streams. Buffering
            // also releases the connection if a caller never consumes the returned response.
            const body = response.body ? await consume(response).arrayBuffer() : null;
            return new Response(body, {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers,
            });
        } finally {
            active--;
            for (const admit of waiting) admit();
        }
    };
}
