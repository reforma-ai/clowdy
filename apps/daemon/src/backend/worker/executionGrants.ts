import {
    EXECUTION_GRANT_MAX_TTL_MS,
    EXECUTION_GRANT_RPC_TIMEOUT_MS,
    isExecutionGrantSpaceId,
    isOpaqueClientId,
    MAX_EXECUTION_GRANTS_PER_PEER,
} from '@clowdy/protocol';

import { isRequestId } from '../workspace/wire';

export interface WorkerGrantLease {
    readonly grantId: string;
    readonly clientId: string;
    readonly spaceId: string;
    readonly expiresAt: number;
    readonly signal: AbortSignal;
    assertCurrent(): void;
    verify(signal?: AbortSignal): Promise<void>;
    subscribe(onLoss: () => void): () => void;
    release(): void;
}

export interface WorkerExecutionGrantChannel {
    readonly negotiated: boolean;
    acquire(
        requestId: string,
        spaceId: string,
        options?: { ttlMs?: number; signal?: AbortSignal }
    ): Promise<WorkerGrantLease>;
}

interface PendingAcquire {
    readonly requestId: string;
    readonly spaceId: string;
    readonly resolve: (lease: WorkerGrantLease) => void;
    readonly reject: (error: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
    readonly cleanupSignal: () => void;
    cancelled: boolean;
    settled: boolean;
    readonly done: Promise<void>;
    readonly markDone: () => void;
}

interface PendingCheck {
    readonly grantId: string;
    readonly resolve: (result: { clientId: string; ttlMs: number }) => void;
    readonly reject: (error: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
}

interface ActiveLocalGrant {
    readonly grantId: string;
    readonly clientId: string;
    readonly spaceId: string;
    expiresAt: number;
    readonly abort: AbortController;
    timer: ReturnType<typeof setTimeout>;
    /** The check on the wire, and when it was sent on the worker's monotonic clock. */
    inFlight?: { sentAt: number; result: Promise<void> };
    /** The check that follows it, for callers who came too late to share its answer. */
    followUp?: Promise<void>;
    /** When the last check that the relay confirmed was sent. */
    confirmedAt?: number;
}

/**
 * How long one confirmation answers for, from when the question was sent: a late answer tells about the past. One
 * browser action asks many times on its way through the layers, and each question is a round trip. Between questions
 * the relay checks its grants periodically and pushes a loss, which ends the lease without waiting for the window.
 */
const CONFIRMED_MS = 1_000;
const MAX_PENDING_RPCS = MAX_EXECUTION_GRANTS_PER_PEER * 2;

function parseRelativeTtlMs(msg: Record<string, unknown>): number | null {
    if (typeof msg.ttlMs === 'number' && Number.isFinite(msg.ttlMs) && msg.ttlMs > 0) {
        return Math.min(EXECUTION_GRANT_MAX_TTL_MS, Math.floor(msg.ttlMs));
    }
    return null;
}

/**
 * Per-connection worker client for backend-owned revocable execution grants.
 * Bound strictly to one authenticated workspace WebSocket generation: when the socket closes or is replaced,
 * every active lease and pending RPC fails closed immediately. Uses relative TTLs from the relay so local
 * expiry and checks are immune to wall-clock skew between relay and worker.
 */
export class WorkerExecutionGrantClient implements WorkerExecutionGrantChannel {
    private closed = false;
    private readonly grants = new Map<string, ActiveLocalGrant>();
    private readonly pendingAcquires = new Map<string, PendingAcquire>();
    private readonly pendingChecks = new Map<string, PendingCheck>();

    constructor(
        private readonly backendId: string,
        private readonly machineId: string,
        readonly negotiated: boolean,
        private readonly sendJson: (payload: Record<string, unknown>) => boolean,
        private readonly rpcTimeoutMs = EXECUTION_GRANT_RPC_TIMEOUT_MS
    ) {}

    private sendControl(payload: Record<string, unknown>): boolean {
        if (this.closed) return false;
        return this.sendJson({ ...payload, backendId: this.backendId, machineId: this.machineId });
    }

    /** Waits for any in-flight `grant-acquire` RPCs bound to `requestId` so `PendingRequest` stays live on the relay. */
    async waitPendingForRequest(requestId: string): Promise<void> {
        const waits: Promise<void>[] = [];
        for (const pending of this.pendingAcquires.values()) {
            if (pending.requestId === requestId && !pending.settled) waits.push(pending.done);
        }
        if (waits.length > 0) await Promise.allSettled(waits);
    }

