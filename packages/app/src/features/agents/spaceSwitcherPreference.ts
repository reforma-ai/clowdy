import { makeAutoObservable } from 'mobx';

import { browserStorage, readStored, writeStored } from '../../stores/storage';

export type SpaceSwitcherMode = 'selector' | 'tabs' | 'rail';
const KEY = 'clowdy:space-switcher-mode';
const MODES: readonly SpaceSwitcherMode[] = ['selector', 'tabs', 'rail'];

/** The top tabs are the layout to start with; a layout the person chose is kept, the selector included. */
const DEFAULT_MODE: SpaceSwitcherMode = 'tabs';

class SpaceSwitcherPreference {
    mode: SpaceSwitcherMode;

    constructor() {
        const stored = readStored(browserStorage(), KEY);
        this.mode = MODES.find(mode => mode === stored) ?? DEFAULT_MODE;
        makeAutoObservable(this);
    }

    /** The layout a window has. A phone has no title band and no rail: its list of chats always has the tabs over it. */
    modeIn({ compact }: { compact: boolean }): SpaceSwitcherMode {
        return compact ? 'tabs' : this.mode;
    }

    setMode(mode: SpaceSwitcherMode) {
        this.mode = mode;
        writeStored(browserStorage(), KEY, mode);
    }
}

export const spaceSwitcher = new SpaceSwitcherPreference();
