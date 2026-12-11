import { makeAutoObservable } from 'mobx';

import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

export const SIDE_PANEL_MEMORY_MODES = ['global', 'space', 'place', 'chat'] as const;
export type SidePanelMemoryMode = (typeof SIDE_PANEL_MEMORY_MODES)[number];

export const DEFAULT_PANEL_MEMORY_MODE: SidePanelMemoryMode = 'place';

export const PANEL_MEMORY_OPTIONS: ReadonlyArray<{ id: SidePanelMemoryMode; label: string }> = [
    { id: 'global', label: 'Stable across spaces' },
    { id: 'space', label: 'By space' },
    { id: 'place', label: 'By folder/worktree' },
    { id: 'chat', label: 'By chat' },
];

const KEY = 'clowdy:side-panel-memory';

/**
 * Where Clowdy remembers the right panel's open state and active tab (`Settings > Appearance > Side panel`).
 * Defaults to per-folder/worktree so switching between worktrees keeps each workspace's own tool open.
 */
export class PanelMemoryPreference {
    mode: SidePanelMemoryMode;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage: KeyValueStorage | undefined) {
        this.#storage = storage;
        const stored = readStored(storage, KEY);
        this.mode = SIDE_PANEL_MEMORY_MODES.find(candidate => candidate === stored) ?? DEFAULT_PANEL_MEMORY_MODE;
        makeAutoObservable(this);
    }

    setMode(mode: SidePanelMemoryMode): void {
        this.mode = mode;
        writeStored(this.#storage, KEY, mode);
    }
}

export const panelMemory = new PanelMemoryPreference(browserStorage());
