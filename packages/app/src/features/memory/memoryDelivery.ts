import { makeAutoObservable, reaction, runInAction } from 'mobx';

import { pairThisComputer } from '../backends/backendActions';
import { isConnected, membershipOn } from '../backends/backendsView';
import { inputOf, isMissing, listNotes, type MemoryImportResult, memoryPath } from './memoryApi';

import type { MemoryNote, MemorySettings } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';
import type { Transport } from '../../daemon/transport';
import type { Backends } from '../backends/backendsStore';

/** The local backend's connection, when it answers. */
export function localConnectionOf(backends: Backends): BackendConnection | undefined {
    const local = backends.connections.find(connection => connection.kind === 'local');

    return local && isConnected(local) ? local : undefined;
}

/**
 * Where the user's personal notes live: the active remote when the user is signed in to it and it answers, otherwise this computer's
 * own backend. Nothing while the list of connections is not in yet, or nothing answers.
 */
export function personalHomeOf(backends: Backends): BackendConnection | undefined {
    if (!backends.loaded) return undefined;

    const remote = backends.activeRemote;

    if (remote && isConnected(remote) && remote.user) return remote;

    return localConnectionOf(backends);
}

/**
 * Agent memory on the daemon this window drives: the one switch, and the backend that holds the user's personal notes. The daemon
 * keeps both (`RootSnapshot.memory`, `settings.setMemory`); the window tells it the home whenever sign-in or the active remote changes,
 * pairs this computer with that backend first when it is not a machine there yet, and moves personal notes written on this computer
 * to a remote home (names already there keep the remote's note; the moved local copies are deleted).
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
    /** Per remote home, the local notes it refused by name, at the revision it refused: not offered again until they change. */
    readonly #kept = new Map<string, Map<string, number>>();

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

        if (home.kind !== 'local') await this.#moveLocalNotes(backends, home).catch(() => undefined);
    }

    /** The home, with this computer a machine there; the local backend when pairing with the remote one fails. */
    async #pairedHome(backends: Backends): Promise<BackendConnection | undefined> {
        const home = personalHomeOf(backends);
        const local = localConnectionOf(backends);

        for (const candidate of home && home !== local ? [home, local] : [local]) {
            if (!candidate) continue;
            if (membershipOn(backends.worker.memberships, candidate.backendId)) return candidate;

            try {
                await pairThisComputer(backends, candidate);
                return candidate;
            } catch {
                // An SSH-only or refusing backend: personal notes stay on this computer.
            }
        }

        return undefined;
    }

    /**
     * Moves the personal notes kept on this computer's backend to the remote home: a note the remote already has by name stays here, and is
     * not offered again to that home until it changes. A moved local copy is deleted only at the revision that was imported: one edited
     * meanwhile stays here, offered again like a refused one.
     */
    async #moveLocalNotes(backends: Backends, home: BackendConnection): Promise<void> {
        const local = localConnectionOf(backends);

        if (!local) return;

        const from = { connectionId: local.id };
        const homeKey = `${home.backendId}:${home.user?.id ?? ''}`;
        const kept = this.#kept.get(homeKey) ?? new Map<string, number>();
        const summaries = await listNotes(backends, from);
        const offered = (summaries ?? []).filter(note => kept.get(note.name) !== note.revision);

        if (offered.length === 0) return;

        const notes = (
            await Promise.all(
                offered.map(summary =>
                    backends.request<MemoryNote>(local.id, 'GET', memoryPath(from, summary.id)).catch(error => {
                        if (isMissing(error)) return undefined;
                        throw error;
                    })
                )
            )
        ).filter(note => note !== undefined);

        if (notes.length === 0) return;

        let result: MemoryImportResult;

        try {
            result = await backends.request<MemoryImportResult>(home.id, 'POST', '/v1/memory/import', {
                notes: notes.map(inputOf),
            });
        } catch (error) {
            if (isMissing(error)) return;
            throw error;
        }

        const skipped = new Set(result.skipped);

        for (const note of notes) {
            if (skipped.has(note.name)) {
                kept.set(note.name, note.revision);
                continue;
            }

            const current = await backends
                .request<MemoryNote>(local.id, 'GET', memoryPath(from, note.id))
                .catch(() => undefined);

            if (current?.revision === note.revision)
                await backends.request(local.id, 'DELETE', memoryPath(from, note.id));
        }

        this.#kept.set(homeKey, kept);
    }
}
