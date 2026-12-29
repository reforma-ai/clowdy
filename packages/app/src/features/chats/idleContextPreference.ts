import { makeAutoObservable } from 'mobx';

import { followPreferences } from '../../stores/followedPreferences';
import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

const STORAGE_KEY = 'clowdy:idle-chat-context';
const DEFAULT_THRESHOLD = 200_000;

/** The preference of the device sending the message, including when the chat runs on another machine. */
export class IdleContextPreference {
    enabled = true;
    threshold = DEFAULT_THRESHOLD;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage: KeyValueStorage | undefined) {
        this.#storage = storage;
        this.reload();
        makeAutoObservable(this);
    }

    reload(): void {
        const value = readStored(this.#storage, STORAGE_KEY);
        const saved =
            value && typeof value === 'object' ? (value as { enabled?: unknown; threshold?: unknown }) : undefined;
        this.enabled = saved?.enabled !== false;
        this.threshold = validThreshold(saved?.threshold) ? saved.threshold : DEFAULT_THRESHOLD;
    }

    setEnabled(enabled: boolean): void {
        this.enabled = enabled;
        this.save();
    }

    setThreshold(threshold: number): void {
        if (!validThreshold(threshold)) return;
        this.threshold = threshold;
        this.save();
    }

    private save(): void {
        writeStored(this.#storage, STORAGE_KEY, { enabled: this.enabled, threshold: this.threshold });
    }
}

function validThreshold(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export const idleContextPreference = new IdleContextPreference(browserStorage());
followPreferences([STORAGE_KEY], () => idleContextPreference.reload());
