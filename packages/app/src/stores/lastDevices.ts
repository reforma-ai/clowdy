import { makeAutoObservable, observableRef } from 'mobx';

import { type KeyValueStorage, readStored, writeStored } from './storage';

const KEY = 'clowdy:last-devices';
const MAX_ENTRIES = 500;

interface LastDeviceEntry {
    spaceKeys: readonly string[];
    deviceKeys: readonly string[];
}

const isKeyList = (value: unknown): value is string[] =>
    Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string' && item !== '');

function normalizeEntries(value: unknown): LastDeviceEntry[] {
    if (!Array.isArray(value)) return [];
    return value
        .filter((item): item is LastDeviceEntry => isKeyList(item?.spaceKeys) && isKeyList(item?.deviceKeys))
        .map(({ spaceKeys, deviceKeys }) => ({ spaceKeys, deviceKeys }))
        .slice(-MAX_ENTRIES);
}

/** The device the user last picked or started a chat on in each Space, kept by this client: a new chat starts there again. */
export class LastDevicesStore {
    private entries: readonly LastDeviceEntry[];

    constructor(private readonly storage?: KeyValueStorage) {
        this.entries = normalizeEntries(readStored(storage, KEY));
        makeAutoObservable<this, 'entries' | 'storage'>(this, { entries: observableRef, storage: false });
    }

    isLast(spaceKeys: readonly string[], deviceKeys: readonly string[]): boolean {
        const entry = this.entries.find(item => item.spaceKeys.some(key => spaceKeys.includes(key)));
        return Boolean(entry?.deviceKeys.some(key => deviceKeys.includes(key)));
    }

    remember(spaceKeys: readonly string[], deviceKeys: readonly string[]): void {
        if (!spaceKeys.length || !deviceKeys.length) return;
        // Another window may have written since.
        const stored = this.storage ? normalizeEntries(readStored(this.storage, KEY)) : this.entries;
        this.entries = [
            ...stored.filter(item => !item.spaceKeys.some(key => spaceKeys.includes(key))),
            { spaceKeys: [...spaceKeys], deviceKeys: [...deviceKeys] },
        ].slice(-MAX_ENTRIES);
        writeStored(this.storage, KEY, this.entries);
    }
}
