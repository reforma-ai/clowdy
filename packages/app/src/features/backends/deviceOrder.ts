import { makeAutoObservable, observableRef } from 'mobx';

import { browserStorage, readStored, writeStored } from '../../stores/storage';

import type { KeyValueStorage } from '../../stores/storage';

const KEY = 'clowdy:device-order';
const MAX_ITEMS = 2000;

export interface OrderedDeviceEntry {
    primaryKey: string;
    aliases?: readonly string[];
}

function normalized(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const order: string[] = [];
    for (const item of value) {
        if (typeof item !== 'string' || !item || seen.has(item)) continue;
        seen.add(item);
        order.push(item);
        if (order.length >= MAX_ITEMS) break;
    }
    return order;
}

/**
 * Per-client display order of remote devices (kept locally in `localStorage` so web and desktop can each arrange devices without syncing across the account), or of
 * another list that names its own `storageKey`.
 */
export class DeviceOrder {
    order: readonly string[];
    readonly #storage: KeyValueStorage | undefined;
    readonly #storageKey: string;

    constructor(storage?: KeyValueStorage, storageKey = KEY) {
        this.#storage = storage;
        this.#storageKey = storageKey;
        this.order = normalized(readStored(storage, storageKey));
        makeAutoObservable<DeviceOrder>(this, { order: observableRef });
    }

    /** Smallest saved index matching `keys`, or `undefined` when none of the keys have been ordered yet. */
    rankOf(keys: string | readonly string[] | undefined): number | undefined {
        if (!keys) return undefined;
        const list = typeof keys === 'string' ? [keys] : keys;
        let best: number | undefined;
        for (const key of list) {
            if (!key) continue;
            const index = this.order.indexOf(key);
            if (index >= 0 && (best === undefined || index < best)) best = index;
        }
        return best;
    }

    /** Returns `items` with ordered entries first (by saved rank) followed by any unordered entries in their existing order. */
    sort<T>(items: readonly T[], keysOf: (item: T) => string | readonly string[] | undefined): T[] {
        if (this.order.length === 0 || items.length < 2) return [...items];
        return items
            .map((item, index) => ({ item, index, rank: this.rankOf(keysOf(item)) }))
            .sort((a, b) => {
                if (a.rank !== undefined && b.rank !== undefined && a.rank !== b.rank) return a.rank - b.rank;
                if (a.rank !== undefined && b.rank === undefined) return -1;
                if (a.rank === undefined && b.rank !== undefined) return 1;
                return a.index - b.index;
            })
            .map(entry => entry.item);
    }

    /**
     * Saves the order of the currently visible devices while preserving any previously saved keys (e.g. from another backend or temporarily locked/offline view) in their relative places.
     */
    setOrder(entries: readonly OrderedDeviceEntry[]): void {
        const shown: string[] = [];
        const covered = new Set<string>();
        const replacement = new Map<string, string>();
        for (const entry of entries) {
            if (!entry.primaryKey || covered.has(entry.primaryKey)) continue;
            shown.push(entry.primaryKey);
            covered.add(entry.primaryKey);
            replacement.set(entry.primaryKey, entry.primaryKey);
            for (const alias of entry.aliases ?? []) {
                if (!alias) continue;
                covered.add(alias);
                replacement.set(alias, entry.primaryKey);
            }
        }
        const next = [...shown];
        const hidden = this.order.filter(key => !covered.has(key));
        for (const key of hidden) {
            const before = this.order
                .slice(0, this.order.indexOf(key))
                .reverse()
                .map(candidate => replacement.get(candidate) ?? candidate)
                .find(candidate => next.includes(candidate));
            next.splice(before === undefined ? 0 : next.indexOf(before) + 1, 0, key);
        }
        this.order = normalized(next);
        writeStored(this.#storage, this.#storageKey, this.order);
    }

    /** Goes back to an order it had. */
    restore(order: readonly string[]): void {
        this.order = order;
        writeStored(this.#storage, this.#storageKey, order);
    }

    reset(): void {
        if (this.order.length === 0) return;
        this.order = [];
        writeStored(this.#storage, this.#storageKey, []);
    }
}

export const deviceOrder = new DeviceOrder(browserStorage());
