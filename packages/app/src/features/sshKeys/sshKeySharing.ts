import { makeAutoObservable, runInAction } from 'mobx';

import type {
    SshApprovalAnswer,
    SshApprovalRequest,
    SshKeysBridge,
    SshSharingState,
    SshSharingUpdate,
} from '../../bridge/sshKeys';

/** What the window knows of the SSH keys this Mac lends to its devices. The main process keeps the settings and decides. */
export class SshKeySharingStore {
    bridge: SshKeysBridge | undefined;
    state: SshSharingState | undefined;
    requests: SshApprovalRequest[] = [];

    constructor() {
        makeAutoObservable(this, { bridge: false });
    }

    start(bridge: SshKeysBridge | undefined): () => void {
        this.bridge = bridge;
        this.state = undefined;
        this.requests = [];
        if (!bridge) return () => undefined;
        let heard = false;
        const stops = [
            bridge.onChanged(state => this.#apply(state)),
            bridge.onRequests(requests => {
                heard = true;
                this.#ask(requests);
            }),
        ];
        // Those that came before this window did.
        void bridge.requests().then(
            requests => {
                if (!heard) this.#ask(requests);
            },
            () => undefined
        );
        return () => {
            for (const stop of stops) stop();
        };
    }

    async refresh(): Promise<void> {
        const state = await this.bridge?.state();
        if (state) this.#apply(state);
    }

    async update(update: SshSharingUpdate): Promise<void> {
        const state = await this.bridge?.update(update);
        if (state) this.#apply(state);
    }

    async answer(id: string, answer: SshApprovalAnswer): Promise<void> {
        await this.bridge?.answer(id, answer);
    }

    #apply(state: SshSharingState): void {
        runInAction(() => {
            this.state = state;
        });
    }

    #ask(requests: SshApprovalRequest[]): void {
        runInAction(() => {
            this.requests = requests;
        });
    }
}

export const sshKeySharing = new SshKeySharingStore();
