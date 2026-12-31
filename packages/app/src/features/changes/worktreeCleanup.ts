import { makeAutoObservable, runInAction } from 'mobx';

import { isUnknownRequest, type Transport, TransportError } from '../../daemon/transport';

import type { WorktreeCleanupDelay } from '@clowdy/protocol';
import type { DaemonSession } from '../../stores/DaemonSession';

export type WorktreeCleanupTransport = Pick<Transport, 'getWorktreeCleanup' | 'setWorktreeCleanup'>;

const isUnsupportedError = (error: unknown): boolean =>
    (error instanceof TransportError && error.status === 404) || isUnknownRequest(error);

/**
 * Automatic idle worktree cleanup delay, as the daemon of one device has it. Settings pages for that device read the
 * same store. An older daemon without `/v1/worktree-cleanup` marks `unsupported` so Settings shows an update hint.
 */
export class WorktreeCleanupSetting {
    delay: WorktreeCleanupDelay | undefined = undefined;
    /** The last read failed for a reason other than an older daemon. */
    error: unknown = undefined;
    /** The daemon does not know `/v1/worktree-cleanup`. */
    unsupported = false;
    saving = false;
    #reading: Promise<WorktreeCleanupDelay | undefined> | undefined;
    #revision = 0;

    constructor(private readonly transport: WorktreeCleanupTransport) {
        makeAutoObservable<WorktreeCleanupSetting, 'transport'>(this, { transport: false });
    }

    /** Asks the daemon. Answers `undefined` when it cannot tell or is unsupported. */
    read(): Promise<WorktreeCleanupDelay | undefined> {
        this.#reading ??= this.#read().finally(() => {
            this.#reading = undefined;
        });
        return this.#reading;
    }

    /** The choice, asked for when it is not known yet. */
    async known(): Promise<WorktreeCleanupDelay | undefined> {
        return this.delay ?? this.read();
    }

    async #read(): Promise<WorktreeCleanupDelay | undefined> {
        const revision = this.#revision;
        try {
            const { delay } = await this.transport.getWorktreeCleanup();
            runInAction(() => {
                if (revision === this.#revision) {
                    this.delay = delay;
                    this.unsupported = false;
                }
                this.error = undefined;
            });
        } catch (error) {
            if (isUnsupportedError(error)) {
                runInAction(() => {
                    if (revision === this.#revision) {
                        this.unsupported = true;
                        this.delay = undefined;
                    }
                    this.error = undefined;
                });
            } else {
                runInAction(() => {
                    this.error = error;
                });
            }
        }
        return this.delay;
    }

    /** Stores the delay, shown at once and taken back when the daemon refuses it. */
    async save(delay: WorktreeCleanupDelay): Promise<void> {
        if (this.unsupported) return;
        const previous = this.delay;
        const revision = ++this.#revision;
        this.delay = delay;
        this.saving = true;
        try {
            const saved = await this.transport.setWorktreeCleanup(delay);
            runInAction(() => {
                if (revision === this.#revision) {
                    this.delay = saved.delay;
                    this.unsupported = false;
                    this.error = undefined;
                }
            });
        } catch (error) {
            if (isUnsupportedError(error)) {
                runInAction(() => {
                    if (revision === this.#revision) {
                        this.unsupported = true;
                        this.delay = undefined;
                        this.error = undefined;
                    }
                });
                return;
            }
            runInAction(() => {
                if (revision === this.#revision) this.delay = previous;
            });
            throw error;
        } finally {
            runInAction(() => {
                if (revision === this.#revision) this.saving = false;
            });
        }
    }
}

const kept = new WeakMap<WorktreeCleanupTransport, WorktreeCleanupSetting>();

/** The one the window holds for the device of `transport`, read when it is first asked for. */
export function worktreeCleanupOf(
    transport: WorktreeCleanupTransport,
    session?: Pick<DaemonSession, 'transport' | 'gatedTransport'>
): WorktreeCleanupSetting {
    let setting = (session && (kept.get(session.transport) ?? kept.get(session.gatedTransport))) ?? kept.get(transport);
    if (!setting) {
        setting = new WorktreeCleanupSetting(transport);
        kept.set(transport, setting);
        void setting.read();
    }
    if (session) {
        kept.set(session.transport, setting);
        kept.set(session.gatedTransport, setting);
    }
    return setting;
}
