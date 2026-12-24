import type { BackendsBridge } from '../../bridge/backends';

/** What the window keeps of a backend belongs to one account on it. */
export interface BackendAccount {
    backendId: string;
    userId: string;
}

interface CacheStore {
    read: (key: string) => Promise<string | null>;
    write: (key: string, value: string | null) => Promise<void>;
}

/** A write waits this long for the next one of the same part, so a board that changes in a burst is saved once. */
const SAVE_DELAY_MS = 500;
const STORAGE_PREFIX = 'clowdy.backendCache:';
const VERSION = 1;
/** The changes that wait to be sent: they outlive a sign-out, unlike what was read. */
export const OUTBOX_PART = 'outbox';
const INDEX_PART = 'index';

export const accountKey = ({ backendId, userId }: BackendAccount): string => `${backendId}:${userId}`;

const memory = (): CacheStore => {
    const entries = new Map<string, string>();

    return {
        read: async key => entries.get(key) ?? null,
        write: async (key, value) => {
            if (value === null) entries.delete(key);
            else entries.set(key, value);
        },
    };
};

function storeOf(bridge: BackendsBridge | undefined): CacheStore {
    const { readCache, writeCache } = bridge ?? {};

    if (readCache && writeCache) return { read: readCache, write: writeCache };

    try {
        if (typeof localStorage !== 'undefined') {
            const storage = localStorage;

            return {
                read: async key => storage.getItem(STORAGE_PREFIX + key),
                write: async (key, value) => {
                    if (value === null) storage.removeItem(STORAGE_PREFIX + key);
                    else storage.setItem(STORAGE_PREFIX + key, value);
                },
            };
        }
    } catch {
        // A page that may not use storage keeps the cache for its own life only.
    }

    return memory();
}

/**
 * The last good answers of the backends, kept between launches: a window that starts offline shows them. Desktop keeps them in files of the main process, a
 * browser in `localStorage`. A read or a save that fails is as if nothing was kept, so nothing here ever throws to a reader.
 */
export class BackendCache {
    readonly #store: CacheStore;
    readonly #waiting = new Map<string, { value: unknown; timer: ReturnType<typeof setTimeout> }>();
    /** The parts saved for each account: what `clear` has to delete, as the store cannot list its keys. */
    readonly #parts = new Map<string, Promise<Set<string>>>();

    constructor(bridge: BackendsBridge | undefined) {
        this.#store = storeOf(bridge);
    }

    async read<T>(account: BackendAccount, part: string): Promise<T | undefined> {
        const key = `${accountKey(account)}:${part}`;
        const waiting = this.#waiting.get(key);

        if (waiting) return waiting.value as T;

        try {
            const text = await this.#store.read(key);
            const entry = text === null ? undefined : (JSON.parse(text) as { v?: number; value?: T });

            return entry?.v === VERSION ? entry.value : undefined;
        } catch {
            return undefined;
        }
    }

    /** Saves a part soon. */
    save(account: BackendAccount, part: string, value: unknown): void {
        const key = `${accountKey(account)}:${part}`;

        clearTimeout(this.#waiting.get(key)?.timer);
        this.#waiting.set(key, {
            value,
            timer: setTimeout(() => {
                this.#waiting.delete(key);
                void this.write(account, part, value).catch(() => undefined);
            }, SAVE_DELAY_MS),
        });
    }

    /** Saves a part at once, and rejects when it could not be saved. */
    async write(account: BackendAccount, part: string, value: unknown): Promise<void> {
        if (part !== OUTBOX_PART) await this.#remember(account, part);

        await this.#store.write(`${accountKey(account)}:${part}`, JSON.stringify({ v: VERSION, value }));
    }

    /** Forgets everything read for the account, which has signed out. Changes it has not sent yet stay for when it signs in again. */
    async clear(account: BackendAccount): Promise<void> {
        const prefix = `${accountKey(account)}:`;

        for (const [key, { timer }] of this.#waiting) {
            if (!key.startsWith(prefix)) continue;

            clearTimeout(timer);
            this.#waiting.delete(key);
        }

        const parts = await this.#partsOf(account);

        await Promise.allSettled([...parts, INDEX_PART].map(part => this.#store.write(prefix + part, null)));
        parts.clear();
    }

    #partsOf(account: BackendAccount): Promise<Set<string>> {
        const key = accountKey(account);
        let parts = this.#parts.get(key);

        if (!parts) {
            parts = this.read<string[]>(account, INDEX_PART).then(saved => new Set(saved));
            this.#parts.set(key, parts);
        }

        return parts;
    }

    async #remember(account: BackendAccount, part: string): Promise<void> {
        const parts = await this.#partsOf(account);

        if (parts.has(part)) return;

        parts.add(part);
        await this.#store.write(
            `${accountKey(account)}:${INDEX_PART}`,
            JSON.stringify({ v: VERSION, value: [...parts] })
        );
    }
}
