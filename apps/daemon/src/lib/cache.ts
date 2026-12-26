/** What a cache asks `load` for: the value, and how long it is kept (0: not at all). */
export interface Loaded<V> {
    value: V;
    keepMs: number;
    /** Optional extra duration past `keepMs` during which stale-while-revalidate may serve the kept value while refreshing. */
    staleMs?: number;
}

export interface StaleWhileRevalidateOptions<V> {
    /** How long past `keepMs` a kept value may still be returned while one background refresh runs. */
    staleMs: number;
    /** Optional caller abort signal, honored only when waiting on a cold miss (never cancels a background refresh). */
    signal?: AbortSignal;
    /** Optional retry backoff after a failed background refresh so offline/rate-limited calls do not hammer on every read. */
    retryDelayMs?: number;
    /** Called when a background refresh finishes and updates the cache. */
    onRefresh?: (value: V) => void;
    /** Called when a background refresh produces a value that should evict the stale entry (e.g. `keepMs === 0`). */
    evictOnZeroKeep?: boolean;
}

interface KeptEntry<V> {
    value: V;
    until: number;
    staleUntil: number;
}

/**
 * Values kept for a time, by key, each loaded once at a time however many ask meanwhile. A load that throws keeps nothing and fails everyone who waited for it, so the next
 * ask loads again. At most `limit` values are kept; the oldest goes first.
 */
export class TtlCache<V> {
    readonly #kept = new Map<string, KeptEntry<V>>();
    readonly #pending = new Map<string, Promise<V>>();
    readonly #refreshing = new Map<string, { generation: number; promise: Promise<void> }>();
    readonly #retryAfter = new Map<string, number>();
    readonly #isolated = new Map<
        string,
        { controller: AbortController; promise: Promise<V>; waiters: number; settled: boolean }
    >();
    readonly #limit: number;
    readonly #now: () => number;
    #generation = 0;

    constructor({ limit = 256, now = Date.now }: { limit?: number; now?: () => number } = {}) {
        this.#limit = limit;
        this.#now = now;
    }

