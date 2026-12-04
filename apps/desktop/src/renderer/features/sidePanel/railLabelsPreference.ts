import { makeAutoObservable } from 'mobx';

import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

const STORAGE_KEY = 'clowdy:side-panel-labels';

/**
 * Whether the tabs of the side panel's rail have their name under the icon, a preference of this computer (Settings > Appearance). On unless the person turned it off:
 * a stored value that is anything but `false` is the default.
 */
export class RailLabelsPreference {
    shown: boolean;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage: KeyValueStorage | undefined) {
        this.#storage = storage;
        this.shown = readStored(storage, STORAGE_KEY) !== false;
        makeAutoObservable(this);
    }

    setShown(shown: boolean): void {
        this.shown = shown;
        writeStored(this.#storage, STORAGE_KEY, shown);
    }
}

export const railLabels = new RailLabelsPreference(browserStorage());
