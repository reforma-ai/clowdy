import * as m from '@clowdy/i18n/messages';
import { makeAutoObservable } from 'mobx';

import { followPreferences } from '../../stores/followedPreferences';
import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

export const SIDE_PANEL_MEMORY_MODES = ['global', 'space', 'place', 'chat'] as const;
export type SidePanelMemoryMode = (typeof SIDE_PANEL_MEMORY_MODES)[number];

export const DEFAULT_PANEL_MEMORY_MODE: SidePanelMemoryMode = 'place';

export const PANEL_MEMORY_OPTIONS: ReadonlyArray<{ id: SidePanelMemoryMode; label: string }> = [
    {
        id: 'global',
        get label() {
            return m.desktop_panel_memory_global();
        },
    },
    {
        id: 'space',
        get label() {
            return m.desktop_panel_memory_space();
        },
    },
    {
        id: 'place',
        get label() {
            return m.desktop_panel_memory_place();
        },
    },
    {
        id: 'chat',
        get label() {
            return m.desktop_panel_memory_chat();
        },
    },
];

const KEY = 'clowdy:side-panel-memory';

/**
 * Where Clowdy remembers the right panel's open state and active tab (`Settings > Appearance > Side panel`).
 * Defaults to per-folder/worktree so switching between worktrees keeps each workspace's own tool open.
 */
export class PanelMemoryPreference {
    mode: SidePanelMemoryMode = DEFAULT_PANEL_MEMORY_MODE;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage: KeyValueStorage | undefined) {
        this.#storage = storage;
        this.reload();
        makeAutoObservable(this);
    }

    reload(): void {
        const stored = readStored(this.#storage, KEY);
        this.mode = SIDE_PANEL_MEMORY_MODES.find(candidate => candidate === stored) ?? DEFAULT_PANEL_MEMORY_MODE;
    }

    setMode(mode: SidePanelMemoryMode): void {
        this.mode = mode;
        writeStored(this.#storage, KEY, mode);
    }
}

export const panelMemory = new PanelMemoryPreference(browserStorage());
followPreferences([KEY], () => panelMemory.reload());
