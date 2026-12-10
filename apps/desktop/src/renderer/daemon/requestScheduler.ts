export type RequestClass = 'foreground' | 'control' | 'event' | 'metadata' | 'bulk';

/** Match protocol routes, never names embedded in ids or file query strings. */
export function classifyRequest(path: string, method = 'GET', accept: string | null = null): RequestClass {
    if (accept === 'text/event-stream' || path === '/v1/git/clone' || /^\/v1\/projects\/[^/]+\/git\/sync$/.test(path))
        return 'event';
    if (path === '/v1/health' || path === '/v1/commands') return 'control';
    if (
        ((method === 'GET' || method === 'POST') &&
            /^\/v1\/(projects|tasks)\/[^/]+\/attachments(?:\/[^/]+)?$/.test(path)) ||
        ((method === 'GET' || method === 'POST') &&
            /^\/v1\/projects\/[^/]+\/annotation-images(?:\/[^/]+)?$/.test(path)) ||
        (method === 'GET' && /^\/v1\/runs\/[^/]+\/items\/[^/]+\/images\/[^/]+$/.test(path)) ||
        ((method === 'GET' || method === 'PUT') && /^\/v1\/projects\/[^/]+\/fs\/file$/.test(path))
    )
        return 'bulk';
    if (method !== 'GET') return 'foreground';
    if (
        /^\/v1\/(projects\/info|skills(?:\/briefback(?:\/update)?)?|agents(?:\/[^/]+\/models)?|servers|github(?:\/app)?|gitlab|git\/(?:github|gitlab)\/account|git\/clone-target)$/.test(
            path
        ) ||
        /^\/v1\/projects\/[^/]+\/(?:docs|files|worktrees|git(?:\/(?:status|head|changes|file|viewed|pull-request|pull-requests|branches|github-access))?|fs\/(?:list|find))$/.test(
            path
        )
    )
        return 'metadata';
    return 'foreground';
}

interface Lane {
    active: number;
    waiting: Set<() => void>;
}

/** CLO-744's two metadata permits leave room for foreground/control and the feed.
 * Bulk has one independent permit and is never buffered here. Each wrapper belongs to
 * one authenticated transport; origins within it have independent FIFO lanes.
 */
export function scheduleMetadataReads(
    fetchImpl: typeof fetch,
    timeoutMs = 30_000,
    consume: (response: Response) => Response = response => response,
    maxWaiting = 64,
    bulkTimeoutMs = 300_000
): typeof fetch {
    const targets = new Map<string, Lane>();
    return async (input, init) => {
        const url = new URL(String(input));
        const kind = classifyRequest(url.pathname, init?.method ?? 'GET', new Headers(init?.headers).get('accept'));
        if (kind !== 'metadata' && kind !== 'bulk') return fetchImpl(input, init);
        const key = `${url.origin}/${kind}`;
        let lane = targets.get(key);
        if (!lane) {
            lane = { active: 0, waiting: new Set() };
            targets.set(key, lane);
        }
        const state = lane;
        const limit = kind === 'metadata' ? 2 : 1;
        if (state.active >= limit && state.waiting.size >= maxWaiting) {
            throw new DOMException('Transport queue is full', 'QuotaExceededError');
        }
        const deadline = new AbortController();
        const timer = setTimeout(
            () => deadline.abort(new DOMException('Transport deadline exceeded', 'TimeoutError')),
            kind === 'metadata' ? timeoutMs : bulkTimeoutMs
        );
        const signal = AbortSignal.any([deadline.signal, ...(init?.signal ? [init.signal] : [])]);
        let admitted = false;
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            clearTimeout(timer);
            if (admitted) state.active--;
            for (const admit of state.waiting) admit();
            if (!state.active && !state.waiting.size) targets.delete(key);
        };
        try {
            await new Promise<void>((resolve, reject) => {
                const abort = () => {
                    state.waiting.delete(admit);
                    signal.removeEventListener('abort', abort);
                    reject(signal.reason);
                };
                const admit = () => {
                    if (state.active >= limit) return;
                    state.waiting.delete(admit);
                    signal.removeEventListener('abort', abort);
                    state.active++;
                    admitted = true;
                    resolve();
                };
                signal.addEventListener('abort', abort, { once: true });
                if (signal.aborted) abort();
                else {
                    state.waiting.add(admit);
                    admit();
                }
            });
            signal.throwIfAborted();
            const response = await fetchImpl(input, { ...init, signal });
            if (kind === 'metadata') {
                // Only finite JSON metadata is buffered, as in CLO-744.
                const body = response.body ? await consume(response).arrayBuffer() : null;
                release();
                return new Response(body, {
                    status: response.status,
                    statusText: response.statusText,
                    headers: response.headers,
                });
            }
            if (!response.body) {
                release();
                return response;
            }
            const source = consume(response).body!;
            const reader = source.getReader();
            let output: ReadableStreamDefaultController<Uint8Array>;
            const finish = () => {
                signal.removeEventListener('abort', abort);
                release();
            };
            const abort = () => {
                output.error(signal.reason);
                void reader.cancel(signal.reason).catch(() => undefined);
                finish();
            };
            const body = new ReadableStream<Uint8Array>(
                {
                    start(controller) {
                        output = controller;
                        signal.addEventListener('abort', abort, { once: true });
                        if (signal.aborted) abort();
                    },
                    async pull(controller) {
                        try {
                            const chunk = await reader.read();
                            if (released) return;
                            if (chunk.done) {
                                finish();
                                controller.close();
                            } else controller.enqueue(chunk.value);
                        } catch (error) {
                            if (!released) controller.error(error);
                            finish();
                        }
                    },
                    cancel(reason) {
                        finish();
                        return reader.cancel(reason);
                    },
                },
                { highWaterMark: 0 }
            );
            return new Response(body, {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers,
            });
        } catch (error) {
            release();
            throw error;
        }
    };
}
