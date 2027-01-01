import {
    BROWSER_ERROR,
    type RemoteBrowserActionRequest,
    remoteBrowserPlaceKey,
    remoteBrowserPlaceSchema,
} from '@clowdy/protocol';

import { parseEnrolledDaemonId, parseSshDaemonId } from '../../shared/daemons';
import { BrowserRouteError } from '../backends/service';

import type { BrowserContext, BrowserResult } from '@clowdy/protocol';
import type { BrowserWindow } from 'electron';
import type { BrowserPanelContext } from '../../shared/bridge';
import type { BackendService, DeviceChannelTarget, RemoteBrowserControlHandle } from '../backends/service';
import type { CloudBrowserControlClient, CloudBrowserControlHandlers } from '../remote/browserControlCloud';
import type {
    DeviceBrowserAgent,
    RoutedBrowserController,
    RoutedBrowserPanel,
    RoutedBrowserScope,
} from './deviceBrowserAgent';

const DEFAULT_RETRY_BASE_MS = 1_000;
const DEFAULT_RETRY_MAX_MS = 30_000;
const DEFAULT_STABLE_CONNECTION_MS = 5_000;
const ALLOWED_CONTEXT_KEYS = new Set(['daemonId', 'projectId', 'place', 'chatId']);
const PRE_ATTACH_ERRORS: ReadonlySet<string> = new Set([
    BROWSER_ERROR.noSelectedPage,
    BROWSER_ERROR.previousPageUnavailable,
    BROWSER_ERROR.tabUnavailable,
    BROWSER_ERROR.tabHidden,
    BROWSER_ERROR.unsupported,
    BROWSER_ERROR.invalidAction,
    BROWSER_ERROR.revoked,
    'Browser lease is unavailable',
]);

/**
 * Validates renderer-supplied Browser panel presentation context.
 * Returns `null` to clear, a normalized `BrowserPanelContext` when valid, or `undefined` when invalid.
 * Renderer context only selects an already-authorized target and never grants authority.
 */
export function parseBrowserPanelContext(input: unknown): BrowserPanelContext | null | undefined {
    if (input === null) return null;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
    const record = input as Record<string, unknown>;
    if (Object.keys(record).some(key => !ALLOWED_CONTEXT_KEYS.has(key))) return undefined;
    const { daemonId, projectId, place, chatId } = record;
    if (
        typeof daemonId !== 'string' ||
        !daemonId ||
        daemonId.length > 200 ||
        (!parseEnrolledDaemonId(daemonId) && !parseSshDaemonId(daemonId))
    ) {
        return undefined;
    }
    if (typeof projectId !== 'string' || !projectId || projectId.length > 200) {
        return undefined;
    }
    const parsedPlace = remoteBrowserPlaceSchema.safeParse(place);
    if (!parsedPlace.success) return undefined;
    if (chatId !== undefined && (typeof chatId !== 'string' || !chatId || chatId.length > 200)) {
        return undefined;
    }
    return {
        daemonId,
        projectId,
        place: parsedPlace.data,
        ...(chatId !== undefined && { chatId }),
    };
}

export interface RemoteBrowserControllersDeps {
    backends: Pick<BackendService, 'remoteBrowserControlTargets' | 'openRemoteBrowserControl'>;
    agent: Pick<DeviceBrowserAgent, 'execute' | 'end' | 'setCallTitle'>;
    /** Trusted app windows eligible to host routed tabs. */
    windows: () => readonly BrowserWindow[];
    /** False while the window closes, is destroyed, or its browsing data is cleared. */
    usable: (window: BrowserWindow) => boolean;
    retryBaseMs?: number;
    retryMaxMs?: number;
    /** Duration a controller must stay open before reconnect backoff resets (defaults to 5s). */
    stableConnectionMs?: number;
}

