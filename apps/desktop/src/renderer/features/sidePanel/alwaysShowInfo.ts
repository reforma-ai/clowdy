import { makeAutoObservable } from 'mobx';

import { browserStorage, readStored, writeStored } from '../../stores/storage';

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
