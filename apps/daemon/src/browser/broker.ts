import { randomUUID } from 'node:crypto';
import { isTerminalRunStatus } from '@clowdy/protocol';

import { getRun } from '../db/runs';
import { withResultImage } from '../engine/tool-result';
import { recordBrowserAction } from '../runs/browser-history';

import type { Store } from '../store';

/** The desktop owns the actual tabs. The broker never accepts a run identity from an agent. */
export interface BrowserOwner {
    runId: string;
    chatId: string;
}

export type BrowserAction =
    | { type: 'open'; url: string }
    | { type: 'navigate'; url: string }
    | { type: 'inspect' }
    | { type: 'click'; x: number; y: number }
    | { type: 'type'; text: string }
    | { type: 'key'; key: string }
    | { type: 'scroll'; x: number; y: number; deltaX: number; deltaY: number }
    | { type: 'screenshot' };

export interface BrowserRequest extends BrowserOwner {
    type: 'action';
    actionId: string;
    leaseId: string;
    action: BrowserAction;
}

export type BrowserMessage = BrowserRequest | { type: 'revoke' | 'released'; leaseId: string };
export interface BrowserConnection {
    send(message: BrowserMessage): void;
    close(): void;
}

interface Lease extends BrowserOwner {
    connection: BrowserConnection;
    pending?: {
        actionId: string;
        action: BrowserAction;
        resolve: (value: { actionId: string; result: unknown }) => void;
        reject: (error: Error) => void;
        cleanup: () => void;
    };
}

/** Run-bound leases: a lost connection, cancellation or takeover invalidates the entire lease. */
export class BrowserBroker {
    #connection?: BrowserConnection;
    #leases = new Map<string, Lease>();
    #releasing = new Map<string, BrowserConnection>();
    #closing = new Set<BrowserConnection>();
    #released = new Set<string>();

    constructor(
        private readonly timeoutMs = 30_000,
        private readonly store?: Store
    ) {}

    valid(owner: BrowserOwner, leaseId: string): boolean {
        const lease = this.#leases.get(leaseId);
        return !!lease && lease.runId === owner.runId && lease.chatId === owner.chatId && this.#active(owner);
    }

    /** Once captured, a result contains only pre-takeover data and cannot acquire new browser access. */
    delivery(owner: BrowserOwner, leaseId: string): (() => void) | undefined {
        if (!this.valid(owner, leaseId)) return undefined;
        return () => undefined;
    }

    #release(leaseId: string): void {
        const connection = this.#releasing.get(leaseId);
        if (!connection) return;
        try {
            connection.send({ type: 'released', leaseId });
        } catch {
            // A reconnect can ask again, including after outstanding deliveries are acknowledged.
            return;
        }
        this.#releasing.delete(leaseId);
        this.#released.add(leaseId);
        if (this.#released.size > 256) this.#released.delete(this.#released.values().next().value as string);
        if (this.#closing.has(connection) && ![...this.#releasing.values()].includes(connection)) {
            this.#closing.delete(connection);
            connection.close();
        }
    }

