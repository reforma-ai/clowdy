import { makeAutoObservable } from 'mobx';

import { browserStorage, type KeyValueStorage, readStored, removeStored, writeStored } from '../../../stores/storage';

const STORAGE_KEY = 'clowdy:dictation-microphone';

/** An input device as the page lists it: its id in this app and the name the system gives it. */
export interface MicrophoneOption {
    id: string;
    label: string;
}

function parseOption(value: unknown): MicrophoneOption | null {
    if (typeof value !== 'object' || value === null) return null;

    const { id, label } = value as Record<string, unknown>;

    return typeof id === 'string' && id && typeof label === 'string' ? { id, label } : null;
}

/**
 * The microphone dictation records from, a preference of this computer (Settings > Dictation). `null` is the system's default input, which follows
 * whatever the system picks. A chosen device keeps its name, so the page can still say which one it was while it is unplugged; recording then falls
 * back to the default.
 */
export class MicrophoneChoice {
    chosen: MicrophoneOption | null;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage: KeyValueStorage | undefined) {
        this.#storage = storage;
        this.chosen = parseOption(readStored(storage, STORAGE_KEY));
        makeAutoObservable(this);
    }

    choose(option: MicrophoneOption | null): void {
        this.chosen = option;

        if (option) writeStored(this.#storage, STORAGE_KEY, option);
        else removeStored(this.#storage, STORAGE_KEY);
    }
}

export const microphoneChoice = new MicrophoneChoice(browserStorage());
