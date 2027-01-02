import { makeAutoObservable, observable, runInAction } from 'mobx';

import { TransportError } from '../../daemon/transport';

import type { SudoApprovalAnswer, SudoApprovalRequest } from '@clowdy/protocol';

/** Sends the answer to the device that asked. */
export type SudoAnswerSender = (id: string, answer: SudoApprovalAnswer) => Promise<void>;

export interface PendingSudoApproval {
    daemonId: string;
    deviceName: string;
    request: SudoApprovalRequest;
    answer: (answer: SudoApprovalAnswer) => Promise<void>;
}

/** The sudo questions of every connected device. A password only passes through `answer` and is never kept here. */
export class SudoApprovalsStore {
    readonly #sessions = observable.map<string, PendingSudoApproval[]>({}, { deep: false });
    /** Answered here but maybe still in a list that was read before the answer arrived, by device. */
    readonly #answered = new Map<string, Set<string>>();

    constructor() {
        makeAutoObservable(this);
    }

    /** The oldest question first, whichever device it is from. */
    get requests(): PendingSudoApproval[] {
        return [...this.#sessions.values()].flat().sort((a, b) => a.request.createdAt - b.request.createdAt);
    }

    setSessionRequests(
        daemonId: string,
        deviceName: string,
        requests: readonly SudoApprovalRequest[],
        send: SudoAnswerSender
    ): void {
        const answered = this.#answered.get(daemonId);
        for (const id of answered ?? []) if (!requests.some(request => request.id === id)) answered?.delete(id);
        const pending = requests.filter(({ id }) => !answered?.has(id));
        if (pending.length === 0) {
            this.#sessions.delete(daemonId);
            return;
        }
        this.#sessions.set(
            daemonId,
            pending.map(request => ({ daemonId, deviceName, request, answer: answer => send(request.id, answer) }))
        );
    }

    dropSession(daemonId: string): void {
        this.#sessions.delete(daemonId);
        this.#answered.delete(daemonId);
    }

    /** Rejects when the device did not take the answer. The question stays then, unless the device no longer has it. */
    async answer(daemonId: string, id: string, answer: SudoApprovalAnswer): Promise<void> {
        const pending = this.#sessions.get(daemonId)?.find(({ request }) => request.id === id);
        if (!pending) return;
        try {
            await pending.answer(answer);
        } catch (error) {
            if (error instanceof TransportError && error.status === 404) this.#settle(daemonId, id);
            throw error;
        }
        this.#settle(daemonId, id);
    }

    #settle(daemonId: string, id: string): void {
        const pending = this.#sessions.get(daemonId);
        if (!pending) return;
        const answered = this.#answered.get(daemonId) ?? new Set();
        this.#answered.set(daemonId, answered.add(id));
        runInAction(() =>
            this.#sessions.set(
                daemonId,
                pending.filter(({ request }) => request.id !== id)
            )
        );
    }
}
