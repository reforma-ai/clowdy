import { makeAutoObservable, runInAction } from 'mobx';

import type { RemoteBridge, RemoteEnvironment, RemoteState, RemoteStatus } from '../../bridge/remote';

const IDLE: RemoteStatus = { state: 'idle' };

export type RemoteInstallCheck = 'not-installed' | { error: string };
export type RemoteUpdateCheck = { version: number; available: boolean } | { error: string };

/**
 * Saved SSH remote machines and their connection states, kept current from the main process (`window.desktop.remote`).
 */
export class RemoteEnvironments {
    /** The latest state the main process sent; unset until the first answer, and in a window with no remote bridge. */
    state: RemoteState | undefined;
    /** The bridge the window was started with: unset where the app cannot manage SSH machines. */
    bridge: RemoteBridge | undefined;
    /** The first read failed: the page says so instead of waiting. */
    readFailed = false;
    /** Cached checkInstall outcomes for the active `no-daemon` state so reopening Settings does not re-run SSH probes. */
    readonly installChecks = new Map<string, RemoteInstallCheck>();
    /** Cached checkUpdate outcomes while connected so reopening Settings does not re-probe updates. */
    readonly updateChecks = new Map<string, RemoteUpdateCheck>();

    constructor() {
        makeAutoObservable(this, { bridge: false });
    }

    /** Whether this window can manage SSH remote machines at all. */
    get available(): boolean {
        return this.bridge !== undefined;
    }

    get environments(): readonly RemoteEnvironment[] {
        return this.state?.environments.filter(environment => environment.transport !== 'direct') ?? [];
    }

    statusOf(id: string): RemoteStatus {
        return this.state?.statuses[id] ?? IDLE;
    }

    installCheckOf(id: string): RemoteInstallCheck | undefined {
        return this.installChecks.get(id);
    }

    setInstallCheck(id: string, value: RemoteInstallCheck | undefined): void {
        if (value === undefined) this.installChecks.delete(id);
        else this.installChecks.set(id, value);
    }

    updateCheckOf(id: string): RemoteUpdateCheck | undefined {
        return this.updateChecks.get(id);
    }

    setUpdateCheck(id: string, value: RemoteUpdateCheck | undefined): void {
        if (value === undefined) this.updateChecks.delete(id);
        else this.updateChecks.set(id, value);
    }

    start(bridge: RemoteBridge | undefined): { stop: () => void; loaded: Promise<void> } {
        this.bridge = bridge;
        this.state = undefined;
        this.readFailed = false;
        this.installChecks.clear();
        this.updateChecks.clear();

        if (!bridge) return { stop: () => undefined, loaded: Promise.resolve() };

        let changed = false;
        const stopListening = bridge.onChange(state => {
            changed = true;
            this.apply(state);
        });
        const loaded = bridge.state().then(
            state => {
                if (!changed) this.apply(state);
            },
            () =>
                runInAction(() => {
                    this.readFailed = true;
                })
        );

        return { stop: stopListening, loaded };
    }

    apply(state: RemoteState): void {
        for (const id of this.installChecks.keys()) {
            const next = state.statuses[id];
            if (next?.state !== 'failed' || next.failure !== 'no-daemon') this.installChecks.delete(id);
        }
        for (const id of this.updateChecks.keys()) {
            const next = state.statuses[id];
            if (next?.state !== 'connected' && state.updatingId !== id) this.updateChecks.delete(id);
        }
        this.state = state;
        this.readFailed = false;
    }
}

/** The window's SSH remote machines, started by `root.ts`. */
export const remoteEnvironments = new RemoteEnvironments();