    /** The value kept for `key`, else what `load` finds, loaded once for everyone who asks meanwhile. */
    get(key: string, load: () => Promise<Loaded<V>>): Promise<V> {
        const kept = this.#fresh(key);

        // The entry, not its value: a value that is `undefined` (no `gh` found) is kept as any other.
        if (kept) return Promise.resolve(kept.value);

        let pending = this.#pending.get(key);

        if (!pending) {
            pending = load()
                .then(({ value, keepMs, staleMs }) => {
                    if (keepMs > 0 && this.#pending.get(key) === pending) this.set(key, value, keepMs, staleMs);

                    return value;
                })
                .finally(() => {
                    if (this.#pending.get(key) === pending) this.#pending.delete(key);
                });
            this.#pending.set(key, pending);
        }

        return pending;
    }

    /** Shares a cancelable load until its last caller leaves; invalidated loads cannot refill the cache. */
    async getIsolated(key: string, load: (signal: AbortSignal) => Promise<Loaded<V>>, signal: AbortSignal): Promise<V> {
        signal.throwIfAborted();
        const kept = this.#fresh(key);
        if (kept) return kept.value;
        let shared = this.#isolated.get(key);
        if (!shared) {
            const controller = new AbortController();
            const entry = { controller, promise: undefined as unknown as Promise<V>, waiters: 0, settled: false };
            entry.promise = Promise.resolve()
                .then(() => {
                    controller.signal.throwIfAborted();
                    return load(controller.signal);
                })
                .then(({ value, keepMs, staleMs }) => {
                    controller.signal.throwIfAborted();
                    if (keepMs > 0 && this.#isolated.get(key) === entry) this.set(key, value, keepMs, staleMs);
                    return value;
                })
                .finally(() => {
                    entry.settled = true;
                    if (this.#isolated.get(key) === entry) this.#isolated.delete(key);
                });
            this.#isolated.set(key, entry);
            shared = entry;
        }
        const entry = shared;
        entry.waiters++;
        return new Promise<V>((resolve, reject) => {
            let done = false;
            const finish = (answer: () => void) => {
                if (done) return;
                done = true;
                signal.removeEventListener('abort', abort);
                entry.waiters--;
                if (entry.waiters === 0 && !entry.settled) {
                    if (this.#isolated.get(key) === entry) this.#isolated.delete(key);
                    entry.controller.abort();
                }
                answer();
            };
            const abort = () => finish(() => reject(signal.reason));
            signal.addEventListener('abort', abort, { once: true });
            entry.promise.then(
                value => finish(() => resolve(value)),
                error => finish(() => reject(error))
            );
            if (signal.aborted) abort();
        });
    }

    /**
     * Returns a fresh value at once; returns a stale value (within `staleMs`) at once while running at most one shared
     * background refresh; otherwise loads synchronously (sharing across concurrent callers). Any explicit `delete`/`clear`
     * drops both fresh and stale values and prevents an in-flight background refresh from writing back.
     */
    getStaleWhileRevalidate(
        key: string,
        load: (signal?: AbortSignal) => Promise<Loaded<V>>,
        options: StaleWhileRevalidateOptions<V>
    ): Promise<V> {
        const now = this.#now();
        const entry = this.#kept.get(key);

        if (entry !== undefined) {
            if (entry.until > now) return Promise.resolve(entry.value);

            if (entry.staleUntil > now) {
                const retryAt = this.#retryAfter.get(key) ?? 0;
                if (!this.#refreshing.has(key) && retryAt <= now) {
                    const generation = this.#generation;
                    const token = {
                        generation,
                        promise: Promise.resolve()
                            .then(() => load(undefined))
                            .then(loaded => {
                                if (this.#refreshing.get(key) !== token || this.#generation !== generation) return;
                                this.#retryAfter.delete(key);
                                if (loaded.keepMs > 0) {
                                    this.set(key, loaded.value, loaded.keepMs, loaded.staleMs ?? options.staleMs);
                                    options.onRefresh?.(loaded.value);
                                } else if (options.evictOnZeroKeep) {
                                    this.#kept.delete(key);
                                }
                            })
                            .catch(() => {
                                if (this.#refreshing.get(key) === token && this.#generation === generation) {
                                    const delay = options.retryDelayMs ?? 10_000;
                                    if (delay > 0) this.#retryAfter.set(key, this.#now() + delay);
                                }
                            })
                            .finally(() => {
                                if (this.#refreshing.get(key) === token) this.#refreshing.delete(key);
                            }),
                    };
                    this.#refreshing.set(key, token);
                }
                return Promise.resolve(entry.value);
            }

            this.#kept.delete(key);
        }

        const withStale = async (signal?: AbortSignal): Promise<Loaded<V>> => {
            const loaded = await load(signal);
            return loaded.keepMs > 0 ? { ...loaded, staleMs: loaded.staleMs ?? options.staleMs } : loaded;
        };

        return options.signal
            ? this.getIsolated(key, signal => withStale(signal), options.signal)
            : this.get(key, () => withStale(undefined));
    }

    /** Waits for an in-flight background refresh for `key`, if any (useful in tests and benchmarks). */
    refreshing(key: string): Promise<void> | undefined {
        return this.#refreshing.get(key)?.promise;
    }

    /** The value kept for `key`, if it is still fresh. */
    peek(key: string): V | undefined {
        return this.#fresh(key)?.value;
    }

    /** The value kept for `key`, whether fresh or still within its stale window. */
    peekStale(key: string): V | undefined {
        const entry = this.#kept.get(key);
        if (entry === undefined) return undefined;
        if (entry.staleUntil > this.#now()) return entry.value;
        this.#kept.delete(key);
        return undefined;
    }

    set(key: string, value: V, keepMs: number, staleMs = 0): void {
        this.#kept.delete(key);
        this.#retryAfter.delete(key);

        while (this.#kept.size >= this.#limit) this.#kept.delete(this.#kept.keys().next().value as string);

        const now = this.#now();
        const until = now + keepMs;
        this.#kept.set(key, { value, until, staleUntil: until + Math.max(0, staleMs) });
    }

    delete(key: string): void {
        this.#kept.delete(key);
        this.#pending.delete(key);
        this.#refreshing.delete(key);
        this.#retryAfter.delete(key);
        this.#isolated.delete(key);
    }

    /** All keys currently tracked (kept, in-flight, or refreshing). */
    keys(): Set<string> {
        const all = new Set<string>();
        for (const key of this.#kept.keys()) all.add(key);
        for (const key of this.#pending.keys()) all.add(key);
        for (const key of this.#refreshing.keys()) all.add(key);
        for (const key of this.#isolated.keys()) all.add(key);
        return all;
    }

    /** Forgets every value and every load in flight: a load that was started before is not kept when it ends, so the next ask loads again. */
    clear(): void {
        this.#generation++;
        this.#kept.clear();
        this.#pending.clear();
        this.#refreshing.clear();
        this.#retryAfter.clear();
        this.#isolated.clear();
    }

    /** The entry kept for `key` while it is fresh; one past both fresh and stale windows is dropped. */
    #fresh(key: string): KeptEntry<V> | undefined {
        const kept = this.#kept.get(key);

        if (kept === undefined) return undefined;

        const now = this.#now();
        if (kept.until > now) return kept;

        if (kept.staleUntil <= now) this.#kept.delete(key);

        return undefined;
    }
}
