import { randomUUID } from 'node:crypto';
import { BROWSER_CONTRACT_VERSION, BROWSER_ERROR, browserResultSchema, isTerminalRunStatus } from '@clowdy/protocol';

import { getRun } from '../db/runs';
import { recordBrowserAction } from '../runs/browser-history';

import type { BrowserAction, BrowserActionRequest, BrowserHello, BrowserResult } from '@clowdy/protocol';
import type { Store } from '../store';

/** The desktop owns the actual tabs. The broker never accepts a run identity from an agent. */
export interface BrowserOwner {
    runId: string;
    chatId: string;
}

export interface BrowserConnection {
    send(message: BrowserActionRequest): void;
    close(): void;
}

interface Lease extends BrowserOwner {
    connection: BrowserConnection;
    pending?: {
        actionId: string;
        action: BrowserAction;
        resolve: (value: { actionId: string; result: BrowserResult }) => void;
        reject: (error: Error) => void;
        cleanup: () => void;
    };
}

/**
 * Run-bound leases over the tabs of one desktop: a lost connection, cancellation or the end of the run ends the lease. The desktop must open with a hello that
 * speaks `BROWSER_CONTRACT_VERSION` and lists the action, or the broker sends it nothing, and the tool says to update Clowdy.
 */
export class BrowserBroker {
    #connection?: BrowserConnection;
    #hellos = new WeakMap<BrowserConnection, BrowserHello>();
    #leases = new Map<string, Lease>();

    constructor(
        private readonly timeoutMs = 30_000,
        private readonly store?: Store
    ) {}

    valid(owner: BrowserOwner, leaseId: string): boolean {
        const lease = this.#leases.get(leaseId);
        return !!lease && lease.runId === owner.runId && lease.chatId === owner.chatId && this.#active(owner);
    }

    #active(owner: BrowserOwner): boolean {
        if (!this.store) return true;
        const run = getRun(this.store.db, owner.runId);
        return !!run && run.chatId === owner.chatId && !isTerminalRunStatus(run.status);
    }

    /** Whether the connection spoke this version of the contract and answers the action: anything else gets no request. */
    #speaks(connection: BrowserConnection, action?: BrowserAction): boolean {
        const hello = this.#hellos.get(connection);
        return (
            hello?.version === BROWSER_CONTRACT_VERSION && (action === undefined || hello.actions.includes(action.type))
        );
    }

    stop(): void {
        if (this.#connection) {
            const connection = this.#connection;
            for (const id of this.#leases.keys()) this.#end(id, 'Browser daemon stopped');
            this.#connection = undefined;
            connection.close();
        }
    }

    connect(connection: BrowserConnection): void {
        if (this.#connection) {
            const previous = this.#connection;
            for (const [id, lease] of this.#leases) {
                if (lease.connection === previous) this.#end(id, 'Browser desktop was replaced');
            }
            this.#connection = undefined;
            previous.close();
        }
        this.#connection = connection;
    }

    /** The desktop's first message; a later one replaces it. */
    hello(connection: BrowserConnection, hello: BrowserHello): void {
        if (this.#connection === connection) this.#hellos.set(connection, hello);
    }

    disconnect(connection: BrowserConnection): void {
        if (this.#connection !== connection) return;
        this.#connection = undefined;
        for (const [id, lease] of this.#leases) {
            if (lease.connection === connection) this.#end(id, 'Browser desktop disconnected');
        }
    }

    async open(
        owner: BrowserOwner,
        url: string,
        signal: AbortSignal
    ): Promise<{ leaseId: string; actionId: string; result: BrowserResult }> {
        const connection = this.#connection;
        if (!connection) throw new Error('Browser desktop is unavailable');
        if (!this.#speaks(connection, { type: 'open', url })) throw new Error(BROWSER_ERROR.updateRequired);
        if (!this.#active(owner)) throw new Error('Browser run is no longer active');
        const leaseId = randomUUID();
        this.#leases.set(leaseId, { ...owner, connection });
        try {
            const response = await this.action(owner, leaseId, { type: 'open', url }, signal);
            if (!this.#leases.has(leaseId)) throw new Error('Browser lease is unavailable');
            return { leaseId, ...response };
        } catch (error) {
            this.#end(leaseId, 'Browser tab could not be opened');
            throw error;
        }
    }

    action(
        owner: BrowserOwner,
        leaseId: string,
        action: BrowserAction,
        signal: AbortSignal
    ): Promise<{ actionId: string; result: BrowserResult }> {
        const lease = this.#leases.get(leaseId);
        if (!lease || lease.runId !== owner.runId || lease.chatId !== owner.chatId || !this.#active(owner))
            return Promise.reject(new Error('Browser lease is unavailable'));
        if (!this.#speaks(lease.connection, action)) return Promise.reject(new Error(BROWSER_ERROR.updateRequired));
        if (lease.pending) return Promise.reject(new Error('Browser tab is busy'));
        if (signal.aborted) {
            this.#end(leaseId, 'Browser action was cancelled');
            return Promise.reject(new Error('Browser action was cancelled'));
        }
        const actionId = randomUUID();
        return new Promise<{ actionId: string; result: BrowserResult }>((resolve, reject) => {
            const cancel = () => this.#end(leaseId, 'Browser action was cancelled');
            const timeout = setTimeout(() => this.#end(leaseId, 'Browser action timed out'), this.timeoutMs);
            signal.addEventListener('abort', cancel, { once: true });
            lease.pending = {
                actionId,
                resolve,
                reject,
                cleanup: () => {
                    clearTimeout(timeout);
                    signal.removeEventListener('abort', cancel);
                },
                action,
            };
            try {
                lease.connection.send({ type: 'action', ...owner, actionId, leaseId, action });
            } catch {
                this.#end(leaseId, 'Browser desktop disconnected');
            }
        }).then(result => {
            if (this.#leases.get(leaseId) !== lease) throw new Error('Browser lease is unavailable');
            return result;
        });
    }

    /** A late or foreign reply cannot complete another action. */
    reply(connection: BrowserConnection, leaseId: string, actionId: string, result: unknown, error?: string): void {
        const lease = this.#leases.get(leaseId);
        const pending = lease?.pending;
        if (!lease || lease.connection !== connection || !pending || pending.actionId !== actionId) return;
        if (!this.#active(lease)) {
            this.#end(leaseId, 'Browser run ended');
            return;
        }
        lease.pending = undefined;
        pending.cleanup();
        if (error) {
            pending.reject(new Error(error));
            return;
        }
        try {
            const parsed = browserResultSchema.safeParse(result);
            if (!parsed.success) throw new Error('Invalid browser result');
            const value = parsed.data;
            // The chat's row shows the capture made for it; the model's own capture is the fallback.
            const screenshot = value.uiImage ?? value.image;
            if (this.store)
                recordBrowserAction(this.store, {
                    runId: lease.runId,
                    actionId,
                    name: `browser_${pending.action.type}`,
                    input: pending.action,
                    ...(value.text !== undefined && { output: value.text }),
                    ...(screenshot && { screenshot }),
                });
            pending.resolve({ actionId, result: value });
        } catch (failure) {
            pending.reject(failure instanceof Error ? failure : new Error('Invalid browser result'));
        }
    }

    closeRun(runId: string): void {
        for (const [id, lease] of this.#leases) {
            if (lease.runId === runId) this.#end(id, 'Browser run ended');
        }
    }

    #end(leaseId: string, reason: string): void {
        const lease = this.#leases.get(leaseId);
        if (!lease) return;
        this.#leases.delete(leaseId);
        lease.pending?.cleanup();
        lease.pending?.reject(new Error(reason));
    }
}
