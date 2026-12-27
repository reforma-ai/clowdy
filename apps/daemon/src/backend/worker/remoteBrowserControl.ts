import { randomUUID } from 'node:crypto';
import {
    type BrowserHello,
    type BrowserResultMessage,
    type BrowserStateMessage,
    MAX_REMOTE_BROWSER_CONTROLLERS,
    MAX_REMOTE_BROWSER_CONTROLLERS_PER_BACKEND,
    MAX_REMOTE_BROWSER_LEASES_PER_CONTROLLER,
    REMOTE_BROWSER_CONTROL_MAX_MESSAGE_BYTES,
    REMOTE_BROWSER_CONTROL_MAX_REQUEST_BYTES,
    type RemoteBrowserControlRequest,
    remoteBrowserControlDesktopMessageSchema,
    remoteBrowserControlRequestSchema,
    remoteBrowserPlaceKey,
} from '@clowdy/protocol';

import {
    type ActorContext,
    type AuthenticatedWorkerAuthority,
    authenticatedWorkerAuthority,
    type CloudExecutionGrant,
} from '../../actor';
import { failure } from '../../http/responses';
import { tunnelFrame, tunnelFrames } from '../workspace/socket';

import type { WorkerStore } from './store';

const OUTPUT_HIGH_WATER_BYTES = 1024 * 1024;

/** Backend-verified identity scope for one remote Desktop browser controller connection. */
export interface RemoteBrowserControllerScope {
    readonly controllerId: string;
    readonly backendId: string;
    readonly machineId: string;
    readonly userId: string;
    readonly clientId: string;
    readonly enrollmentId: string;
}

/** Exact five-tuple required to look up a scoped remote Desktop controller (never infers or falls back). */
export type RemoteBrowserControllerLookup = Omit<RemoteBrowserControllerScope, 'controllerId'>;

/**
 * Strictly browser-scoped remote Desktop controller session.
 * Never carries host computer-use or raw CDP, and never replaces `BrowserBroker`'s singleton local connection.
 */
export interface RemoteBrowserControllerSession {
    readonly scope: Readonly<RemoteBrowserControllerScope>;
    /** Aborts immediately on disconnect, relay revocation, worker peer loss/replacement, enrollment change, or close. */
    readonly signal: AbortSignal;
    /** Latest validated `BrowserHello` sent by the Desktop client, once received. */
    readonly hello?: BrowserHello;
    /** Sends one strictly browser-scoped request (`action`, `end`, or `activity`). */
    send(message: RemoteBrowserControlRequest): void;
    /** Closes this controller session and tears down its tunnel stream. */
    close(reason?: string): void;
}

export interface RemoteBrowserControlHandlers {
    onHello?(hello: BrowserHello): void;
    onResult?(message: BrowserResultMessage): void;
    onState?(message: BrowserStateMessage): void;
    onClose?(reason: string): void;
}

/**
 * Injected binder invoked by the worker tunnel for each authenticated remote Desktop browser controller.
 * Returning `null` refuses registration fail-closed without mutating existing registrations.
 */
export type RemoteBrowserControlBinder = (
    session: RemoteBrowserControllerSession,
    authority: AuthenticatedWorkerAuthority
) => RemoteBrowserControlHandlers | null;

export interface RemoteBrowserControllerRegistryOptions {
    maxTotal?: number;
    maxPerBackend?: number;
}

function scopeKey(scope: RemoteBrowserControllerLookup): string {
    return JSON.stringify([scope.backendId, scope.machineId, scope.userId, scope.clientId, scope.enrollmentId]);
}

interface RegistryEntry {
    readonly key: string;
    readonly session: RemoteBrowserControllerSession;
    readonly handlers?: RemoteBrowserControlHandlers;
    closed: boolean;
}

/**
 * Worker-side registry of authenticated remote Desktop browser controllers, keyed by
 * `(backendId, machineId, userId, clientId, enrollmentId)`.
 *
 * Distinct Desktop clients signed into the same user account hold independent `clientId`s and never
 * displace each other; a reconnect from the exact same Desktop client replaces only its own prior session.
 * Kept completely separate from `BrowserBroker`'s singleton local controller.
 */
export class RemoteBrowserControllerRegistry {
    readonly #entries = new Map<string, RegistryEntry>();
    readonly #listeners = new Set<() => void>();
    readonly #maxTotal: number;
    readonly #maxPerBackend: number;

    constructor(options: RemoteBrowserControllerRegistryOptions = {}) {
        this.#maxTotal = options.maxTotal ?? MAX_REMOTE_BROWSER_CONTROLLERS;
        this.#maxPerBackend = options.maxPerBackend ?? MAX_REMOTE_BROWSER_CONTROLLERS_PER_BACKEND;
    }

    get size(): number {
        return this.#entries.size;
    }

