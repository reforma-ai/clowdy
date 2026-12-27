import { makeAutoObservable, observableRef } from 'mobx';

import { type KeyValueStorage, readStored, writeStored } from './storage';

const KEY = 'clowdy:hidden-folders';
const MAX_ENTRIES = 2000;

export interface HiddenFolderEntry {
    spaceKeys: readonly string[];
    deviceKeys: readonly string[];
    folderKeys: readonly string[];
}

/** Filters to unique non-empty strings. */
export function toKeyList(value: string | readonly (string | undefined)[] | undefined): string[] {
    if (!value) return [];
    const list = typeof value === 'string' ? [value] : value;
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of list) {
        if (typeof item !== 'string' || !item || seen.has(item)) continue;
        seen.add(item);
        out.push(item);
    }
    return out;
}

function intersects(a: readonly string[], b: readonly string[]): boolean {
    if (a.length === 0 || b.length === 0) return false;
    return a.some(item => b.includes(item));
}

function normalizeEntries(value: unknown): HiddenFolderEntry[] {
    if (!Array.isArray(value)) return [];
    const out: HiddenFolderEntry[] = [];
    for (const item of value) {
        if (!item || typeof item !== 'object') continue;
        const record = item as Partial<Record<keyof HiddenFolderEntry, unknown>>;
        const spaceKeys = toKeyList(Array.isArray(record.spaceKeys) ? (record.spaceKeys as string[]) : undefined);
        const deviceKeys = toKeyList(Array.isArray(record.deviceKeys) ? (record.deviceKeys as string[]) : undefined);
        const folderKeys = toKeyList(Array.isArray(record.folderKeys) ? (record.folderKeys as string[]) : undefined);
        if (spaceKeys.length === 0 || deviceKeys.length === 0 || folderKeys.length === 0) continue;
        out.push({ spaceKeys, deviceKeys, folderKeys });
        if (out.length >= MAX_ENTRIES) break;
    }
    return out;
}

/**
 * Per-client, per-device hidden folders (kept locally in `localStorage` so each device hides the folders the user
 * doesn't need there, including in organization Spaces where they are not an admin).
 */
export class HiddenFoldersStore {
    entries: readonly HiddenFolderEntry[];
    readonly #storage: KeyValueStorage | undefined;
    readonly #storageKey: string;

    constructor(storage?: KeyValueStorage, storageKey = KEY) {
        this.#storage = storage;
        this.#storageKey = storageKey;
        this.entries = normalizeEntries(readStored(storage, storageKey));
        makeAutoObservable<HiddenFoldersStore>(this, { entries: observableRef });
    }

    /** Re-reads stored entries so concurrent windows do not overwrite each other's changes. */
    reload(): void {
        if (!this.#storage) return;
        this.entries = normalizeEntries(readStored(this.#storage, this.#storageKey));
    }

    isHidden(spaceKeys: readonly string[], deviceKeys: readonly string[], folderKeys: readonly string[]): boolean {
        if (spaceKeys.length === 0 || deviceKeys.length === 0 || folderKeys.length === 0) return false;
        return this.entries.some(
            entry =>
                intersects(entry.spaceKeys, spaceKeys) &&
                intersects(entry.deviceKeys, deviceKeys) &&
                intersects(entry.folderKeys, folderKeys)
        );
    }

    setHidden(
        spaceKeys: readonly string[],
        deviceKeys: readonly string[],
        folderKeys: readonly string[],
        hidden: boolean
    ): void {
        const sKeys = toKeyList(spaceKeys);
        const dKeys = toKeyList(deviceKeys);
        const fKeys = toKeyList(folderKeys);
        if (sKeys.length === 0 || dKeys.length === 0 || fKeys.length === 0) return;
        this.reload();
        const matches: HiddenFolderEntry[] = [];
        const remaining: HiddenFolderEntry[] = [];
        for (const entry of this.entries) {
            if (
                intersects(entry.spaceKeys, sKeys) &&
                intersects(entry.deviceKeys, dKeys) &&
                intersects(entry.folderKeys, fKeys)
            ) {
                matches.push(entry);
            } else {
                remaining.push(entry);
            }
        }
        const next = hidden
            ? [
                  ...remaining,
                  {
                      spaceKeys: toKeyList([...matches.flatMap(entry => entry.spaceKeys), ...sKeys]),
                      deviceKeys: toKeyList([...matches.flatMap(entry => entry.deviceKeys), ...dKeys]),
                      folderKeys: toKeyList([...matches.flatMap(entry => entry.folderKeys), ...fKeys]),
                  },
              ].slice(-MAX_ENTRIES)
            : remaining;
        this.entries = next;
        writeStored(this.#storage, this.#storageKey, next);
    }
}
