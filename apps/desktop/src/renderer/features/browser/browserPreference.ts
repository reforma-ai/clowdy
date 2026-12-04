import { makeAutoObservable } from 'mobx';

import { browserStorage, readStored, writeStored } from '../../stores/storage';

const KEY = 'clowdy:browser:internal-links';

class BrowserPreference {
    internal = readStored(browserStorage(), KEY) === true;

    constructor() {
        makeAutoObservable(this);
    }

    setInternal(internal: boolean): void {
        this.internal = internal;
        writeStored(browserStorage(), KEY, internal);
    }
}

export const browserPreference = new BrowserPreference();
