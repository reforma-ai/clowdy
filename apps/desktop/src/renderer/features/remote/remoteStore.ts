import { makeAutoObservable, runInAction } from 'mobx';

import type { RemoteBridge, RemoteEnvironment, RemoteState, RemoteStatus } from '../../../shared/remote';

const IDLE: RemoteStatus = { state: 'idle' };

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

    start(bridge: RemoteBridge | undefined): { stop: () => void; loaded: Promise<void> } {
        this.bridge = bridge;
        this.state = undefined;
        this.readFailed = false;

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
        this.state = state;
        this.readFailed = false;
    }
}

/** The window's SSH remote machines, started by `root.ts`. */
export const remoteEnvironments = new RemoteEnvironments();
