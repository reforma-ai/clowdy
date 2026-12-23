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
    readonly #isolated = new Map<string, Set<object>>();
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

    /** A cancelable load belongs to its caller, while completed values and invalidation remain shared. */
    async getIsolated(key: string, load: () => Promise<Loaded<V>>, signal: AbortSignal): Promise<V> {
        signal.throwIfAborted();
        const kept = this.#fresh(key);
        if (kept) return kept.value;
        const marker = {};
        let loads = this.#isolated.get(key);
        if (!loads) {
            loads = new Set();
            this.#isolated.set(key, loads);
        }
        loads.add(marker);
        try {
            const { value, keepMs } = await load();
            signal.throwIfAborted();
            if (keepMs > 0 && this.#isolated.get(key)?.has(marker)) this.set(key, value, keepMs);
            return value;
        } finally {
            loads.delete(marker);
            if (loads.size === 0 && this.#isolated.get(key) === loads) this.#isolated.delete(key);
        }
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
