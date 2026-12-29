import { makeAutoObservable } from 'mobx';

import { followPreferences } from '../../stores/followedPreferences';
import { browserStorage, readStored, writeStored } from '../../stores/storage';

const KEY = 'clowdy:close-panel-with-last-tab';

/**
 * Whether closing the last tab of a side panel tab (a file, a shell, a browser tab, an Ask chat) closes the panel, a preference of the person
 * (Settings > Appearance). On unless the person turned it off.
 */
class CloseWithLastTab {
    enabled = readStored(browserStorage(), KEY) !== false;

    constructor() {
        makeAutoObservable(this);
    }

    reload(): void {
        this.enabled = readStored(browserStorage(), KEY) !== false;
    }

    setEnabled(enabled: boolean) {
        this.enabled = enabled;
        writeStored(browserStorage(), KEY, enabled);
    }
}

export const closeWithLastTab = new CloseWithLastTab();
followPreferences([KEY], () => closeWithLastTab.reload());
