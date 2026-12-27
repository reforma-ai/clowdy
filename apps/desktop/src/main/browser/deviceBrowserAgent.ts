import { BROWSER_ERROR } from '@clowdy/protocol';

import { BrowserRouteError } from '../backends/service';
import { BrowserAgent } from './browserAgent';

import type { BrowserActionRequest, BrowserContext, BrowserResult } from '@clowdy/protocol';
import type { BrowserWindow } from 'electron';
import type { BrowserViews } from './browser';
import type { DeviceBrowserHandle, DeviceBrowsers } from './deviceBrowsers';

/** Where a run works, as its enrolled device proved it. A lease keeps the one it began with. */
export interface RoutedBrowserScope {
    window: BrowserWindow;
    daemonId: string;
    /** The device's own project, which its tabs are kept under. */
    projectId: string;
    /** The exact registered folder or worktree. Compared, never parsed. */
    place: string;
}

/** What the panel of a window shows now. */
export type RoutedBrowserPanel = Omit<RoutedBrowserScope, 'window'> & { chatId?: string };

/** One authenticated connection of a device's daemon to this app. A later connection is another object, and has none of its leases. */
export interface RoutedBrowserController {
    /** Ends when the connection, its trust or its enrollment does. */
    readonly signal: AbortSignal;
    state(leaseId: string, state: 'active' | 'paused' | 'handed_off' | 'ended'): void;
}

export interface RoutedBrowserAgentDeps {
    browsers: Pick<DeviceBrowsers, 'acquire' | 'held'>;
    /** False while the window closes or its browsing data is cleared. */
    usable(window: BrowserWindow): boolean;
    panel(window: BrowserWindow): RoutedBrowserPanel | undefined;
}

interface Lease {
    controller: RoutedBrowserController;
    scope: RoutedBrowserScope;
    /** Ends every wait of the lease, with the error it gives. */
    stop: AbortController;
    handle?: DeviceBrowserHandle;
    agent?: BrowserAgent;
    /** The controller was told the person paused it, so it must hear when the lease ends. */
    paused?: boolean;
    unlisten: () => void;
}

interface Connection {
    leases: Map<string, Lease>;
    /** Leases that had a page. Their IDs cannot take another one. */
    ended: Set<string>;
}

const samePlace = (a: Omit<RoutedBrowserScope, 'window'>, b: Omit<RoutedBrowserScope, 'window'> | undefined) =>
    a.daemonId === b?.daemonId && a.projectId === b.projectId && a.place === b.place;

/**
 * Agent control of the native tabs of another device. Every lease is held to one connection, one place and one live generation of the device's pages: when any of them
 * ends the lease ends, and nothing here looks for another window, another route or a local tab instead.
 */
export class DeviceBrowserAgent {
    readonly #connections = new WeakMap<RoutedBrowserController, Connection>();
    /** One executor for each generation of pages, so the leases and tabs of two devices never meet. */
    readonly #executors = new WeakMap<BrowserViews, { agent: BrowserAgent; leases: Map<string, Lease> }>();

    constructor(private readonly deps: RoutedBrowserAgentDeps) {}

    async execute(
        controller: RoutedBrowserController,
        scope: RoutedBrowserScope,
        request: BrowserActionRequest
    ): Promise<BrowserResult | BrowserContext> {
        const connection = this.#connectionOf(controller);
        const { leaseId, action } = request;
        if (controller.signal.aborted || connection.ended.has(leaseId)) throw new Error(BROWSER_ERROR.revoked);
        if (request.spaceId !== scope.projectId) throw new Error(BROWSER_ERROR.invalidAction);
        // It goes through the clipboard of this computer, which is not the device's to write.
        if (action.type === 'paste') throw new Error(BROWSER_ERROR.unsupported);

        const existing = connection.leases.get(leaseId);
        if (!existing) {
            if (action.type !== 'open') throw new Error('Browser lease is unavailable');
            return this.#open(connection, controller, scope, request, action);
        }
        if (existing.scope.window !== scope.window || !samePlace(existing.scope, scope))
            throw new Error('Browser lease is unavailable');
        if (!existing.handle || !existing.agent) throw new Error(BROWSER_ERROR.tabBusy);
        return this.#run(connection, existing, request);
    }

    /** The daemon gave the lease up. Its tab stays open. */
    end(controller: RoutedBrowserController, leaseId: string): void {
        const connection = this.#connectionOf(controller);
        connection.ended.add(leaseId);
        const lease = connection.leases.get(leaseId);
        if (lease) this.#finish(connection, leaseId, lease, BROWSER_ERROR.revoked);
    }

    setCallTitle(controller: RoutedBrowserController, leaseId: string, title?: string): void {
        this.#connections.get(controller)?.leases.get(leaseId)?.agent?.setCallTitle(leaseId, title);
    }

