import { makeAutoObservable, reaction, runInAction } from 'mobx';

import { pairThisComputer } from '../backends/backendActions';
import { isConnected, membershipOn } from '../backends/backendsView';

import type { MemorySettings } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';
import type { Transport } from '../../daemon/transport';
import type { Backends } from '../backends/backendsStore';

/** Where the user's personal notes live: the active remote, while the user is signed in to it and it answers. */
export function personalHomeOf(backends: Backends): BackendConnection | undefined {
    const remote = backends.loaded ? backends.activeRemote : undefined;

    return remote && isConnected(remote) && remote.user ? remote : undefined;
}

/**
 * Agent memory on the daemon this window drives: the one switch, and the backend that holds the user's personal notes. The daemon
 * keeps both (`RootSnapshot.memory`, `settings.setMemory`); the window tells it the home whenever sign-in or the active remote changes,
 * and pairs this computer with that backend first when it is not a machine there yet.
 */
export class MemorySettingsStore {
    /** What the daemon holds; `undefined` before its snapshot, and for a daemon without memory. */
    settings: MemorySettings | undefined = undefined;
    readonly #backends: Backends | undefined;
    #transport: Transport | undefined;
    #stopWatching: (() => void) | undefined;
    #delivering: Promise<void> | undefined;
    #again = false;
    #disposed = false;

    constructor(backends: Backends | undefined) {
        this.#backends = backends;
        makeAutoObservable(this);
    }

    /** The daemon knows memory: the switch can be shown and set. */
    get supported(): boolean {
        return this.settings !== undefined;
    }

    get enabled(): boolean {
        return this.settings?.enabled ?? false;
    }

    /** Takes the daemon's settings from its snapshot and starts telling it the home. */
    connect(memory: MemorySettings | undefined, transport: Transport): void {
        this.settings = memory ? { ...memory } : undefined;
        this.#transport = transport;

        const backends = this.#backends;

        if (!memory || !backends || this.#disposed) return;

        if (this.#stopWatching) {
            void this.deliver();
            return;
        }

        this.#stopWatching = reaction(
            () => {
                const home = personalHomeOf(backends);

                return backends.workerStatus === 'ready' && home
                    ? `${home.id}:${home.backendId}:${home.user?.id ?? ''}`
                    : '';
            },
            key => {
                if (key) void this.deliver();
            },
            { fireImmediately: true }
        );
    }

    /** Tells the daemon the current home, once at a time: a change that comes while one is on its way is delivered after it. */
    deliver(): Promise<void> {
        if (this.#delivering) {
            this.#again = true;
            return this.#delivering;
        }

        const run = async () => {
            try {
                do {
                    this.#again = false;
                    await this.#deliverOnce();
                } while (this.#again && !this.#disposed);
            } finally {
                this.#delivering = undefined;
            }
        };

        this.#delivering = run();

        return this.#delivering;
    }

    /** Turns all memory on or off. Answers whether the daemon kept it; a refusal puts the switch back. */
    async setEnabled(enabled: boolean): Promise<boolean> {
        const transport = this.#transport;
        const before = this.settings;

        if (!transport || !before) return false;

        this.settings = { ...before, enabled };

        const kept = await transport
            .command({ type: 'settings.setMemory', enabled })
            .then(result => result.ok)
            .catch(() => false);

        if (!kept) {
            runInAction(() => {
                if (this.settings) this.settings = { ...this.settings, enabled: before.enabled };
            });
        }

        return kept;
    }

    dispose(): void {
        this.#disposed = true;
        this.#stopWatching?.();
        this.#stopWatching = undefined;
    }

    async #deliverOnce(): Promise<void> {
        const backends = this.#backends;
        const transport = this.#transport;

        if (!backends || !transport || !this.settings || backends.workerStatus !== 'ready') return;

        const home = await this.#pairedHome(backends);

        if (!home?.backendId || this.#disposed) return;

        if (this.settings.personalBackendId !== home.backendId) {
            const backendId = home.backendId;
            const kept = await transport
                .command({ type: 'settings.setMemory', personalBackendId: backendId })
                .then(result => result.ok)
                .catch(() => false);

            if (!kept) return;

            runInAction(() => {
                if (this.settings) this.settings = { ...this.settings, personalBackendId: backendId };
            });
        }
    }

    /** The home, with this computer a machine there; nothing while the backend refuses the pairing. */
    async #pairedHome(backends: Backends): Promise<BackendConnection | undefined> {
        const home = personalHomeOf(backends);

        if (!home) return undefined;
        if (membershipOn(backends.worker.memberships, home.backendId)) return home;

        return pairThisComputer(backends, home).then(
            () => home,
            () => undefined
        );
    }
}
