/** What a cache asks `load` for: the value, and how long it is kept (0: not at all). */
export interface Loaded<V> {
    value: V;
    keepMs: number;
    /** How long past `keepMs` the value is held for `peekStale`: nobody is given it, but a conditional request (`If-None-Match`) can find it is still the answer. */
    staleMs?: number;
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
    readonly #isolated = new Map<
        string,
        { controller: AbortController; promise: Promise<V>; waiters: number; settled: boolean }
    >();
    readonly #limit: number;
    readonly #now: () => number;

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

    /** The value kept for `key`, if it is still fresh. */
    peek(key: string): V | undefined {
        return this.#fresh(key)?.value;
    }

    /** The value kept for `key`, whether fresh or only held for a conditional request. */
    peekStale(key: string): V | undefined {
        const entry = this.#kept.get(key);
        if (entry === undefined) return undefined;
        if (entry.staleUntil > this.#now()) return entry.value;
        this.#kept.delete(key);
        return undefined;
    }

    set(key: string, value: V, keepMs: number, staleMs = 0): void {
        this.#kept.delete(key);

        while (this.#kept.size >= this.#limit) this.#kept.delete(this.#kept.keys().next().value as string);

        const now = this.#now();
        const until = now + keepMs;
        this.#kept.set(key, { value, until, staleUntil: until + Math.max(0, staleMs) });
    }

    delete(key: string): void {
        this.#kept.delete(key);
        this.#pending.delete(key);
        this.#isolated.delete(key);
    }

    /** All keys currently tracked (kept or in flight). */
    keys(): Set<string> {
        const all = new Set<string>();
        for (const key of this.#kept.keys()) all.add(key);
        for (const key of this.#pending.keys()) all.add(key);
        for (const key of this.#isolated.keys()) all.add(key);
        return all;
    }

    /** Forgets every value and every load in flight: a load that was started before is not kept when it ends, so the next ask loads again. */
    clear(): void {
        this.#kept.clear();
        this.#pending.clear();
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