interface ConnectionSlot {
    readonly daemonId: string;
    readonly deviceKey: string;
    readonly connected: AbortSignal;
    readonly abort: AbortController;
    readonly controller: RoutedBrowserController;
    readonly leases: Map<string, RoutedBrowserScope>;
    client?: CloudBrowserControlClient;
    stableTimer?: ReturnType<typeof setTimeout>;
    closed: boolean;
}

/**
 * Main-process lifecycle manager binding authenticated Cloud remote browser controllers to `DeviceBrowserAgent`.
 *
 * - Keeps one `RoutedBrowserController` object per authenticated connection generation.
 * - Matches a first `open` action to one exact trusted window matching `(daemonId, projectId, canonical place, chatId)`;
 *   fails closed on stale, missing, or ambiguous (multi-window) context with zero fallback to global or local Browser windows.
 * - Retains the acquired `(window, scope)` per `leaseId` on that connection generation so later actions continue after
 *   panel hide or place/chat switches until the lease, route, or connection ends.
 */
export class RemoteBrowserControllers {
    readonly #panels = new Map<number, RoutedBrowserPanel>();
    readonly #slots = new Map<string, ConnectionSlot>();
    readonly #retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
    readonly #retryAttempts = new Map<string, number>();
    /** Workspace `connectedSignal` generations that refused `remote-browser-control` as unsupported (no retry loop). */
    readonly #unsupported = new WeakSet<AbortSignal>();
    readonly #retryBaseMs: number;
    readonly #retryMaxMs: number;
    readonly #stableConnectionMs: number;
    #disposed = false;

    constructor(private readonly deps: RemoteBrowserControllersDeps) {
        this.#retryBaseMs = deps.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
        this.#retryMaxMs = deps.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;
        this.#stableConnectionMs = deps.stableConnectionMs ?? DEFAULT_STABLE_CONNECTION_MS;
    }

