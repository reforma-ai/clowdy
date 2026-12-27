import { makeAutoObservable } from 'mobx';

import { browserStorage, readStored, writeStored } from '../../stores/storage';

import type { UiStore } from '../../stores/UiStore';

const KEY = 'clowdy:always-show-chat-info';

class AlwaysShowInfo {
    enabled = readStored(browserStorage(), KEY) !== false;

    constructor() {
        makeAutoObservable(this);
    }

    setEnabled(enabled: boolean) {
        this.enabled = enabled;
        writeStored(browserStorage(), KEY, enabled);
    }
}

export const alwaysShowInfo = new AlwaysShowInfo();

/** Info stands beside the chat whenever no other tab does, so it has no tab and no way to shut it. A phone has no room beside the chat: Info is a tab there like the others. */
export function isInfoPinned(ui: Pick<UiStore, 'compact'>): boolean {
    return alwaysShowInfo.enabled && !ui.compact;
}
