import { makeAutoObservable, observableRef } from 'mobx';

import { toKeyList } from './hiddenFolders';
import { type KeyValueStorage, readStored, writeStored } from './storage';

const KEY = 'clowdy:hidden-devices';
const MAX_ENTRIES = 2000;

export interface HiddenDeviceEntry {
    spaceKeys: readonly string[];
    deviceKeys: readonly string[];
}

function intersects(a: readonly string[], b: readonly string[]): boolean {
    if (a.length === 0 || b.length === 0) return false;
    return a.some(item => b.includes(item));
}

function normalizeEntries(value: unknown): HiddenDeviceEntry[] {
    if (!Array.isArray(value)) return [];
    const out: HiddenDeviceEntry[] = [];
    for (const item of value) {
        if (!item || typeof item !== 'object') continue;
        const record = item as Partial<Record<keyof HiddenDeviceEntry, unknown>>;
        const spaceKeys = toKeyList(Array.isArray(record.spaceKeys) ? (record.spaceKeys as string[]) : undefined);
        const deviceKeys = toKeyList(Array.isArray(record.deviceKeys) ? (record.deviceKeys as string[]) : undefined);
        if (spaceKeys.length === 0 || deviceKeys.length === 0) continue;
        out.push({ spaceKeys, deviceKeys });
        if (out.length >= MAX_ENTRIES) break;
    }
    return out;
}

/**
 * Per-client, per-Space hidden devices (kept locally in `localStorage` so each window hides the devices
 * the user doesn't want shown in a Space without disabling them across other Spaces or apps).
 */
export class HiddenDevicesStore {
    entries: readonly HiddenDeviceEntry[];
    readonly #storage: KeyValueStorage | undefined;
    readonly #storageKey: string;

    constructor(storage?: KeyValueStorage, storageKey = KEY) {
        this.#storage = storage;
        this.#storageKey = storageKey;
        this.entries = normalizeEntries(readStored(storage, storageKey));
        makeAutoObservable<HiddenDevicesStore>(this, { entries: observableRef });
    }

    /** Re-reads stored entries so concurrent windows do not overwrite each other's changes. */
    reload(): void {
        if (!this.#storage) return;
        this.entries = normalizeEntries(readStored(this.#storage, this.#storageKey));
    }

    isHidden(spaceKeys: readonly string[], deviceKeys: readonly string[]): boolean {
        if (spaceKeys.length === 0 || deviceKeys.length === 0) return false;
        return this.entries.some(
            entry => intersects(entry.spaceKeys, spaceKeys) && intersects(entry.deviceKeys, deviceKeys)
        );
    }

    setHidden(spaceKeys: readonly string[], deviceKeys: readonly string[], hidden: boolean): void {
        const sKeys = toKeyList(spaceKeys);
        const dKeys = toKeyList(deviceKeys);
        if (sKeys.length === 0 || dKeys.length === 0) return;
        this.reload();
        const matches: HiddenDeviceEntry[] = [];
        const remaining: HiddenDeviceEntry[] = [];
        for (const entry of this.entries) {
            if (intersects(entry.spaceKeys, sKeys) && intersects(entry.deviceKeys, dKeys)) {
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
                  },
              ].slice(-MAX_ENTRIES)
            : remaining;
        this.entries = next;
        writeStored(this.#storage, this.#storageKey, next);
    }
}