    acquire(
        requestId: string,
        spaceId: string,
        options?: { ttlMs?: number; signal?: AbortSignal }
    ): Promise<WorkerGrantLease> {
        if (!this.negotiated) {
            return Promise.reject(new Error('Cloud execution grants are not supported by this backend'));
        }
        if (this.closed) {
            return Promise.reject(new Error('Worker workspace channel is closed'));
        }
        if (options?.signal?.aborted) {
            return Promise.reject(new Error('Execution grant acquisition aborted'));
        }
        if (!isRequestId(requestId) || !isExecutionGrantSpaceId(spaceId)) {
            return Promise.reject(new Error('Invalid execution grant request parameters'));
        }
        if (
            this.grants.size + this.pendingAcquires.size >= MAX_EXECUTION_GRANTS_PER_PEER ||
            this.pendingAcquires.size + this.pendingChecks.size >= MAX_PENDING_RPCS
        ) {
            return Promise.reject(new Error('Too many concurrent execution grants on this worker'));
        }

        const callId = crypto.randomUUID();
        let markDone!: () => void;
        const done = new Promise<void>(resolve => {
            markDone = resolve;
        });

        return new Promise<WorkerGrantLease>((resolve, reject) => {
            const failPending = (reason: string) => {
                const entry = this.pendingAcquires.get(callId);
                if (!entry || entry.settled) return;
                entry.settled = true;
                entry.cancelled = true;
                clearTimeout(entry.timer);
                entry.cleanupSignal();
                entry.markDone();
                reject(new Error(reason));
            };

            const onAbort = () => failPending('Execution grant acquisition aborted');
            options?.signal?.addEventListener('abort', onAbort, { once: true });
            const timer = setTimeout(() => failPending('Execution grant acquisition timed out'), this.rpcTimeoutMs);
            timer.unref?.();

            const entry: PendingAcquire = {
                requestId,
                spaceId,
                resolve,
                reject,
                timer,
                cleanupSignal: () => options?.signal?.removeEventListener('abort', onAbort),
                cancelled: false,
                settled: false,
                done,
                markDone,
            };
            this.pendingAcquires.set(callId, entry);

            const sent = this.sendControl({
                type: 'grant-acquire',
                id: callId,
                requestId,
                spaceId,
                ...(options?.ttlMs !== undefined && { ttlMs: options.ttlMs }),
            });
            if (!sent) {
                this.pendingAcquires.delete(callId);
                entry.settled = true;
                clearTimeout(timer);
                entry.cleanupSignal();
                markDone();
                reject(new Error('Worker workspace channel is closed'));
            }
        });
    }

    private revokeLocal(grantId: string, notifyBackend: boolean): void {
        const entry = this.grants.get(grantId);
        if (!entry) return;
        this.grants.delete(grantId);
        clearTimeout(entry.timer);
        if (!entry.abort.signal.aborted) entry.abort.abort();
        for (const [callId, check] of [...this.pendingChecks.entries()]) {
            if (check.grantId !== grantId) continue;
            this.pendingChecks.delete(callId);
            clearTimeout(check.timer);
            check.reject(new Error('Execution grant revoked'));
        }
        if (notifyBackend && !this.closed) {
            this.sendControl({ type: 'grant-release', id: grantId });
        }
    }

    private scheduleLocalExpiry(entry: ActiveLocalGrant, remainingMs: number): void {
        clearTimeout(entry.timer);
        const bounded = Math.max(0, remainingMs);
        entry.expiresAt = Date.now() + bounded;
        entry.timer = setTimeout(() => this.revokeLocal(entry.grantId, true), bounded);
        entry.timer.unref?.();
    }

    private dispatchCheckRpc(entry: ActiveLocalGrant): Promise<void> {
        if (this.closed || entry.abort.signal.aborted || this.grants.get(entry.grantId) !== entry) {
            return Promise.reject(new Error('Execution grant is no longer active'));
        }
        if (Date.now() >= entry.expiresAt) {
            this.revokeLocal(entry.grantId, true);
            return Promise.reject(new Error('Execution grant expired'));
        }
        if (this.pendingAcquires.size + this.pendingChecks.size >= MAX_PENDING_RPCS) {
            return Promise.reject(new Error('Too many pending execution grant checks'));
        }
        const callId = crypto.randomUUID();
        const sentAt = performance.now();
        return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                const pending = this.pendingChecks.get(callId);
                if (!pending) return;
                this.pendingChecks.delete(callId);
                reject(new Error('Execution grant check timed out'));
            }, this.rpcTimeoutMs);
            timer.unref?.();

