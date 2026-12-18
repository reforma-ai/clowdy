import { makeAutoObservable, observable, runInAction } from 'mobx';

import type { Transport } from '../../daemon/transport';

const MAX_CACHED_AVATARS = 500;
const CLOWDY_NOREPLY = 'noreply@clowdy.app';
const HIT_TTL_MS = 60 * 60 * 1000;
const MISS_TTL_MS = 15 * 60 * 1000;
const ERROR_RETRY_MS = 30 * 1000;

type AvatarTransport = Pick<Transport, 'getGitAvatar'>;

interface CacheEntry {
    url: string | null;
    expiresAt: number;
}

/**
 * Caches author and co-author avatar blob URLs resolved through the daemon (`GET /v1/git/avatar`),
 * using a MobX-observable LRU map so components re-render when an avatar finishes loading.
 */
export class GitAvatarsStore {
    private readonly urls = observable.map<string, CacheEntry>({}, { deep: false });
    private readonly loading = new Set<string>();
    private readonly now: () => number;

    constructor(
        private readonly transport: AvatarTransport,
        now: () => number = Date.now
    ) {
        this.now = now;
        makeAutoObservable<GitAvatarsStore, 'transport' | 'loading' | 'now'>(this, {
            transport: false,
            loading: false,
            now: false,
        });
    }

    /** Returns the cached `blob:` URL for `email`, or `undefined` while loading / unavailable. */
    src(email: string | undefined): string | undefined {
        const key = normalizeEmail(email);
        if (!key || key === CLOWDY_NOREPLY) return undefined;

        const entry = this.urls.get(key);
        if (!entry || entry.expiresAt <= this.now()) {
            queueMicrotask(() => {
                void this.load(key);
            });
            return undefined;
        }
        return entry.url ?? undefined;
    }

    async load(email: string): Promise<void> {
        const key = normalizeEmail(email);
        if (!key || key === CLOWDY_NOREPLY || this.loading.has(key)) return;

        const existing = this.urls.get(key);
        if (existing && existing.expiresAt > this.now()) return;

        this.loading.add(key);
        let url: string | null = null;
        let ttl = MISS_TTL_MS;
        try {
            const blob = await this.transport.getGitAvatar(key);
            if (blob) {
                url = URL.createObjectURL(blob);
                ttl = HIT_TTL_MS;
            }
        } catch {
            url = null;
            ttl = ERROR_RETRY_MS;
        } finally {
            this.loading.delete(key);
        }

        const now = this.now();
        runInAction(() => {
            this.store(key, { url, expiresAt: now + ttl });
        });
    }

    /** Revokes all retained `blob:` URLs and empties the cache. */
    dispose(): void {
        for (const entry of this.urls.values()) {
            if (entry.url) URL.revokeObjectURL(entry.url);
        }
        this.urls.clear();
        this.loading.clear();
    }

    private store(key: string, entry: CacheEntry): void {
        const previous = this.urls.get(key);
        if (previous?.url && previous.url !== entry.url) URL.revokeObjectURL(previous.url);
        this.urls.delete(key);
        this.urls.set(key, entry);
        while (this.urls.size > MAX_CACHED_AVATARS) {
            const oldest = this.urls.keys().next().value;
            if (oldest === undefined) break;
            const evicted = this.urls.get(oldest);
            if (evicted?.url) URL.revokeObjectURL(evicted.url);
            this.urls.delete(oldest);
        }
    }
}

function normalizeEmail(email: string | undefined): string | undefined {
    const trimmed = email?.trim().toLowerCase();
    return trimmed && trimmed.includes('@') ? trimmed : undefined;
}

const stores = new WeakMap<object, GitAvatarsStore>();

export function gitAvatarsOf(transport: AvatarTransport): GitAvatarsStore {
    let store = stores.get(transport);
    if (!store) {
        store = new GitAvatarsStore(transport);
        stores.set(transport, store);
    }
    return store;
}
