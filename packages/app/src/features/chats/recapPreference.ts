import { makeAutoObservable } from 'mobx';

import { followPreferences } from '../../stores/followedPreferences';
import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

const STORAGE_KEY = 'clowdy:show-chat-recaps';

/** Whether the person's devices show recaps under agent messages. */
export class RecapPreference {
    enabled: boolean;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage: KeyValueStorage | undefined) {
        this.#storage = storage;
        this.enabled = readStored(storage, STORAGE_KEY) !== false;
        makeAutoObservable(this);
    }

    reload(): void {
        this.enabled = readStored(this.#storage, STORAGE_KEY) !== false;
    }

    setEnabled(enabled: boolean): void {
        this.enabled = enabled;
        writeStored(this.#storage, STORAGE_KEY, enabled);
    }
}

export const recapPreference = new RecapPreference(browserStorage());
followPreferences([STORAGE_KEY], () => recapPreference.reload());