    #connectionOf(controller: RoutedBrowserController): Connection {
        let connection = this.#connections.get(controller);
        if (!connection) {
            connection = { leases: new Map(), ended: new Set() };
            this.#connections.set(controller, connection);
        }
        return connection;
    }

    async #open(
        connection: Connection,
        controller: RoutedBrowserController,
        scope: RoutedBrowserScope,
        request: BrowserActionRequest,
        action: Extract<BrowserActionRequest['action'], { type: 'open' }>
    ): Promise<BrowserResult | BrowserContext> {
        const { leaseId, chatId } = request;
        const { window, daemonId, projectId } = scope;
        const { browsers } = this.deps;
        if (!this.deps.usable(window)) throw new Error(BROWSER_ERROR.tabHidden);
        const lease: Lease = {
            controller,
            scope: { ...scope },
            stop: new AbortController(),
            unlisten: () => undefined,
        };
        const revoke = () => this.#finish(connection, leaseId, lease, BROWSER_ERROR.revoked);
        controller.signal.addEventListener('abort', revoke, { once: true });
        lease.unlisten = () => controller.signal.removeEventListener('abort', revoke);
        connection.leases.set(leaseId, lease);
        try {
            // Only a fresh page may open a route: a page that is named must be live already.
            const selected = !!action.attachSelected;
            const named = !!action.tabId || !!action.resume;
            const handle =
                selected || named
                    ? browsers.held(window, daemonId)
                    : await browsers.acquire(window, { daemonId, space: projectId }, lease.stop.signal);
            if (!handle)
                throw new Error(selected ? BROWSER_ERROR.noSelectedPage : BROWSER_ERROR.previousPageUnavailable);
            if (lease.stop.signal.aborted) {
                handle.release();
                throw lease.stop.signal.reason;
            }
            this.#bind(connection, leaseId, lease, handle);
            const { agent } = lease;
            if (action.tabId && !agent!.ownsTab(chatId, projectId, action.tabId, handle.views))
                throw new Error(BROWSER_ERROR.tabUnavailable);
            // The page the person selected for this chat: another chat, place or device on show has none.
            const onSelected = () => {
                const panel = this.deps.panel(window);
                return samePlace(scope, panel) && panel?.chatId === chatId && handle.showing(projectId);
            };
            if (selected && !onSelected()) throw new Error(BROWSER_ERROR.noSelectedPage);
            const result = await this.#run(connection, lease, request, selected ? onSelected : undefined);
            if (selected && !onSelected()) throw new Error(BROWSER_ERROR.tabHidden);
            return result;
        } catch (error) {
            // A page that did not load is still the agent's to navigate. A refused attachment is not.
            if (action.attachSelected || !lease.agent?.viewForLease(leaseId))
                this.#finish(connection, leaseId, lease, BROWSER_ERROR.revoked, lease.paused);
            // The daemon passes on only the errors of the contract.
            if (error instanceof BrowserRouteError)
                throw new Error(
                    error.reason === 'unsupported' ? BROWSER_ERROR.unsupported : BROWSER_ERROR.tabUnavailable
                );
            throw error;
        }
    }

    #bind(connection: Connection, leaseId: string, lease: Lease, handle: DeviceBrowserHandle): void {
        let executor = this.#executors.get(handle.views);
        if (!executor) {
            const leases = new Map<string, Lease>();
            const agent = new BrowserAgent((id, state) => {
                const current = leases.get(id);
                if (!current) return;
                if (state === 'ended') {
                    const owner = this.#connectionOf(current.controller);
                    this.#finish(owner, id, current, BROWSER_ERROR.tabUnavailable, true);
                } else {
                    current.paused = state === 'paused';
                    current.controller.state(id, state);
                }
            });
            executor = { agent, leases };
            this.#executors.set(handle.views, executor);
        }
        if (executor.leases.has(leaseId)) {
            handle.release();
            throw new Error('Browser lease is unavailable');
        }
        executor.leases.set(leaseId, lease);
        lease.handle = handle;
        lease.agent = executor.agent;
        const lost = () => this.#finish(connection, leaseId, lease, BROWSER_ERROR.tabUnavailable, true);
        handle.signal.addEventListener('abort', lost, { once: true });
        const { unlisten } = lease;
        const { leases } = executor;
        lease.unlisten = () => {
            unlisten();
            handle.signal.removeEventListener('abort', lost);
            if (leases.get(leaseId) === lease) leases.delete(leaseId);
        };
    }

    /** Runs one action. What it answers after its lease or its pages ended is dropped. */
    async #run(
        connection: Connection,
        lease: Lease,
        request: BrowserActionRequest,
        admitted?: () => boolean
    ): Promise<BrowserResult | BrowserContext> {
        const { scope, stop, agent, handle } = lease;
        const check = () => {
            if (!handle!.current())
                this.#finish(connection, request.leaseId, lease, BROWSER_ERROR.tabUnavailable, true);
            stop.signal.throwIfAborted();
        };
        check();
        if (!this.deps.usable(scope.window)) throw new Error(BROWSER_ERROR.tabHidden);
        const panel = this.deps.panel(scope.window);
        const activate =
            samePlace(scope, panel) && panel?.chatId === request.chatId && handle!.showing(scope.projectId);
        const stopped = Promise.withResolvers<never>();
        const interrupt = () => stopped.reject(stop.signal.reason);
        stop.signal.addEventListener('abort', interrupt, { once: true });
        try {
            const result = await Promise.race([
                agent!.execute(request, handle!.views, activate, admitted),
                stopped.promise,
            ]);
            check();
            return result;
        } finally {
            stop.signal.removeEventListener('abort', interrupt);
        }
    }

    /** Ends a lease once. A lease that never had a page leaves its ID free for another try. */
    #finish(connection: Connection, leaseId: string, lease: Lease, reason: string, tell = false): void {
        if (lease.stop.signal.aborted) return;
        const attached = !!lease.agent?.viewForLease(leaseId);
        lease.stop.abort(new Error(reason));
        lease.unlisten();
        if (connection.leases.get(leaseId) === lease) connection.leases.delete(leaseId);
        if (attached) connection.ended.add(leaseId);
        lease.agent?.end(leaseId);
        lease.handle?.release();
        if (tell && !lease.controller.signal.aborted) lease.controller.state(leaseId, 'ended');
    }
}
