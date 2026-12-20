import { makeAutoObservable } from 'mobx';

import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

const STORAGE_KEY = 'clowdy:show-chat-recaps';

/** Whether this device shows recaps under agent messages. */
export class RecapPreference {
    enabled: boolean;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage: KeyValueStorage | undefined) {
        this.#storage = storage;
        this.enabled = readStored(storage, STORAGE_KEY) !== false;
        makeAutoObservable(this);
    }

    setEnabled(enabled: boolean): void {
        this.enabled = enabled;
        writeStored(this.#storage, STORAGE_KEY, enabled);
    }
}

export const recapPreference = new RecapPreference(browserStorage());
