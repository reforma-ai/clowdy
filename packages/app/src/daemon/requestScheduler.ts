export type FetchRequest = (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>;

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
        /^\/v1\/(projects\/info|skills(?:\/briefback(?:\/update)?)?|mcp|agents(?:\/[^/]+\/models)?|servers|github(?:\/app)?|gitlab|tools|git\/(?:github|gitlab)\/account|git\/clone-target)$/.test(
            path
        ) ||
        /^\/v1\/projects\/[^/]+\/(?:docs|files|worktrees|chats\/[^/]+\/pull-requests|git(?:\/(?:status|head|changes|file|viewed|pull-request|pull-request-title|pull-request-ci|pull-requests|branches|github-access))?|fs\/(?:list|find))$/.test(
            path
        )
    )
        return 'metadata';
    return 'foreground';
}

type BackgroundClass = 'metadata' | 'bulk';

interface Target {
    active: Record<BackgroundClass, number>;
    waiting: Record<BackgroundClass, Set<() => void>>;
}

const CLASS_LIMIT: Record<BackgroundClass, number> = { metadata: 2, bulk: 1 };
/** Chromium opens at most six HTTP/1.1 connections per origin. With the feed, two background
 * connections leave three for foreground, control and a command at once (CLO-745 final matrix). */
const TARGET_LIMIT = 2;

function canAdmit(target: Target, kind: BackgroundClass): boolean {
    const total = target.active.metadata + target.active.bulk;
    return total < TARGET_LIMIT && target.active[kind] < CLASS_LIMIT[kind];
}

/** Bulk is offered a free slot first, so a stream of metadata cannot keep a download out;
 * bulk never holds more than one, so metadata always keeps the other. FIFO within a class. */
function pump(target: Target): void {
    for (const kind of ['bulk', 'metadata'] as const) {
        for (const admit of target.waiting[kind]) {
            if (!canAdmit(target, kind)) break;
            admit();
        }
    }
}

/** CLO-744's two metadata permits and one bulk permit share two connections per target, which
 * leaves room for foreground/control and the feed. Bulk is streamed, never buffered here. Each
 * wrapper belongs to one authenticated transport; origins within it have independent FIFO lanes.
 */
export function scheduleMetadataReads(
    fetchImpl: FetchRequest,
    timeoutMs = 30_000,
    consume: (response: Response) => Response = response => response,
    maxWaiting = 64,
    bulkTimeoutMs = 300_000
): FetchRequest {
    const targets = new Map<string, Target>();
    return async (input, init) => {
        const url = new URL(String(input));
        const kind = classifyRequest(url.pathname, init?.method ?? 'GET', new Headers(init?.headers).get('accept'));
        if (kind !== 'metadata' && kind !== 'bulk') return fetchImpl(input, init);
        const key = url.origin;
        let target = targets.get(key);
        if (!target) {
            target = { active: { metadata: 0, bulk: 0 }, waiting: { metadata: new Set(), bulk: new Set() } };
            targets.set(key, target);
        }
        const state = target;
        const waiting = state.waiting[kind];
        if (!canAdmit(state, kind) && waiting.size >= maxWaiting) {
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
            if (admitted) state.active[kind]--;
            pump(state);
            const idle = !state.active.metadata && !state.active.bulk;
            if (idle && !state.waiting.metadata.size && !state.waiting.bulk.size) targets.delete(key);
        };
        try {
            await new Promise<void>((resolve, reject) => {
                const abort = () => {
                    waiting.delete(admit);
                    signal.removeEventListener('abort', abort);
                    reject(signal.reason);
                };
                const admit = () => {
                    waiting.delete(admit);
                    signal.removeEventListener('abort', abort);
                    state.active[kind]++;
                    admitted = true;
                    resolve();
                };
                signal.addEventListener('abort', abort, { once: true });
                if (signal.aborted) abort();
                else {
                    waiting.add(admit);
                    pump(state);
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
