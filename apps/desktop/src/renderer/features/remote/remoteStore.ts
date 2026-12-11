import { makeAutoObservable, runInAction } from 'mobx';

import { backends } from '../backends/backendsStore';

import type { RemoteBridge, RemoteEnvironment, RemoteState, RemoteStatus } from '../../../shared/remote';

const IDLE: RemoteStatus = { state: 'idle' };

/**
 * What the window knows of its remote environments, kept current from the main process (`window.desktop.remote`). One for the window, a value of its own and not a field to reach
 * through the store's context, because the modals (Add folder, Clone repository) stand outside the React tree of the app and still need to know whether the daemon is remote.
 * Switching the active environment reloads the window, so what is read at start is what the page lives with.
 */
export class RemoteEnvironments {
    /** The latest state the main process sent; unset until the first answer, and in a window with no remote bridge. */
    state: RemoteState | undefined;
    /** The bridge the window was started with: unset where the app cannot connect to a remote environment. */
    bridge: RemoteBridge | undefined;
    /** The first read failed: the page says so instead of waiting. */
    readFailed = false;
    /** The restart notice the person closed, so the banner does not bring it back each time the state is sent again. */
    dismissedNotice: string | undefined;

    constructor() {
        makeAutoObservable(this, { bridge: false });
    }

    /** Whether this window can manage remote environments at all. */
    get available(): boolean {
        return this.bridge !== undefined;
    }

    get environments(): readonly RemoteEnvironment[] {
        return this.state?.environments.filter(environment => environment.transport !== 'direct') ?? [];
    }

    /** The environment the window works on, or nothing for this machine's own daemon. */
    get active(): RemoteEnvironment | undefined {
        if (this.enrolled) return undefined;
        const id = this.state?.activeId;

        return id == null ? undefined : this.state?.environments.find(environment => environment.id === id);
    }

    /** Enrolled identity stays separate from SSH host configuration. */
    get enrolled() {
        return this.state?.enrolled;
    }

    get enrolledMachine() {
        const selected = this.enrolled;
        if (!selected) return undefined;
        const connection = backends.connectionOf(selected.connectionId);
        if (
            connection?.status !== 'connected' ||
            connection.backendId !== selected.backendId ||
            connection.user?.id !== selected.userId
        )
            return undefined;
        const directory = backends.directories.get(selected.connectionId);
        if (directory?.error) return undefined;
        return directory?.machines.find(machine => machine.id === selected.machineId);
    }

    get environmentName(): string | undefined {
        return this.enrolled ? (this.enrolledMachine?.name ?? 'Enrolled machine') : this.active?.name;
    }

    /** The daemon is on another machine: paths are the server's, and what needs this machine's disk or programs does not apply. */
    get remote(): boolean {
        return this.enrolled !== undefined || this.state?.activeId != null;
    }

    /** The connection to the active environment is not up (lost and being retried, or given up): the window still shows what it had, and says so. */
    get interrupted(): boolean {
        return this.remote && (this.status.state === 'reconnecting' || this.status.state === 'failed');
    }

    /** What the server's restart left behind (the runs it interrupted), while the connection is up and the person has not closed it. */
    get notice(): string | undefined {
        const { status } = this;
        const notice = status.state === 'connected' ? status.notice : undefined;

        return notice !== undefined && notice !== this.dismissedNotice ? notice : undefined;
    }

    get status(): RemoteStatus {
        return this.state?.status ?? IDLE;
    }

    /** The status of one environment: the active one has the state's, the others are idle. */
    statusOf(id: string): RemoteStatus {
        return !this.enrolled && this.state?.activeId === id ? this.status : IDLE;
    }

    /**
     * Takes the bridge, reads the state and follows its changes until the returned function is called. Without a bridge there is nothing to follow. `loaded` settles once the first
     * answer is in, so a caller can wait for the state before it draws what depends on it.
     */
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
                // A change that came while the first read was on its way is newer than the read.
                if (!changed) this.apply(state);
            },
            () =>
                runInAction(() => {
                    this.readFailed = true;
                })
        );

        return { stop: stopListening, loaded };
    }

    dismissNotice(): void {
        this.dismissedNotice = this.status.state === 'connected' ? this.status.notice : undefined;
    }

    apply(state: RemoteState): void {
        // The notice of each restart is the same text, so a closed one stays closed only while the connection stays up: the next restart goes through `reconnecting` and is told again.
        if (state.status.state !== 'connected') this.dismissedNotice = undefined;

        this.state = state;
        this.readFailed = false;
    }
}

/** The window's one set of remote environments, started by `root.ts`. */
export const remoteEnvironments = new RemoteEnvironments();