            this.pendingChecks.set(callId, {
                grantId: entry.grantId,
                resolve: verified => {
                    if (
                        this.closed ||
                        entry.abort.signal.aborted ||
                        this.grants.get(entry.grantId) !== entry ||
                        verified.clientId !== entry.clientId
                    ) {
                        this.revokeLocal(entry.grantId, false);
                        reject(new Error('Execution grant is no longer valid'));
                        return;
                    }
                    const currentRemaining = Math.max(0, entry.expiresAt - Date.now());
                    if (verified.ttlMs < currentRemaining) {
                        this.scheduleLocalExpiry(entry, verified.ttlMs);
                    }
                    entry.confirmedAt = sentAt;
                    resolve();
                },
                reject,
                timer,
            });

            if (
                !this.sendControl({
                    type: 'grant-check',
                    id: callId,
                    grantId: entry.grantId,
                    spaceId: entry.spaceId,
                })
            ) {
                const pending = this.pendingChecks.get(callId);
                if (pending) {
                    this.pendingChecks.delete(callId);
                    clearTimeout(pending.timer);
                }
                reject(new Error('Worker workspace channel is closed'));
            }
        });
    }

    /**
     * Settles once the relay has confirmed the grant with a check sent within `CONFIRMED_MS`. Callers share the check
     * on the wire while it is that recent, and later ones share a single check that follows it.
     * Transient RPC timeouts, local pending-RPC saturation, and caller aborts fail only the individual
     * call without destroying an otherwise valid grant; backend denials and expiry permanently revoke it.
     */
    private checkLive(entry: ActiveLocalGrant, signal?: AbortSignal): Promise<void> {
        if (this.closed || entry.abort.signal.aborted || this.grants.get(entry.grantId) !== entry) {
            return Promise.reject(new Error('Execution grant is no longer active'));
        }
        if (Date.now() >= entry.expiresAt) {
            this.revokeLocal(entry.grantId, true);
            return Promise.reject(new Error('Execution grant expired'));
        }
        if (signal?.aborted) {
            return Promise.reject(new Error('Execution grant check aborted'));
        }

        const recent = (sentAt: number | undefined) =>
            sentAt !== undefined && performance.now() - sentAt < CONFIRMED_MS;
        if (recent(entry.confirmedAt)) return Promise.resolve();
        const send = () => {
            const check = { sentAt: performance.now(), result: this.dispatchCheckRpc(entry) };
            entry.inFlight = check;
            const settled = () => {
                if (entry.inFlight === check) entry.inFlight = undefined;
            };
            check.result.then(settled, settled);
            return check.result;
        };
        const { inFlight } = entry;
        const target = !inFlight
            ? send()
            : recent(inFlight.sentAt)
              ? inFlight.result
              : (entry.followUp ??= inFlight.result
                    .catch(() => undefined)
                    .then(() => {
                        entry.followUp = undefined;
                        return send();
                    }));

        if (!signal) return target;
        return new Promise<void>((resolve, reject) => {
            const onAbort = () => reject(new Error('Execution grant check aborted'));
            signal.addEventListener('abort', onAbort, { once: true });
            target.then(
                () => {
                    signal.removeEventListener('abort', onAbort);
                    resolve();
                },
                error => {
                    signal.removeEventListener('abort', onAbort);
                    reject(error);
                }
            );
        });
    }

    private createLease(grantId: string, clientId: string, spaceId: string, ttlMs: number): WorkerGrantLease {
        const abort = new AbortController();
        const expiresAt = Date.now() + ttlMs;
        const timer = setTimeout(() => this.revokeLocal(grantId, true), ttlMs);
        timer.unref?.();
        const entry: ActiveLocalGrant = { grantId, clientId, spaceId, expiresAt, abort, timer };
        this.grants.set(grantId, entry);

        const assertCurrent = () => {
            if (this.closed || entry.abort.signal.aborted || this.grants.get(grantId) !== entry) {
                throw new Error('Execution grant is no longer active');
            }
            if (Date.now() >= entry.expiresAt) {
                this.revokeLocal(grantId, true);
                throw new Error('Execution grant expired');
            }
        };

        return Object.freeze({
            grantId,
            clientId,
            spaceId,
            get expiresAt() {
                return entry.expiresAt;
            },
            signal: abort.signal,
            assertCurrent,
            verify: (signal?: AbortSignal) => this.checkLive(entry, signal),
            subscribe: (onLoss: () => void) => {
                if (abort.signal.aborted) {
                    onLoss();
                    return () => undefined;
                }
                abort.signal.addEventListener('abort', onLoss, { once: true });
                return () => abort.signal.removeEventListener('abort', onLoss);
            },
            release: () => this.revokeLocal(grantId, true),
        });
    }

    /** Handles `grant-acquire-result`, `grant-check-result`, and `grant-revoke` frames from the relay. */
    handleMessage(msg: Record<string, unknown>): boolean {
        const type = msg.type;
        if (type === 'grant-acquire-result') {
            const callId = msg.id;
            if (!isRequestId(callId)) throw new Error();
            const pending = this.pendingAcquires.get(callId);
            if (!pending) {
                // Orphaned success after local timeout/cancel: release immediately on the backend.
                if (msg.ok === true && isRequestId(msg.grantId)) {
                    this.sendControl({ type: 'grant-release', id: msg.grantId });
                }
                return true;
            }
            this.pendingAcquires.delete(callId);
            clearTimeout(pending.timer);
            pending.cleanupSignal();
            if (pending.cancelled || pending.settled || this.closed) {
                if (msg.ok === true && isRequestId(msg.grantId)) {
                    this.sendControl({ type: 'grant-release', id: msg.grantId });
                }
                return true;
            }
            pending.settled = true;
            pending.markDone();
            if (msg.ok !== true) {
                const reason = typeof msg.reason === 'string' ? msg.reason : 'forbidden';
                pending.reject(new Error(`Execution grant refused (${reason})`));
                return true;
            }
            const ttlMs = parseRelativeTtlMs(msg);
            if (!isRequestId(msg.grantId) || !isOpaqueClientId(msg.clientId) || ttlMs === null) {
                if (isRequestId(msg.grantId)) this.sendControl({ type: 'grant-release', id: msg.grantId });
                pending.reject(new Error('Invalid execution grant response'));
                return true;
            }
            pending.resolve(this.createLease(msg.grantId, msg.clientId, pending.spaceId, ttlMs));
            return true;
        }

        if (type === 'grant-check-result') {
            const callId = msg.id;
            if (!isRequestId(callId)) throw new Error();
            const pending = this.pendingChecks.get(callId);
            if (!pending) return true;
            this.pendingChecks.delete(callId);
            clearTimeout(pending.timer);
            if (msg.ok !== true) {
                const reason = typeof msg.reason === 'string' ? msg.reason : 'revoked';
                if (reason !== 'limit_exceeded') {
                    this.revokeLocal(pending.grantId, false);
                }
                pending.reject(new Error(`Execution grant invalid (${reason})`));
                return true;
            }
            const ttlMs = parseRelativeTtlMs(msg);
            if (!isOpaqueClientId(msg.clientId) || ttlMs === null) {
                this.revokeLocal(pending.grantId, false);
                pending.reject(new Error('Invalid execution grant verification response'));
                return true;
            }
            pending.resolve({ clientId: msg.clientId, ttlMs });
            return true;
        }

        if (type === 'grant-revoke') {
            const grantId = msg.id;
            if (!isRequestId(grantId)) throw new Error();
            this.revokeLocal(grantId, false);
            return true;
        }

        return false;
    }

    closeAll(): void {
        if (this.closed) return;
        this.closed = true;
        for (const pending of this.pendingAcquires.values()) {
            clearTimeout(pending.timer);
            pending.cleanupSignal();
            if (!pending.settled) {
                pending.settled = true;
                pending.markDone();
                pending.reject(new Error('Worker workspace channel closed'));
            }
        }
        this.pendingAcquires.clear();
        for (const pending of this.pendingChecks.values()) {
            clearTimeout(pending.timer);
            pending.reject(new Error('Worker workspace channel closed'));
        }
        this.pendingChecks.clear();
        for (const entry of this.grants.values()) {
            clearTimeout(entry.timer);
            if (!entry.abort.signal.aborted) entry.abort.abort();
        }
        this.grants.clear();
    }
}