    listScopes(): Readonly<RemoteBrowserControllerScope>[] {
        return [...this.#entries.values()].filter(e => !e.session.signal.aborted).map(e => e.session.scope);
    }

    subscribe(listener: () => void): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    #notify(): void {
        for (const listener of [...this.#listeners]) {
            try {
                listener();
            } catch {
                // Listener isolation.
            }
        }
    }

    /**
     * Binds one authenticated controller session into this registry.
     * Returns `null` if the session is already closed or bounded capacity would be exceeded.
     */
    bind(
        session: RemoteBrowserControllerSession,
        createHandlers?: (session: RemoteBrowserControllerSession) => RemoteBrowserControlHandlers
    ): RemoteBrowserControlHandlers | null {
        if (session.signal.aborted) return null;
        const key = scopeKey(session.scope);
        const existing = this.#entries.get(key);
        if (existing) {
            this.#entries.delete(key);
            existing.closed = true;
            existing.session.close('replaced');
        }

        let onBackend = 0;
        for (const entry of this.#entries.values()) {
            if (entry.session.scope.backendId === session.scope.backendId) onBackend++;
        }
        if (this.#entries.size >= this.#maxTotal || onBackend >= this.#maxPerBackend) {
            if (existing) this.#notify();
            return null;
        }

        const inner = createHandlers?.(session);
        const entry: RegistryEntry = { key, session, handlers: inner, closed: false };
        this.#entries.set(key, entry);

        const remove = () => {
            if (entry.closed) return;
            entry.closed = true;
            if (this.#entries.get(key) === entry) {
                this.#entries.delete(key);
                this.#notify();
            }
        };

        session.signal.addEventListener('abort', remove, { once: true });
        this.#notify();

        return {
            onHello: hello => {
                inner?.onHello?.(hello);
                this.#notify();
            },
            onResult: message => {
                inner?.onResult?.(message);
            },
            onState: message => {
                inner?.onState?.(message);
            },
            onClose: reason => {
                remove();
                inner?.onClose?.(reason);
            },
        };
    }

    /** Returns the live controller session matching every verified scope field, or `undefined`. */
    get(lookup: RemoteBrowserControllerLookup): RemoteBrowserControllerSession | undefined {
        const entry = this.#entries.get(scopeKey(lookup));
        if (!entry || entry.session.signal.aborted) return undefined;
        const { scope } = entry.session;
        if (
            scope.backendId !== lookup.backendId ||
            scope.machineId !== lookup.machineId ||
            scope.userId !== lookup.userId ||
            scope.clientId !== lookup.clientId ||
            scope.enrollmentId !== lookup.enrollmentId
        ) {
            return undefined;
        }
        return entry.session;
    }

    /** Resolves the live controller session matching a verified, non-aborted `CloudExecutionGrant`. */
    resolveForGrant(
        grant: Pick<CloudExecutionGrant, 'backendId' | 'machineId' | 'userId' | 'clientId' | 'enrollmentId' | 'signal'>
    ): RemoteBrowserControllerSession | undefined {
        if (grant.signal.aborted) return undefined;
        return this.get(grant);
    }

    closeAll(reason = 'stopped'): void {
        const all = [...this.#entries.values()];
        this.#entries.clear();
        for (const entry of all) {
            entry.closed = true;
            entry.session.close(reason);
        }
        if (all.length > 0) this.#notify();
    }
}

/**
 * Worker-side handler for `remote-browser-control` WebSocket tunnels.
 * Enforces owner + negotiated `AuthenticatedWorkerAuthority` + `clientId`, validates strictly
 * browser-scoped messages in both directions, and tears down fail-closed on any transport,
 * revocation, peer, or enrollment loss.
 *
 * Never cancels `input` before returning a rejection `Response`; `connectWorkspace` handles upload cleanup.
 */
export function openRemoteBrowserControl(
    workerStore: WorkerStore,
    actor: ActorContext,
    input: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    binder?: RemoteBrowserControlBinder
): Response {
    if (!actor.owner) {
        return failure(
            'unauthorized',
            'Only the machine owner can open a remote browser controller',
            undefined,
            undefined,
            403
        );
    }
    const authority = authenticatedWorkerAuthority(actor);
    if (!authority?.clientId) {
        return failure('unauthorized', 'Authenticated Cloud client identity is required', undefined, undefined, 403);
    }
    if (!binder) {
        return failure(
            'unavailable',
            'Remote browser controller is not enabled on this device',
            undefined,
            undefined,
            501
        );
    }
    if (
        signal.aborted ||
        workerStore.isClosed ||
        workerStore.membershipGeneration(authority.backendId) !== authority.enrollmentId
    ) {
        return failure('conflict', 'Worker enrollment is no longer active', undefined, undefined, 409);
    }

    const scope: Readonly<RemoteBrowserControllerScope> = Object.freeze({
        controllerId: randomUUID(),
        backendId: authority.backendId,
        machineId: authority.machineId,
        userId: authority.userId,
        clientId: authority.clientId,
        enrollmentId: authority.enrollmentId,
    });

    const abort = new AbortController();
    const stopInput = new AbortController();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let closed = false;
    let currentHello: BrowserHello | undefined;
    let handlers: RemoteBrowserControlHandlers | null = null;
    let offMembership = () => {};
    let startedPump = false;
    const leasePlaces = new Map<string, string>();

    const close = (reason = 'closed') => {
        if (closed) return;
        closed = true;
        offMembership();
        signal.removeEventListener('abort', onTunnelAbort);
        leasePlaces.clear();
        if (!abort.signal.aborted) abort.abort(reason);
        if (startedPump && !stopInput.signal.aborted) stopInput.abort(reason);
        try {
            controller.close();
        } catch {
            // Output stream may already be closed or canceled.
        }
        try {
            handlers?.onClose?.(reason);
        } catch {
            // Isolate teardown errors.
        }
    };

    const onTunnelAbort = () => close('transport_closed');

    const output = new ReadableStream<Uint8Array>(
        {
            start: c => {
                controller = c;
            },
            cancel: () => {
                close('stream_canceled');
            },
        },
        new ByteLengthQueuingStrategy({ highWaterMark: OUTPUT_HIGH_WATER_BYTES })
    );

    const session: RemoteBrowserControllerSession = {
        scope,
        signal: abort.signal,
        get hello() {
            return currentHello;
        },
        send(message: RemoteBrowserControlRequest) {
            if (closed || abort.signal.aborted) {
                throw new Error('Remote browser controller is closed');
            }
            const parsed = remoteBrowserControlRequestSchema.safeParse(message);
            if (!parsed.success) {
                throw new Error('Invalid or non-browser remote control request');
            }
            const validated = parsed.data;
            if (validated.type === 'action') {
                const placeKey = remoteBrowserPlaceKey(validated.spaceId, validated.place);
                const existing = leasePlaces.get(validated.leaseId);
                if (existing !== undefined) {
                    if (existing !== placeKey) throw new Error('Remote browser lease place mismatch');
                } else {
                    if (leasePlaces.size >= MAX_REMOTE_BROWSER_LEASES_PER_CONTROLLER) {
                        throw new Error('Too many active remote browser leases');
                    }
                    leasePlaces.set(validated.leaseId, placeKey);
                }
            } else if (validated.type === 'end') {
                leasePlaces.delete(validated.leaseId);
            }
            const json = JSON.stringify(validated);
            if (Buffer.byteLength(json) > REMOTE_BROWSER_CONTROL_MAX_REQUEST_BYTES) {
                throw new Error('Remote browser control request exceeds size limit');
            }
            const frame = tunnelFrame(json, REMOTE_BROWSER_CONTROL_MAX_REQUEST_BYTES);
            if (controller.desiredSize === null || controller.desiredSize < frame.length) {
                close('backpressured');
                throw new Error('Remote browser controller is backpressured');
            }
            controller.enqueue(frame);
        },
        close,
    };

    signal.addEventListener('abort', onTunnelAbort, { once: true });
    offMembership = workerStore.subscribeMemberships(backendId => {
        if (backendId !== scope.backendId) return;
        if (workerStore.isClosed || workerStore.membershipGeneration(scope.backendId) !== scope.enrollmentId) {
            close('enrollment_changed');
        }
    });

    try {
        handlers = binder(session, authority);
    } catch {
        close('binder_error');
        return failure('unavailable', 'Remote browser controller registration failed', undefined, undefined, 503);
    }
    if (!handlers || closed || signal.aborted) {
        close('rejected');
        return failure('conflict', 'Remote browser controller registration was refused', undefined, undefined, 409);
    }

    // Re-check enrollment immediately after binding before starting the input pump.
    if (workerStore.isClosed || workerStore.membershipGeneration(scope.backendId) !== scope.enrollmentId) {
        close('enrollment_changed');
        return failure('conflict', 'Worker enrollment is no longer active', undefined, undefined, 409);
    }

    startedPump = true;
    void (async () => {
        try {
            for await (const raw of tunnelFrames(input, REMOTE_BROWSER_CONTROL_MAX_MESSAGE_BYTES, stopInput.signal, {
                preventCancel: true,
            })) {
                if (closed) break;
                if (typeof raw !== 'string') {
                    close('invalid_frame');
                    break;
                }
                let parsedJson: unknown;
                try {
                    parsedJson = JSON.parse(raw);
                } catch {
                    close('invalid_json');
                    break;
                }
                const checked = remoteBrowserControlDesktopMessageSchema.safeParse(parsedJson);
                if (!checked.success) {
                    close('invalid_message');
                    break;
                }
                const msg = checked.data;
                if (msg.type === 'hello') {
                    currentHello = msg;
                    handlers?.onHello?.(msg);
                    continue;
                }
                if (!currentHello) {
                    close('missing_hello');
                    break;
                }
                if (msg.type === 'result') {
                    handlers?.onResult?.(msg);
                } else {
                    if (msg.state === 'ended') leasePlaces.delete(msg.leaseId);
                    handlers?.onState?.(msg);
                }
            }
            if (!closed) close('eof');
        } catch {
            if (!closed) close('stream_error');
        }
    })();

    return new Response(output);
}
