import { makeAutoObservable, runInAction } from 'mobx';

import { browserStorage, readStored, removeStored } from '../../stores/storage';

import type { Transport } from '../../daemon/transport';
import type { DaemonSession } from '../../stores/DaemonSession';

/** Where the window kept the choice for this computer before its daemon did. */
const LEGACY_KEY = 'clowdy:push-after-commit-and-merge';

export type AutoSyncTransport = Pick<Transport, 'getGitAutoSync' | 'setGitAutoSync' | 'isLocal'>;

/**
 * Sync after commit and merge, as the daemon of one device has it. Settings and the Changes panel of a folder on that device read the same one, so a commit
 * syncs by the choice of the device it is made on. While the choice is not known, nothing is synced by itself.
 */
export class GitAutoSync {
    enabled: boolean | undefined = undefined;
    /** The last read failed. */
    error: unknown = undefined;
    saving = false;
    #reading: Promise<boolean> | undefined;
    #revision = 0;

    constructor(private readonly transport: AutoSyncTransport) {
        makeAutoObservable<GitAutoSync, 'transport'>(this, { transport: false });
    }

    /** Asks the daemon. Answers `false` when it cannot tell. */
    read(): Promise<boolean> {
        this.#reading ??= this.#read().finally(() => {
            this.#reading = undefined;
        });
        return this.#reading;
    }

    /** The choice, asked for when it is not known yet. */
    async known(): Promise<boolean> {
        return this.enabled ?? this.read();
    }

    async #read(): Promise<boolean> {
        const revision = this.#revision;
        try {
            const { enabled } = await this.#ask();
            runInAction(() => {
                // A choice made meanwhile is newer than this answer.
                if (revision === this.#revision) this.enabled = enabled;
                this.error = undefined;
            });
        } catch (error) {
            runInAction(() => {
                this.error = error;
            });
        }
        return this.enabled ?? false;
    }

    /** The choice of an older window is handed over once, to the daemon of the computer it was made on, which keeps its own if it has one. */
    async #ask(): Promise<{ enabled: boolean }> {
        const storage = this.transport.isLocal ? browserStorage() : undefined;
        const legacy = readStored(storage, LEGACY_KEY);
        if (typeof legacy !== 'boolean') return this.transport.getGitAutoSync();
        const answer = await this.transport.setGitAutoSync(legacy, true);
        removeStored(storage, LEGACY_KEY);
        return answer;
    }

    /** Stores a choice, shown at once and taken back when the daemon refuses it. */
    async save(enabled: boolean): Promise<void> {
        const previous = this.enabled;
        const revision = ++this.#revision;
        this.enabled = enabled;
        this.saving = true;
        try {
            const saved = await this.transport.setGitAutoSync(enabled);
            runInAction(() => {
                if (revision === this.#revision) this.enabled = saved.enabled;
            });
        } catch (error) {
            runInAction(() => {
                if (revision === this.#revision) this.enabled = previous;
            });
            throw error;
        } finally {
            runInAction(() => {
                if (revision === this.#revision) this.saving = false;
            });
        }
    }
}

const kept = new WeakMap<AutoSyncTransport, GitAutoSync>();

/** The one the window holds for the device of `transport`, read when it is first asked for. */
export function gitAutoSyncOf(
    transport: AutoSyncTransport,
    session?: Pick<DaemonSession, 'transport' | 'gatedTransport'>
): GitAutoSync {
    let autoSync =
        (session && (kept.get(session.transport) ?? kept.get(session.gatedTransport))) ?? kept.get(transport);
    if (!autoSync) {
        autoSync = new GitAutoSync(transport);
        kept.set(transport, autoSync);
        void autoSync.read();
    }
    if (session) {
        kept.set(session.transport, autoSync);
        kept.set(session.gatedTransport, autoSync);
    }
    return autoSync;
}
