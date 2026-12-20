import { makeAutoObservable } from 'mobx';

import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

const STORAGE_KEY = 'clowdy:idle-chat-context';
const DEFAULT_THRESHOLD = 200_000;

/** The preference of the device sending the message, including when the chat runs on another machine. */
export class IdleContextPreference {
    enabled: boolean;
    threshold: number;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage: KeyValueStorage | undefined) {
        this.#storage = storage;
        const value = readStored(storage, STORAGE_KEY);
        const saved =
            value && typeof value === 'object' ? (value as { enabled?: unknown; threshold?: unknown }) : undefined;
        this.enabled = saved?.enabled !== false;
        this.threshold = validThreshold(saved?.threshold) ? saved.threshold : DEFAULT_THRESHOLD;
        makeAutoObservable(this);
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