    #active(owner: BrowserOwner): boolean {
        if (!this.store) return true;
        const run = getRun(this.store.db, owner.runId);
        return !!run && run.chatId === owner.chatId && !isTerminalRunStatus(run.status);
    }

    stop(): void {
        if (this.#connection) {
            const connection = this.#connection;
            for (const id of this.#leases.keys()) this.#revoke(id, 'Browser daemon stopped', true);
            this.#connection = undefined;
            connection.close();
        }
    }

    connect(connection: BrowserConnection): void {
        if (this.#connection) {
            const previous = this.#connection;
            for (const [id, lease] of this.#leases) {
                if (lease.connection === previous) this.#revoke(id, 'Browser desktop was replaced', true);
            }
            this.#connection = undefined;
            if ([...this.#releasing.values()].includes(previous)) this.#closing.add(previous);
            else previous.close();
        }
        this.#connection = connection;
    }

    disconnect(connection: BrowserConnection): void {
        if (this.#connection !== connection) return;
        this.#connection = undefined;
        for (const [id, lease] of this.#leases) {
            if (lease.connection === connection) this.#revoke(id, 'Browser desktop disconnected', false);
        }
    }

    /** Only the connection that holds a lease can report takeover. */
    takeover(connection: BrowserConnection, leaseId: string): void {
        if (this.#leases.get(leaseId)?.connection === connection)
            this.#revoke(leaseId, 'Browser control was taken over', false);
        else if (this.#connection === connection && this.#releasing.has(leaseId)) {
            this.#releasing.set(leaseId, connection);
            this.#release(leaseId);
        } else if (this.#connection === connection && this.#released.has(leaseId)) {
            connection.send({ type: 'released', leaseId });
        }
    }

    async open(
        owner: BrowserOwner,
        url: string,
        signal: AbortSignal
    ): Promise<{ leaseId: string; actionId: string; result: unknown }> {
        const connection = this.#connection;
        if (!connection) throw new Error('Browser desktop is unavailable');
        if (!this.#active(owner)) throw new Error('Browser run is no longer active');
        const leaseId = randomUUID();
        this.#leases.set(leaseId, { ...owner, connection });
        try {
            const response = await this.action(owner, leaseId, { type: 'open', url }, signal);
            if (!this.#leases.has(leaseId)) throw new Error('Browser lease is unavailable');
            return { leaseId, ...response };
        } catch (error) {
            this.#revoke(leaseId, 'Browser tab could not be opened', true);
            throw error;
        }
    }

    action(
        owner: BrowserOwner,
        leaseId: string,
        action: BrowserAction,
        signal: AbortSignal
    ): Promise<{ actionId: string; result: unknown }> {
        const lease = this.#leases.get(leaseId);
        if (!lease || lease.runId !== owner.runId || lease.chatId !== owner.chatId || !this.#active(owner))
            return Promise.reject(new Error('Browser lease is unavailable'));
        if (lease.pending) return Promise.reject(new Error('Browser tab is busy'));
        if (signal.aborted) {
            this.#revoke(leaseId, 'Browser action was cancelled', true);
            return Promise.reject(new Error('Browser action was cancelled'));
        }
        const actionId = randomUUID();
        return new Promise<{ actionId: string; result: unknown }>((resolve, reject) => {
            const cancel = () => this.#revoke(leaseId, 'Browser action was cancelled', true);
            const timeout = setTimeout(() => this.#revoke(leaseId, 'Browser action timed out', true), this.timeoutMs);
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
                this.#revoke(leaseId, 'Browser desktop disconnected', true);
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
            this.#revoke(leaseId, 'Browser run ended', true);
            return;
        }
        lease.pending = undefined;
        pending.cleanup();
        if (error) pending.reject(new Error(error));
        else {
            try {
                const value = result as { url?: unknown; text?: unknown; image?: unknown };
                if (
                    !value ||
                    typeof value !== 'object' ||
                    typeof value.url !== 'string' ||
                    value.url.length > 8192 ||
                    (value.text !== undefined && (typeof value.text !== 'string' || value.text.length > 100_000))
                )
                    throw new Error('Invalid browser result');
                const image = value.image as { mimeType?: unknown; data?: unknown } | undefined;
                if (
                    image &&
                    (image.mimeType !== 'image/png' ||
                        typeof image.data !== 'string' ||
                        image.data.length > 4 * 1024 * 1024)
                )
                    throw new Error('Invalid browser screenshot');
                if (this.store && ['open', 'navigate', 'screenshot'].includes(pending.action.type) && !image)
                    throw new Error('Browser screenshot is unavailable');
                if (image) withResultImage({}, { mimeType: 'image/png', data: image.data as string });
                if (this.store)
                    recordBrowserAction(this.store, {
                        runId: lease.runId,
                        actionId,
                        name: pending.action.type === 'open' ? 'browser_open' : `browser_${pending.action.type}`,
                        input: pending.action,
                        ...(typeof value.text === 'string' && { output: value.text }),
                        ...(image && { screenshot: { mimeType: 'image/png' as const, data: image.data as string } }),
                    });
                pending.resolve({ actionId, result });
            } catch (failure) {
                pending.reject(failure instanceof Error ? failure : new Error('Invalid browser result'));
            }
        }
    }

    closeRun(runId: string): void {
        for (const [id, lease] of this.#leases) {
            if (lease.runId === runId) this.#revoke(id, 'Browser run ended', true);
        }
    }

    #revoke(leaseId: string, reason: string, notify: boolean): void {
        const lease = this.#leases.get(leaseId);
        if (!lease) return;
        this.#leases.delete(leaseId);
        this.#releasing.set(leaseId, lease.connection);
        lease.pending?.cleanup();
        lease.pending?.reject(new Error(reason));
        if (notify) {
            try {
                lease.connection.send({ type: 'revoke', leaseId });
            } catch {
                // The connection has already gone away.
            }
        }
        this.#release(leaseId);
    }
}
