import { makeAutoObservable, runInAction } from 'mobx';

import { isUnknownRequest, type Transport, TransportError } from '../../daemon/transport';
import { browserStorage, readStored, removeStored } from '../../stores/storage';
import { sourceControlPreferences } from './sourceControlPreferences';

import type { GitAutoUpdateInterval, GitSmartModeSettings } from '@clowdy/protocol';
import type { DaemonSession } from '../../stores/DaemonSession';

/** Where the window kept the choice for this computer before its daemon did. */
const LEGACY_KEY = 'clowdy:smart-mode';

export type SmartModeTransport = Pick<Transport, 'getGitSmartMode' | 'setGitSmartMode' | 'isLocal'>;

const isUnsupportedError = (error: unknown): boolean =>
    (error instanceof TransportError && error.status === 404) || isUnknownRequest(error);

/**
 * Smart mode and background checkout update frequency, as the daemon of one device has them. Settings and branch dialogs for a folder on that device read the
 * same store. An older daemon without `/v1/git-smart-mode` falls back to the window's legacy Smart mode preference and disables background updates.
 */
export class GitSmartMode {
    enabled: boolean | undefined = undefined;
    autoUpdateInterval: GitAutoUpdateInterval | undefined = undefined;
    /** The last read failed for a reason other than an older daemon. */
    error: unknown = undefined;
    /** The daemon does not know `/v1/git-smart-mode`. */
    unsupported = false;
    saving = false;
    #reading: Promise<boolean> | undefined;
    #revision = 0;

    constructor(private readonly transport: SmartModeTransport) {
        makeAutoObservable<GitSmartMode, 'transport'>(this, { transport: false });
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
            const settings = await this.#ask();
            runInAction(() => {
                // A choice made meanwhile is newer than this answer.
                if (revision === this.#revision) {
                    this.enabled = settings.enabled;
                    this.autoUpdateInterval = settings.autoUpdateInterval;
                    this.unsupported = false;
                }
                this.error = undefined;
            });
        } catch (error) {
            if (isUnsupportedError(error)) {
                runInAction(() => {
                    if (revision === this.#revision) {
                        this.unsupported = true;
                        this.enabled = sourceControlPreferences.smartMode;
                        this.autoUpdateInterval = undefined;
                    }
                    this.error = undefined;
                });
            } else {
                runInAction(() => {
                    this.error = error;
                });
            }
        }
        return this.enabled ?? false;
    }

    /** The choice of an older window is handed over once, to the daemon of the computer it was made on, which keeps its own if it has one. */
    async #ask(): Promise<GitSmartModeSettings> {
        const storage = this.transport.isLocal ? browserStorage() : undefined;
        const legacy = readStored(storage, LEGACY_KEY);
        if (typeof legacy !== 'boolean') return this.transport.getGitSmartMode();
        const answer = await this.transport.setGitSmartMode({ enabled: legacy, migrate: true });
        removeStored(storage, LEGACY_KEY);
        return answer;
    }

    /** Stores Smart mode, shown at once and taken back when the daemon refuses it. Falls back to legacy storage on older daemons. */
    async saveEnabled(enabled: boolean): Promise<void> {
        if (this.unsupported) {
            this.#revision++;
            this.enabled = enabled;
            sourceControlPreferences.setSmartMode(enabled);
            return;
        }
        const previous = this.enabled;
        const revision = ++this.#revision;
        this.enabled = enabled;
        this.saving = true;
        try {
            const saved = await this.transport.setGitSmartMode({ enabled });
            runInAction(() => {
                if (revision === this.#revision) {
                    this.enabled = saved.enabled;
                    this.autoUpdateInterval = saved.autoUpdateInterval;
                    this.unsupported = false;
                    this.error = undefined;
                }
            });
        } catch (error) {
            if (isUnsupportedError(error)) {
                runInAction(() => {
                    if (revision === this.#revision) {
                        this.unsupported = true;
                        this.enabled = enabled;
                        this.autoUpdateInterval = undefined;
                        this.error = undefined;
                    }
                });
                sourceControlPreferences.setSmartMode(enabled);
                return;
            }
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

    /** Stores the background update frequency, shown at once and taken back when the daemon refuses it. */
    async saveAutoUpdateInterval(autoUpdateInterval: GitAutoUpdateInterval): Promise<void> {
        if (this.unsupported) return;
        const previous = this.autoUpdateInterval;
        const revision = ++this.#revision;
        this.autoUpdateInterval = autoUpdateInterval;
        this.saving = true;
        try {
            const saved = await this.transport.setGitSmartMode({ autoUpdateInterval });
            runInAction(() => {
                if (revision === this.#revision) {
                    this.enabled = saved.enabled;
                    this.autoUpdateInterval = saved.autoUpdateInterval;
                    this.unsupported = false;
                    this.error = undefined;
                }
            });
        } catch (error) {
            if (isUnsupportedError(error)) {
                runInAction(() => {
                    if (revision === this.#revision) {
                        this.unsupported = true;
                        this.enabled = sourceControlPreferences.smartMode;
                        this.autoUpdateInterval = undefined;
                        this.error = undefined;
                    }
                });
                return;
            }
            runInAction(() => {
                if (revision === this.#revision) this.autoUpdateInterval = previous;
            });
            throw error;
        } finally {
            runInAction(() => {
                if (revision === this.#revision) this.saving = false;
            });
        }
    }
}

const kept = new WeakMap<SmartModeTransport, GitSmartMode>();

/** The one the window holds for the device of `transport`, read when it is first asked for. */
export function gitSmartModeOf(
    transport: SmartModeTransport,
    session?: Pick<DaemonSession, 'transport' | 'gatedTransport'>
): GitSmartMode {
    let smartMode =
        (session && (kept.get(session.transport) ?? kept.get(session.gatedTransport))) ?? kept.get(transport);
    if (!smartMode) {
        smartMode = new GitSmartMode(transport);
        kept.set(transport, smartMode);
        void smartMode.read();
    }
    if (session) {
        kept.set(session.transport, smartMode);
        kept.set(session.gatedTransport, smartMode);
    }
    return smartMode;
}
