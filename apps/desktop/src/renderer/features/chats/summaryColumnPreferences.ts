import { makeAutoObservable } from 'mobx';

import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

const STORAGE_KEY = 'clowdy:show-summary-column';

/**
 * Whether the chat's summary stands as a column beside the chat when the side panel is shut (`useSummaryColumn`), a preference of this computer
 * (Settings > Chat). On unless the person turned it off: a stored value that is anything but `false` is the default. The header button toggles it, or opens a popover while the side panel is open.
 */
export class SummaryColumnPreferences {
    enabled: boolean;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage?: KeyValueStorage) {
        this.#storage = storage;
        this.enabled = readStored(storage, STORAGE_KEY) !== false;
        makeAutoObservable(this);
    }

    setEnabled(enabled: boolean): void {
        this.enabled = enabled;
        writeStored(this.#storage, STORAGE_KEY, enabled);
    }
}

export const summaryColumnPreferences = new SummaryColumnPreferences(browserStorage());
