import { makeAutoObservable, runInAction } from 'mobx';

interface CachedOrganizationIcon {
    cacheKey: string;
    url: string | null;
}

interface PendingOrganizationIconRead {
    cacheKey: string;
    token: number;
}

interface ScheduledRetry {
    cacheKey: string;
    attempts: number;
    timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_RETRY_DELAYS_MS = [1000, 3000, 10_000] as const;

export type OrganizationIconReader = (connectionId: string, teamId: string) => Promise<Blob | undefined>;

/**
 * Fetches and caches uploaded organization favicons as `blob:` URLs, keyed by `(connectionId, teamId)` and versioned by `iconUpdatedAt`.
 */
export class OrganizationIconsStore {
    private readonly cached = new Map<string, CachedOrganizationIcon>();
    readonly #reading = new Map<string, PendingOrganizationIconRead>();
    readonly #retries = new Map<string, ScheduledRetry>();
    #nextToken = 0;
    readonly #read: OrganizationIconReader;
    readonly #retryDelaysMs: readonly number[];

    constructor(read: OrganizationIconReader, retryDelaysMs: readonly number[] = DEFAULT_RETRY_DELAYS_MS) {
        this.#read = read;
        this.#retryDelaysMs = retryDelaysMs;
        makeAutoObservable(this);
    }

    static entryKey(connectionId: string, teamId: string): string {
        return `${connectionId}:${teamId}`;
    }

    async load(connectionId: string, teamId: string, cacheKey: string): Promise<void> {
        return this.#load(connectionId, teamId, cacheKey, 0);
    }

    async #load(connectionId: string, teamId: string, cacheKey: string, attempt: number): Promise<void> {
        const entryKey = OrganizationIconsStore.entryKey(connectionId, teamId);

        if (this.cached.get(entryKey)?.cacheKey === cacheKey) {
            this.#reading.delete(entryKey);
            this.#cancelRetry(entryKey);
            return;
        }

        if (this.#reading.get(entryKey)?.cacheKey === cacheKey) return;

        this.#cancelRetry(entryKey);
        const token = ++this.#nextToken;
        this.#reading.set(entryKey, { cacheKey, token });

        let url: string | null | undefined;

        try {
            const blob = await this.#read(connectionId, teamId);
            url = blob ? URL.createObjectURL(blob) : null;
        } catch {
            url = undefined;
        }

        const active = this.#reading.get(entryKey);
        if (!active || active.token !== token) {
            if (url) URL.revokeObjectURL(url);
            return;
        }

        this.#reading.delete(entryKey);

        if (url === undefined) {
            this.#scheduleRetry(entryKey, connectionId, teamId, cacheKey, attempt);
            return;
        }

        runInAction(() => {
            const before = this.cached.get(entryKey)?.url;
            if (before) URL.revokeObjectURL(before);
            this.cached.set(entryKey, { cacheKey, url });
        });
    }

    #scheduleRetry(entryKey: string, connectionId: string, teamId: string, cacheKey: string, attempt: number): void {
        const delay = this.#retryDelaysMs[attempt];
        if (delay === undefined) return;
        const timer = setTimeout(() => {
            const scheduled = this.#retries.get(entryKey);
            if (!scheduled || scheduled.timer !== timer || scheduled.cacheKey !== cacheKey) return;
            this.#retries.delete(entryKey);
            void this.#load(connectionId, teamId, cacheKey, attempt + 1);
        }, delay);
        this.#retries.set(entryKey, { cacheKey, attempts: attempt + 1, timer });
    }

    #cancelRetry(entryKey: string): void {
        const scheduled = this.#retries.get(entryKey);
        if (!scheduled) return;
        clearTimeout(scheduled.timer);
        this.#retries.delete(entryKey);
    }

    clear(connectionId: string, teamId: string): void {
        const entryKey = OrganizationIconsStore.entryKey(connectionId, teamId);
        this.#reading.delete(entryKey);
        this.#cancelRetry(entryKey);
        const before = this.cached.get(entryKey);
        if (!before) return;
        runInAction(() => {
            if (before.url) URL.revokeObjectURL(before.url);
            this.cached.delete(entryKey);
        });
    }

    cachedIcon(connectionId: string, teamId: string, cacheKey: string): string | null | undefined {
        const entry = this.cached.get(OrganizationIconsStore.entryKey(connectionId, teamId));
        return entry && entry.cacheKey === cacheKey ? entry.url : undefined;
    }

    src(connectionId: string, teamId: string, cacheKey: string): string | undefined {
        return this.cachedIcon(connectionId, teamId, cacheKey) ?? undefined;
    }

    dispose(): void {
        this.#reading.clear();
        for (const scheduled of this.#retries.values()) clearTimeout(scheduled.timer);
        this.#retries.clear();
        if (this.cached.size === 0) return;
        runInAction(() => {
            for (const entry of this.cached.values()) {
                if (entry.url) URL.revokeObjectURL(entry.url);
            }
            this.cached.clear();
        });
    }
}
