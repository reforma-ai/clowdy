import { makeAutoObservable } from 'mobx';

import { followPreferences } from '../../stores/followedPreferences';
import { browserStorage, readStored, writeStored } from '../../stores/storage';

import type { UiStore } from '../../stores/UiStore';

const KEY = 'clowdy:always-show-chat-info';

class AlwaysShowInfo {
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

export const alwaysShowInfo = new AlwaysShowInfo();
followPreferences([KEY], () => alwaysShowInfo.reload());

/** What the setting needs to know of the window. */
export type InfoWindow = Pick<UiStore, 'compact' | 'windowFitsHalf'>;

/**
 * Info stands beside the chat whenever no other tab does, so it has no tab and no way to shut it. A phone and a narrow window have no room to spare beside the chat: Info is a tab
 * there like the others, whatever the setting says.
 */
export function isInfoPinned(ui: InfoWindow): boolean {
    return alwaysShowInfo.enabled && !ui.compact && ui.windowFitsHalf;
}
