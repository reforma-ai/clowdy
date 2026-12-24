import { makeAutoObservable, runInAction } from 'mobx';

import { type KeyValueStorage, readStored, writeStored } from './storage';

import type { BrowserSettings, BrowserSiteAccess } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';

/** The last switch the daemon told, kept so a browser that was turned off does not show for a moment at the next start, before the daemon has answered. */
const ENABLED_KEY = 'clowdy:browser:enabled';

/** `load`: the settings could not be read. `unknown`: a change was sent and could not be confirmed, and the read that followed failed too. */
export type BrowserSettingsError = 'load' | 'unknown';

/**
 * The window's one reader and writer of the daemon's browser settings (`GET` and `POST /v1/browser-settings`). Every read rotates the daemon's revision and fences any write that
 * carries an older one, so a second reader would break the first one's writes: the settings page and everything that hides the browser read this store.
 *
 * `enabled` is the switch of Settings > Browser. While the daemon has not answered, it is the last answer this window kept, and `true` when there is none: the app behaves as it did
 * before the switch existed. Reads and writes run one after another, so a read never fences a write that is on its way.
 */
export class BrowserSettingsStore {
    /** The daemon's last answer. A failed read leaves it as it was; a change that could not be confirmed clears it until the next read. */
    settings: BrowserSettings | undefined = undefined;
    /** `idle` until the first read; `failed` when the last read failed. */
    status: 'idle' | 'loading' | 'ready' | 'failed' = 'idle';
    error: BrowserSettingsError | undefined = undefined;
    /** How many changes are on their way to the daemon. */
    pending = 0;
    #kept: boolean | undefined;
    #forcedDisabled: boolean;
    #chain: Promise<unknown> = Promise.resolve();
    #reading: Promise<void> | undefined;

    constructor(
        private readonly transport: Transport,
        private readonly storage?: KeyValueStorage,
        options?: { forcedDisabled?: boolean }
    ) {
        const kept = readStored(storage, ENABLED_KEY);

        this.#kept = typeof kept === 'boolean' ? kept : undefined;
        this.#forcedDisabled = options?.forcedDisabled === true;
        makeAutoObservable<BrowserSettingsStore, 'transport' | 'storage'>(this, { transport: false, storage: false });
    }

    /** The built-in browser is on: the Browser tab, its shortcuts and the ways to open a page in it show, and agents can control the embedded browser. */
    get enabled(): boolean {
        if (this.#forcedDisabled) return false;
        return this.settings?.enabled ?? this.#kept ?? true;
    }

    /** A change is on its way to the daemon. */
    get saving(): boolean {
        return this.pending > 0;
    }

    /** The switch can be changed: the daemon has answered and nothing is on its way. */
    get ready(): boolean {
        return !this.#forcedDisabled && this.settings !== undefined && !this.saving;
    }

    /** Reads the settings. Calls made while a read runs share it, and the promise never rejects: a failure is `status` and `error`. */
    load(): Promise<void> {
        if (this.#forcedDisabled) return Promise.resolve();
        if (this.#reading) return this.#reading;

        const reading = this.#run(() => this.#read()).finally(() => {
            if (this.#reading === reading) this.#reading = undefined;
        });

        this.#reading = reading;

        return reading;
    }

    /** Turns the built-in browser on or off. Resolves `true` when the daemon confirmed it. */
    setEnabled(enabled: boolean): Promise<boolean> {
        return this.#write(revision => this.transport.setBrowserEnabled(enabled, revision));
    }

    setSiteAccess(siteAccess: BrowserSiteAccess): Promise<boolean> {
        return this.#write(revision => this.transport.setBrowserSiteAccess(siteAccess, revision));
    }

    #run<T>(task: () => Promise<T>): Promise<T> {
        const next = this.#chain.then(task, task);

        this.#chain = next.catch(() => undefined);

        return next;
    }

    async #read(): Promise<void> {
        if (this.status !== 'ready') {
            runInAction(() => {
                this.status = 'loading';
                this.error = undefined;
            });
        }

        try {
            const settings = await this.transport.getBrowserSettings();

            this.#accept(settings);
        } catch {
            runInAction(() => {
                this.status = 'failed';
                this.error = 'load';
            });
        }
    }

    #accept(settings: BrowserSettings): void {
        runInAction(() => {
            this.settings = settings;
            this.status = 'ready';
            this.error = undefined;
            this.#kept = settings.enabled;
        });
        writeStored(this.storage, ENABLED_KEY, settings.enabled);
    }

    /** One change: the revision is read when its turn comes, after any read before it. A change that cannot be confirmed is read back, so the window shows what the daemon holds. */
    #write(send: (revision: string) => Promise<BrowserSettings>): Promise<boolean> {
        runInAction(() => {
            this.pending++;
        });

        return this.#run(async () => {
            const revision = this.settings?.revision;

            try {
                if (revision === undefined) throw new Error('Browser settings are not loaded');

                this.#accept(await send(revision));

                return true;
            } catch {
                await this.#read();

                if (this.status === 'failed') {
                    runInAction(() => {
                        this.settings = undefined;
                        this.error = 'unknown';
                    });
                }

                return false;
            } finally {
                runInAction(() => {
                    this.pending--;
                });
            }
        });
    }
}