    /** Updates the routed-device presentation selector reported by one trusted app window. */
    setPanelContext(windowId: number, context: BrowserPanelContext | null): void {
        if (this.#disposed || context === null) {
            this.#panels.delete(windowId);
            return;
        }
        this.#panels.set(
            windowId,
            Object.freeze({
                daemonId: context.daemonId,
                projectId: context.projectId,
                place: remoteBrowserPlaceKey(context.projectId, context.place),
                ...(context.chatId !== undefined && { chatId: context.chatId }),
            })
        );
    }

    /** Clears presentation selector state when a window closes, reloads, or crashes. */
    clearWindow(windowId: number): void {
        this.#panels.delete(windowId);
    }

    /** Passed to `DeviceBrowserAgent` as `panel(window)`. */
    panelOf(window: BrowserWindow): RoutedBrowserPanel | undefined {
        if (this.#disposed || !this.deps.usable(window)) return undefined;
        return this.#panels.get(window.id);
    }

    /** Reconciles active controller connections against currently eligible enrolled workspaces. */
    sync(): void {
        if (this.#disposed) return;
        const targets = this.deps.backends.remoteBrowserControlTargets();
        const eligible = new Map<string, DeviceChannelTarget>();
        for (const target of targets) {
            if (!target.connected.aborted) eligible.set(target.daemonId, target);
        }

        // Tear down slots whose workspace disconnected, changed generation, or lost eligibility.
        for (const [daemonId, slot] of [...this.#slots]) {
            const target = eligible.get(daemonId);
            if (!target || target.connected !== slot.connected || target.deviceKey !== slot.deviceKey) {
                this.#closeSlot(slot, 'workspace_changed');
            }
        }

        // Clear retry timers for daemons that are no longer eligible.
        for (const daemonId of [...this.#retryTimers.keys()]) {
            if (!eligible.has(daemonId)) this.#clearRetry(daemonId);
        }

        // Open controller connections for newly eligible workspaces (never retrying an unsupported generation).
        for (const target of eligible.values()) {
            if (this.#slots.has(target.daemonId) || this.#retryTimers.has(target.daemonId)) continue;
            if (this.#unsupported.has(target.connected)) continue;
            this.#startSlot(target);
        }
    }

    dispose(): void {
        if (this.#disposed) return;
        this.#disposed = true;
        for (const timer of this.#retryTimers.values()) clearTimeout(timer);
        this.#retryTimers.clear();
        this.#retryAttempts.clear();
        for (const slot of [...this.#slots.values()]) this.#closeSlot(slot, 'disposed');
        this.#slots.clear();
        this.#panels.clear();
    }

    #clearRetry(daemonId: string): void {
        const timer = this.#retryTimers.get(daemonId);
        if (timer !== undefined) {
            clearTimeout(timer);
            this.#retryTimers.delete(daemonId);
        }
        this.#retryAttempts.delete(daemonId);
    }

    #scheduleRetry(daemonId: string, connected: AbortSignal): void {
        if (this.#disposed || connected.aborted || this.#unsupported.has(connected)) return;
        if (this.#slots.has(daemonId) || this.#retryTimers.has(daemonId)) return;
        const attempt = this.#retryAttempts.get(daemonId) ?? 0;
        const delay = Math.min(this.#retryMaxMs, this.#retryBaseMs * 2 ** Math.min(attempt, 5));
        this.#retryAttempts.set(daemonId, attempt + 1);
        const timer = setTimeout(() => {
            this.#retryTimers.delete(daemonId);
            if (!this.#disposed) this.sync();
        }, delay);
        timer.unref?.();
        this.#retryTimers.set(daemonId, timer);
    }

    #resolveUniqueWindow(
        daemonId: string,
        projectId: string,
        place: string,
        chatId: string
    ): BrowserWindow | undefined {
        const matches: BrowserWindow[] = [];
        for (const window of this.deps.windows()) {
            if (!this.deps.usable(window)) continue;
            const panel = this.#panels.get(window.id);
            if (
                panel &&
                panel.daemonId === daemonId &&
                panel.projectId === projectId &&
                panel.place === place &&
                panel.chatId === chatId
            ) {
                matches.push(window);
                if (matches.length > 1) return undefined;
            }
        }
        return matches.length === 1 ? matches[0] : undefined;
    }

    #startSlot(target: DeviceChannelTarget): void {
        const { daemonId, deviceKey, connected } = target;
        const abort = new AbortController();
        const controllerSignal = AbortSignal.any([abort.signal, connected]);
        const leases = new Map<string, RoutedBrowserScope>();

        const slot: ConnectionSlot = {
            daemonId,
            deviceKey,
            connected,
            abort,
            leases,
            closed: false,
            controller: {
                signal: controllerSignal,
                state: (leaseId, state) => {
                    if (state === 'ended') leases.delete(leaseId);
                    if (slot.closed || controllerSignal.aborted || !slot.client || slot.client.closed) return;
                    slot.client.state(leaseId, state);
                },
            },
        };
        this.#slots.set(daemonId, slot);

        const onConnectedAbort = () => this.#closeSlot(slot, 'workspace_disconnected');
        if (connected.aborted) {
            onConnectedAbort();
            return;
        }
        connected.addEventListener('abort', onConnectedAbort, { once: true });
        abort.signal.addEventListener('abort', () => connected.removeEventListener('abort', onConnectedAbort), {
            once: true,
        });

        const handlers: CloudBrowserControlHandlers = {
            execute: async (
                request: RemoteBrowserActionRequest,
                valid: () => boolean
            ): Promise<BrowserResult | BrowserContext> => {
                if (!valid() || slot.closed || controllerSignal.aborted) {
                    throw new Error(BROWSER_ERROR.revoked);
                }
                const place = remoteBrowserPlaceKey(request.spaceId, request.place);
                const retained = leases.get(request.leaseId);

                let scope: RoutedBrowserScope;
                let isFirstOpen = false;
                if (retained) {
                    if (
                        retained.daemonId !== daemonId ||
                        retained.projectId !== request.spaceId ||
                        retained.place !== place
                    ) {
                        throw new Error('Browser lease is unavailable');
                    }
                    scope = retained;
                } else {
                    if (request.action.type !== 'open') {
                        throw new Error('Browser lease is unavailable');
                    }
                    const window = this.#resolveUniqueWindow(daemonId, request.spaceId, place, request.chatId);
                    if (!window) {
                        throw new Error(
                            request.action.attachSelected ? BROWSER_ERROR.noSelectedPage : BROWSER_ERROR.tabHidden
                        );
                    }
                    scope = Object.freeze({ window, daemonId, projectId: request.spaceId, place });
                    isFirstOpen = true;
                    leases.set(request.leaseId, scope);
                }

                try {
                    const result = await this.deps.agent.execute(slot.controller, scope, request);
                    if (!valid() || slot.closed || controllerSignal.aborted) {
                        throw new Error(BROWSER_ERROR.revoked);
                    }
                    return result;
                } catch (error) {
                    const preAttachFailure = error instanceof Error && PRE_ATTACH_ERRORS.has(error.message);
                    if (
                        isFirstOpen &&
                        leases.get(request.leaseId) === scope &&
                        ((request.action.type === 'open' && request.action.attachSelected) ||
                            preAttachFailure ||
                            !valid() ||
                            slot.closed ||
                            controllerSignal.aborted)
                    ) {
                        leases.delete(request.leaseId);
                    }
                    throw error;
                }
            },
            endLease: leaseId => {
                leases.delete(leaseId);
                this.deps.agent.end(slot.controller, leaseId);
            },
            activity: (leaseId, callTitle) => {
                this.deps.agent.setCallTitle(slot.controller, leaseId, callTitle);
            },
            onDisconnect: reason => {
                this.#closeSlot(slot, reason);
                this.#scheduleRetry(daemonId, connected);
            },
        };

        void this.deps.backends
            .openRemoteBrowserControl(daemonId, handlers, abort.signal)
            .then(
                (opened: RemoteBrowserControlHandle) => {
                    if (slot.closed || abort.signal.aborted || this.#slots.get(daemonId) !== slot) {
                        opened.client.close('superseded');
                        return;
                    }
                    slot.client = opened.client;
                    slot.stableTimer = setTimeout(() => {
                        slot.stableTimer = undefined;
                        if (!slot.closed && this.#slots.get(daemonId) === slot) {
                            this.#retryAttempts.delete(daemonId);
                        }
                    }, this.#stableConnectionMs);
                    slot.stableTimer.unref?.();
                    const onClientAbort = () => {
                        this.#closeSlot(slot, 'client_closed');
                        this.#scheduleRetry(daemonId, connected);
                    };
                    if (opened.client.signal.aborted) {
                        onClientAbort();
                    } else {
                        opened.client.signal.addEventListener('abort', onClientAbort, { once: true });
                    }
                },
                error => {
                    if (error instanceof BrowserRouteError && error.reason === 'unsupported') {
                        this.#unsupported.add(connected);
                    }
                    this.#closeSlot(slot, 'open_failed');
                    this.#scheduleRetry(daemonId, connected);
                }
            )
            .catch(() => {
                this.#closeSlot(slot, 'open_error');
            });
    }

    #closeSlot(slot: ConnectionSlot, reason: string): void {
        if (slot.closed) return;
        slot.closed = true;
        if (slot.stableTimer !== undefined) {
            clearTimeout(slot.stableTimer);
            slot.stableTimer = undefined;
        }
        if (this.#slots.get(slot.daemonId) === slot) {
            this.#slots.delete(slot.daemonId);
        }
        slot.leases.clear();
        if (!slot.abort.signal.aborted) slot.abort.abort(reason);
        slot.client?.close(reason);
        slot.client = undefined;
    }
}
