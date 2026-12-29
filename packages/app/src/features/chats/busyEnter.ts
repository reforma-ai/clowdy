import { usesScreenKeyboard } from '@clowdy/lib/screenKeyboard';
import { makeAutoObservable } from 'mobx';

import { followPreferences } from '../../stores/followedPreferences';
import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

import type { QueuedMessageMode } from '@clowdy/protocol';

const STORAGE_KEY = 'clowdy:enter-while-busy';

const chosenMode = (stored: unknown): QueuedMessageMode | undefined =>
    stored === 'queue' || stored === 'steer' ? stored : undefined;

/**
 * What Enter does with a message while the agent works, a preference of the person (Settings > Chat): steer the turn in flight, or wait for the next
 * turn. Cmd/Ctrl+Enter does the other. A keyboard on the screen has no such keys, so with one a message waits unless a choice was made. The composer sends the
 * mode with every message, so the daemon keeps no default of its own.
 */
export class BusyEnterPreference {
    private chosen: QueuedMessageMode | undefined;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage: KeyValueStorage | undefined) {
        this.#storage = storage;
        this.chosen = chosenMode(readStored(storage, STORAGE_KEY));
        // Which keyboard is in use is not observable, so the mode is worked out at every read.
        makeAutoObservable(this, { mode: false });
    }

    get mode(): QueuedMessageMode {
        return this.chosen ?? (usesScreenKeyboard() ? 'queue' : 'steer');
    }

    reload(): void {
        this.chosen = chosenMode(readStored(this.#storage, STORAGE_KEY));
    }

    setMode(mode: QueuedMessageMode): void {
        this.chosen = mode;
        writeStored(this.#storage, STORAGE_KEY, mode);
    }
}

export const busyEnter = new BusyEnterPreference(browserStorage());
followPreferences([STORAGE_KEY], () => busyEnter.reload());

/** The mode of a message: Enter sends it the way the preference says, Cmd/Ctrl+Enter (`mod`) the other way. */
export function sendMode(preference: QueuedMessageMode, mod: boolean): QueuedMessageMode {
    if (!mod) return preference;

    return preference === 'steer' ? 'queue' : 'steer';
}
