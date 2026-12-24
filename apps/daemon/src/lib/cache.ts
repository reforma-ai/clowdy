/** What a cache asks `load` for: the value, and how long it is kept (0: not at all). */
export interface Loaded<V> {
    value: V;
    keepMs: number;
}

/**
 * Values kept for a time, by key, each loaded once at a time however many ask meanwhile. A load that throws keeps nothing and fails everyone who waited for it, so the next
 * ask loads again. At most `limit` values are kept; the oldest goes first.
 */
export class TtlCache<V> {
    readonly #kept = new Map<string, { value: V; until: number }>();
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
                .then(({ value, keepMs }) => {
                    if (keepMs > 0 && this.#pending.get(key) === pending) this.set(key, value, keepMs);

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
                .then(({ value, keepMs }) => {
                    controller.signal.throwIfAborted();
                    if (keepMs > 0 && this.#isolated.get(key) === entry) this.set(key, value, keepMs);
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

    /** The value kept for `key`, if it is still good. */
    peek(key: string): V | undefined {
        return this.#fresh(key)?.value;
    }

    set(key: string, value: V, keepMs: number): void {
        this.#kept.delete(key);

        while (this.#kept.size >= this.#limit) this.#kept.delete(this.#kept.keys().next().value as string);

        this.#kept.set(key, { value, until: this.#now() + keepMs });
    }

    delete(key: string): void {
        this.#kept.delete(key);
        this.#pending.delete(key);
        this.#isolated.delete(key);
    }

    /** Forgets every value and every load in flight: a load that was started before is not kept when it ends, so the next ask loads again. */
    clear(): void {
        this.#kept.clear();
        this.#pending.clear();
        this.#isolated.clear();
    }

    /** The entry kept for `key` while it is good; one that has run out is dropped. */
    #fresh(key: string): { value: V; until: number } | undefined {
        const kept = this.#kept.get(key);

        if (kept === undefined) return undefined;

        if (kept.until > this.#now()) return kept;

        this.#kept.delete(key);

        return undefined;
    }
}
