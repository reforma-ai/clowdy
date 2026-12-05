import { makeAutoObservable } from 'mobx';

import { browserStorage, readStored, writeStored } from '../../stores/storage';

export type SpaceSwitcherMode = 'selector' | 'tabs' | 'rail';
const KEY = 'clowdy:space-switcher-mode';

class SpaceSwitcherPreference {
    mode: SpaceSwitcherMode;

    constructor() {
        const stored = readStored(browserStorage(), KEY);
        this.mode = stored === 'tabs' || stored === 'rail' ? stored : 'selector';
        makeAutoObservable(this);
    }

    setMode(mode: SpaceSwitcherMode) {
        this.mode = mode;
        writeStored(browserStorage(), KEY, mode);
    }
}

export const spaceSwitcher = new SpaceSwitcherPreference();
