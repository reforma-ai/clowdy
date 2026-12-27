import { randomUUID } from 'node:crypto';
import {
    BROWSER_CONTRACT_VERSION,
    BROWSER_ERROR,
    browserCallTitleSchema,
    browserContextSchema,
    browserResultSchema,
    isTerminalRunStatus,
    safeBrowserError,
} from '@clowdy/protocol';

import { getRun } from '../db/runs';

import type { BrowserAction, BrowserContext, BrowserHello, BrowserRequest, BrowserResult } from '@clowdy/protocol';
import type { Store } from '../store';

/** The desktop owns the actual tabs. The broker never accepts a run identity from an agent. */
export interface BrowserOwner {
    runId: string;
    chatId: string;
}

export interface BrowserConnection {
    send(message: BrowserRequest): void;
    close(): void;
}

/** Already-authorized binder input; provenance is never interpreted as authorization. */
export interface ScopedBrowserController {
    connection: BrowserConnection;
    hello: BrowserHello;
    projectId: string;
    place: Readonly<{ folderId: string; workspaceId?: string }>;
    lifetime: AbortSignal;
    assertCurrent(): void;
    bindLease(leaseId: string): { assertResult(result: BrowserResult): void; release?(): void };
}
interface SelectedController extends ScopedBrowserController {
    dead: boolean;
    invalidate(): void;
}

type BrowserOpenOptions = {
    attachSelected?: boolean;
    resume?: boolean;
    newTab?: boolean;
    blank?: boolean;
    navigateSelected?: boolean;
    tabId?: string;
    callTitle?: string;
};

interface Lease extends BrowserOwner {
    connection: BrowserConnection;
    spaceId: string;
    scoped?: { assertResult(result: BrowserResult): void; release?(): void; tabId?: string };
    state: 'active' | 'paused' | 'handed_off';
    idleTimer?: ReturnType<typeof setTimeout>;
    operation?: boolean;
    staged?: { actionId: string; action: BrowserAction; result: BrowserResult; cleanup: () => void };
    pending?: {
        actionId: string;
        action: BrowserAction;
        resolve: (value: { actionId: string; result: BrowserResult }) => void;
        resolveContext?: (value: BrowserContext) => void;
        reject: (error: Error) => void;
        cleanup: () => void;
    };
}

const BROWSER_LEASE_IDLE_MS = 2 * 60_000;

function callTitle(value: string | undefined): string | undefined {
    if (value === undefined) return undefined;
    const parsed = browserCallTitleSchema.safeParse(value);
    if (!parsed.success) throw new Error('Invalid browser call title');
    return parsed.data;
}

function immutableContext(context: BrowserContext): BrowserContext {
    const copy = structuredClone(context);
    Object.freeze(copy.top);
    for (const frame of copy.frames) Object.freeze(frame);
    Object.freeze(copy.frames);
    return Object.freeze(copy);
}

/**
 * Run-bound leases over the tabs of one desktop also end when active control goes idle. The desktop must open with a hello that speaks
 * `BROWSER_CONTRACT_VERSION` and lists the action, or the broker sends it nothing, and the tool says to update Clowdy.
 */
export class BrowserBroker {
    #connection?: BrowserConnection;
    #controllers = new Map<string, SelectedController>();
    #scopedConnections = new WeakSet<BrowserConnection>();
    #nativeConnections = new WeakSet<BrowserConnection>();
    #hostedConnections = new WeakSet<BrowserConnection>();
    #ownerKey(owner: BrowserOwner): string {
        return JSON.stringify([owner.runId, owner.chatId]);
    }

    /** Internal opt-in only. The binder authorizes exact owner/project/place and target provenance.
     * Selection precedes ordinary open; disconnect/revoke/end pins refusal until trusted closeRun resets the turn.
     * bindLease cleans up after end reaches the original connection. This never registers native computer use.
     * Composition and REPL provider recognition are intentionally separate from this broker seam.
     */
    selectScopedController(owner: BrowserOwner, value: ScopedBrowserController): () => void {
        owner = { ...owner };
        const key = this.#ownerKey(owner);
        if (!this.#active(owner)) throw new Error('Browser run is no longer active');
        if (
            this.#controllers.has(key) ||
            this.#attachedRuns.get(owner.runId) === owner.chatId ||
            [...this.#leases.values()].some(lease => lease.runId === owner.runId && lease.chatId === owner.chatId)
        )
            throw new Error('Browser run already selected a controller');
        if (this.#nativeConnections.has(value.connection) || this.#hostedConnections.has(value.connection))
            throw new Error('Scoped browser needs its own connection');
        const projectId = this.store ? getRun(this.store.db, owner.runId)?.projectId : owner.chatId;
        if (value.projectId !== projectId) throw new Error('Browser controller scope is unavailable');
        const selected: SelectedController = {
            connection: value.connection,
            hello: structuredClone(value.hello),
            projectId: value.projectId,
            place: Object.freeze({ ...value.place }),
            lifetime: value.lifetime,
            assertCurrent: value.assertCurrent.bind(value),
            bindLease: value.bindLease.bind(value),
            dead: false,
            invalidate: () => {
                if (selected.dead) return;
                selected.dead = true;
                selected.lifetime.removeEventListener('abort', selected.invalidate);
                for (const [id, lease] of this.#leases)
                    if (lease.runId === owner.runId && lease.chatId === owner.chatId)
                        this.#end(id, 'Browser controller ended');
            },
        };
        this.#controllers.set(key, selected);
        this.#scopedConnections.add(selected.connection);
        try {
            selected.assertCurrent();
            selected.lifetime.throwIfAborted();
        } catch (error) {
            selected.invalidate();
            throw error;
        }
        this.#hellos.set(selected.connection, selected.hello);
        selected.lifetime.addEventListener('abort', selected.invalidate, { once: true });
        if (selected.lifetime.aborted) selected.invalidate();
        return selected.invalidate;
    }

    #browserActive(owner: BrowserOwner): boolean {
        if (!this.#active(owner)) return false;
        const selected = this.#controllers.get(this.#ownerKey(owner));
        if (!selected) return true;
        try {
            if (selected.dead) return false;
            selected.lifetime.throwIfAborted();
            selected.assertCurrent();
            return true;
        } catch {
            selected.invalidate();
            return false;
        }
    }

    #attachedRuns = new Map<string, string>();
    #hellos = new WeakMap<BrowserConnection, BrowserHello>();
    #leases = new Map<string, Lease>();
    #watchers = new Set<{ owner: BrowserOwner; notify: (reason: string) => void }>();
    #stopListeners = new Set<() => void>();
    #native = new Map<
        string,
        {
            connection: BrowserConnection;
            owner: BrowserOwner;
            cancel: () => void;
            resolve: (result: string) => void;
            reject: (error: Error) => void;
        }
    >();

    constructor(
        private readonly timeoutMs = 30_000,
        private readonly store?: Store,
        private readonly idleMs = BROWSER_LEASE_IDLE_MS
    ) {}

    watch(owner: BrowserOwner, notify: (reason: string) => void): () => void {
        const watcher = { owner, notify };
        this.#watchers.add(watcher);
        const lease = [...this.#leases.values()].find(
            value => value.runId === owner.runId && value.chatId === owner.chatId
        );
        if (lease && lease.state !== 'active') notify(BROWSER_ERROR.paused);
        return () => this.#watchers.delete(watcher);
    }

    #notify(owner: BrowserOwner, reason: string): void {
        for (const watcher of this.#watchers) {
            if (watcher.owner.runId === owner.runId && watcher.owner.chatId === owner.chatId) watcher.notify(reason);
        }
    }

    get connected(): boolean {
        return this.#connection !== undefined;
    }

    async tabs(owner: BrowserOwner, signal: AbortSignal): Promise<string> {
        const spaceId = this.store ? getRun(this.store.db, owner.runId)?.projectId : owner.chatId;
        if (!spaceId) throw new Error('Browser run is no longer active');
        if (!this.#connection || this.#hellos.get(this.#connection)?.version !== BROWSER_CONTRACT_VERSION)
            throw new Error(BROWSER_ERROR.updateRequired);
        return this.native(owner, 'browser_tabs', JSON.stringify({ spaceId }), signal);
    }

    async markBlankTab(
        owner: BrowserOwner,
        tabId: string,
        marker: 'deliverable' | 'handoff',
        signal: AbortSignal
    ): Promise<void> {
        const spaceId = this.store ? getRun(this.store.db, owner.runId)?.projectId : owner.chatId;
        if (!spaceId) throw new Error('Browser run is no longer active');
        if (!this.#connection || this.#hellos.get(this.#connection)?.version !== BROWSER_CONTRACT_VERSION)
            throw new Error(BROWSER_ERROR.updateRequired);
        await this.native(owner, 'browser_tabs', JSON.stringify({ spaceId, tabId, marker }), signal);
    }

    async closeTab(owner: BrowserOwner, tabId: string, signal: AbortSignal): Promise<void> {
        const spaceId = this.store ? getRun(this.store.db, owner.runId)?.projectId : owner.chatId;
        if (!spaceId) throw new Error('Browser run is no longer active');
        if (!this.#connection || this.#hellos.get(this.#connection)?.version !== BROWSER_CONTRACT_VERSION)
            throw new Error(BROWSER_ERROR.updateRequired);
        await this.native(owner, 'browser_close_tab', JSON.stringify({ spaceId, tabId }), signal);
    }

    onStop(listener: () => void): void {
        this.#stopListeners.add(listener);
    }

    async native(
        owner: BrowserOwner,
        name: import('@clowdy/protocol').NativeComputerRequest['name'],
        args: string,
        signal: AbortSignal
    ): Promise<string> {
        if (this.#controllers.has(this.#ownerKey(owner))) throw new Error('Scoped computer actions are unavailable');
        const connection = this.#connection;
        if (!connection || !this.#active(owner)) throw new Error('Computer desktop is unavailable');
        if (signal.aborted) throw new Error('Computer call was cancelled');
        const actionId = randomUUID();
        return new Promise((resolve, reject) => {
            const cleanup = () => {
                signal.removeEventListener('abort', cancel);
                this.#native.delete(actionId);
            };
            const cancel = () => {
                cleanup();
                try {
                    connection.send({ type: 'native-computer-cancel', actionId });
                } catch {
                    /* disconnected */
                }
                reject(new Error('Computer call was cancelled'));
            };
            this.#native.set(actionId, {
                connection,
                owner: { ...owner },
                cancel,
                resolve: result => {
                    cleanup();
                    resolve(result);
                },
                reject: error => {
                    cleanup();
                    reject(error);
                },
            });
            signal.addEventListener('abort', cancel, { once: true });
            try {
                connection.send({ type: 'native-computer', actionId, ...owner, name, arguments: args });
            } catch {
                cleanup();
                reject(new Error('Computer desktop disconnected'));
            }
            if (signal.aborted) cancel();
        });
    }

    nativeReply(connection: BrowserConnection, actionId: string, result?: string, error?: string): void {
        const pending = this.#native.get(actionId);
        if (!pending || pending.connection !== connection) return;
        if (!this.#active(pending.owner)) return pending.cancel();
        if (error) pending.reject(new Error(error));
        else if (result === undefined) pending.reject(new Error('Computer action returned no result'));
        else pending.resolve(result);
    }

    valid(owner: BrowserOwner, leaseId: string): boolean {
        const lease = this.#leases.get(leaseId);
        return !!lease && lease.runId === owner.runId && lease.chatId === owner.chatId && this.#browserActive(owner);
    }

    canAct(owner: BrowserOwner, leaseId: string): boolean {
        return this.valid(owner, leaseId) && this.#leases.get(leaseId)?.state === 'active';
    }

    /** Release one owned control lease while leaving the page open. */
    release(owner: BrowserOwner, leaseId: string): void {
        const lease = this.#leases.get(leaseId);
        if (!lease || !this.valid(owner, leaseId)) throw new Error('Browser lease is unavailable');
        if (lease.state !== 'active') throw new Error(BROWSER_ERROR.paused);
        if (lease.operation || lease.pending || lease.staged) throw new Error('Browser tab is busy');
        this.#end(leaseId, 'Browser tab changed', false);
    }

    /** Clear the title when the serial browser call ends, without reading the page. */
    clearCallTitle(owner: BrowserOwner, leaseId: string): boolean {
        const lease = this.#leases.get(leaseId);
        if (!lease || !this.valid(owner, leaseId)) return false;
        try {
            lease.connection.send({ type: 'activity', leaseId });
            return true;
        } catch {
            this.#end(leaseId, 'Browser desktop disconnected');
            return false;
        }
    }

    /** Discard an unapproved result, including its capture, without publishing it. */
    discardResult(owner: BrowserOwner, leaseId: string, actionId: string): void {
        const lease = this.#leases.get(leaseId);
        if (
            !lease ||
            lease.runId !== owner.runId ||
            lease.chatId !== owner.chatId ||
            lease.staged?.actionId !== actionId
        )
            return;
        lease.staged.cleanup();
        lease.staged = undefined;
        this.#armIdleRelease(leaseId, lease);
    }

    /** Consume the staged result only after the caller has approved its destination. */
    publishApproved(owner: BrowserOwner, leaseId: string, actionId: string): boolean {
        const lease = this.#leases.get(leaseId);
        if (
            !lease ||
            !this.valid(owner, leaseId) ||
            lease.staged?.actionId !== actionId ||
            (lease.state !== 'active' && !(lease.state === 'handed_off' && lease.staged.action.type === 'handoff'))
        )
            return false;
        lease.staged.cleanup();
        lease.staged = undefined;
        this.#armIdleRelease(leaseId, lease);
        return true;
    }

    #armIdleRelease(leaseId: string, lease: Lease): void {
        clearTimeout(lease.idleTimer);
        if (lease.state !== 'active') return;
        lease.idleTimer = setTimeout(() => {
            lease.idleTimer = undefined;
            // Replies and result approval rearm the timer when this work finishes.
            if (lease.pending || lease.operation || lease.staged) return;
            // Expiry only releases the tab. A concurrent tool call may be working outside the browser.
            this.#end(leaseId, 'Browser tab was idle', false);
        }, this.idleMs);
        lease.idleTimer.unref();
    }

    #active(owner: BrowserOwner): boolean {
        if (!this.store) return true;
        const run = getRun(this.store.db, owner.runId);
        return !!run && run.chatId === owner.chatId && !isTerminalRunStatus(run.status);
    }

    /** Whether the connection spoke this version of the contract and answers the action: anything else gets no request. */
    #speaks(connection: BrowserConnection, action: BrowserAction): boolean {
        const hello = this.#hellos.get(connection);
        return hello?.version === BROWSER_CONTRACT_VERSION && hello.actions.includes(action.type);
    }

    stop(): void {
        for (const selected of this.#controllers.values()) selected.invalidate();
        this.#controllers.clear();
        this.#attachedRuns.clear();
        for (const listener of this.#stopListeners) listener();
        this.#stopListeners.clear();
        for (const id of this.#leases.keys()) this.#end(id, 'Browser daemon stopped');
        if (this.#connection) {
            const connection = this.#connection;
            for (const pending of this.#native.values())
                if (pending.connection === connection) pending.reject(new Error('Computer daemon stopped'));
            this.#connection = undefined;
            connection.close();
        }
    }

    connect(connection: BrowserConnection): void {
        if (this.#scopedConnections.has(connection)) throw new Error('Scoped browser cannot register a native desktop');
        this.#nativeConnections.add(connection);
        if (this.#connection) {
            const previous = this.#connection;
            for (const pending of this.#native.values())
                if (pending.connection === previous) pending.reject(new Error('Computer desktop was replaced'));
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
        for (const selected of this.#controllers.values())
            if (selected.connection === connection) selected.invalidate();
        if (this.#connection !== connection) return;
        for (const pending of this.#native.values())
            if (pending.connection === connection) pending.reject(new Error('Computer desktop disconnected'));
        this.#connection = undefined;
        for (const [id, lease] of this.#leases) {
            if (lease.connection === connection) this.#end(id, 'Browser desktop disconnected');
        }
    }

    async open(
        owner: BrowserOwner,
        url: string,
        signal: AbortSignal,
        options?: BrowserOpenOptions
    ): Promise<{ leaseId: string; actionId: string; result: BrowserResult }> {
        if (this.#attachedRuns.get(owner.runId) === owner.chatId)
            throw new Error('Browser run already has an attachment');
        const selected = this.#controllers.get(this.#ownerKey(owner));
        if (selected && !this.#browserActive(owner)) throw new Error('Browser controller is unavailable');
        return this.#open(owner, url, signal, options, selected?.connection ?? this.#connection);
    }

    /** Grants an explicit hosted attachment without changing Desktop registration or existing runs. */
    async openAttached(
        owner: BrowserOwner,
        spaceId: string,
        url: string,
        signal: AbortSignal,
        connection: BrowserConnection,
        hello: BrowserHello
    ): Promise<{ leaseId: string; actionId: string; result: BrowserResult }> {
        owner = { ...owner };
        if (this.#scopedConnections.has(connection))
            throw new Error('Scoped browser cannot register a hosted attachment');
        if (this.#controllers.has(this.#ownerKey(owner))) throw new Error('Browser run already selected a controller');
        if ([...this.#leases.values()].some(lease => lease.runId === owner.runId && lease.chatId === owner.chatId))
            throw new Error('Browser run already has an attachment');
        const actualSpace = this.store ? getRun(this.store.db, owner.runId)?.projectId : owner.chatId;
        if (spaceId !== actualSpace) throw new Error('Browser run is no longer active');
        this.#hostedConnections.add(connection);
        this.#hellos.set(connection, hello);
        const opening = await this.#open(owner, url, signal, undefined, connection);
        if (!this.valid(owner, opening.leaseId)) throw new Error('Browser attachment is unavailable');
        this.#attachedRuns.set(owner.runId, owner.chatId);
        return opening;
    }

    /** Only trusted explicit attachment admission can make an opening available to the tool. */
    selectedAttachedOpening(
        owner: BrowserOwner
    ): { leaseId: string; actionId: string; result: BrowserResult } | undefined {
        if (this.#attachedRuns.get(owner.runId) !== owner.chatId) return;
        const matches = [...this.#leases.entries()].filter(
            ([, lease]) => lease.runId === owner.runId && lease.chatId === owner.chatId
        );
        if (matches.length !== 1) throw new Error('Browser attachment is unavailable');
        const [leaseId, lease] = matches[0]!;
        if (!this.canAct(owner, leaseId) || lease.staged?.action.type !== 'open')
            throw new Error('Browser attachment is unavailable');
        return { leaseId, actionId: lease.staged.actionId, result: structuredClone(lease.staged.result) };
    }

    releaseAttachment(connection: BrowserConnection): void {
        for (const [id, lease] of this.#leases) {
            if (lease.connection === connection) this.#end(id, 'Browser attachment ended');
        }
        this.#hellos.delete(connection);
    }

    async #open(
        owner: BrowserOwner,
        url: string,
        signal: AbortSignal,
        options: BrowserOpenOptions | undefined,
        connection: BrowserConnection | undefined
    ): Promise<{ leaseId: string; actionId: string; result: BrowserResult }> {
        owner = { ...owner };
        if (!connection) throw new Error('Browser desktop is unavailable');
        if (!this.#speaks(connection, { type: 'open', url })) throw new Error(BROWSER_ERROR.updateRequired);
        if (!this.#browserActive(owner)) throw new Error('Browser run is no longer active');
        if (
            [...this.#leases.values()].some(
                lease => lease.runId === owner.runId && lease.chatId === owner.chatId && lease.connection !== connection
            )
        )
            throw new Error('Browser run already has an attachment');
        const existing = [...this.#leases.entries()].find(
            ([, lease]) =>
                lease.connection === connection && lease.runId === owner.runId && lease.chatId === owner.chatId
        );
        if (existing && options?.newTab) throw new Error('Multiple controlled tabs are not supported yet');
        if (existing && existing[1].state !== 'active') throw new Error(BROWSER_ERROR.paused);
        const leaseId = existing?.[0] ?? randomUUID();
        const spaceId = this.store ? getRun(this.store.db, owner.runId)?.projectId : owner.chatId;
        if (!spaceId) throw new Error('Browser run is no longer active');
        if (!existing) {
            const selected = this.#controllers.get(this.#ownerKey(owner));
            if (selected && (selected.connection !== connection || selected.projectId !== spaceId))
                throw new Error('Browser controller scope is unavailable');
            const bound = selected?.bindLease(leaseId);
            const scoped = bound && {
                assertResult: bound.assertResult.bind(bound),
                release: bound.release?.bind(bound),
            };
            if (!this.#browserActive(owner)) {
                try {
                    connection.send({ type: 'end', leaseId });
                } catch {
                    /* Original controller may have disconnected. */
                }
                try {
                    scoped?.release?.();
                } catch {
                    /* Cleanup cannot revive a refused binding. */
                }
                throw new Error('Browser controller is unavailable');
            }
            this.#leases.set(leaseId, { ...owner, connection, spaceId, state: 'active', scoped });
        }
        try {
            const response = await this.action(
                owner,
                leaseId,
                {
                    type: 'open',
                    url,
                    ...(options?.attachSelected !== undefined && { attachSelected: options.attachSelected }),
                    ...(options?.resume && { resume: true }),
                    ...(options?.newTab && { newTab: true }),
                    ...(options?.blank && { blank: true }),
                    ...(options?.navigateSelected && { navigateSelected: true }),
                    ...(options?.tabId && { tabId: options.tabId }),
                },
                signal,
                undefined,
                options?.callTitle
            );
            if (signal.aborted) {
                this.#end(leaseId, 'Browser action was cancelled');
                throw new Error('Browser action was cancelled');
            }
            if (!this.#leases.has(leaseId)) throw new Error('Browser lease is unavailable');
            return { leaseId, ...response };
        } catch (error) {
            if (!existing && !(error instanceof Error && error.message === BROWSER_ERROR.paused))
                this.#end(leaseId, 'Browser tab could not be opened', false);
            throw error;
        }
    }

    probe(owner: BrowserOwner, leaseId: string, signal: AbortSignal, title?: string): Promise<BrowserContext> {
        return this.#probe({ ...owner }, leaseId, signal, title, false);
    }

    #probe(
        owner: BrowserOwner,
        leaseId: string,
        signal: AbortSignal,
        title: string | undefined,
        internal: boolean
    ): Promise<BrowserContext> {
        const lease = this.#leases.get(leaseId);
        if (!lease || lease.runId !== owner.runId || lease.chatId !== owner.chatId || !this.#browserActive(owner))
            return Promise.reject(new Error('Browser lease is unavailable'));
        if (lease.state !== 'active') return Promise.reject(new Error(BROWSER_ERROR.paused));
        const action = { type: 'context' } as const;
        if (!this.#speaks(lease.connection, action)) return Promise.reject(new Error(BROWSER_ERROR.updateRequired));
        if (lease.pending || (lease.operation && !internal)) return Promise.reject(new Error('Browser tab is busy'));
        let normalizedTitle: string | undefined;
        try {
            normalizedTitle = callTitle(title);
        } catch (error) {
            return Promise.reject(error);
        }
        if (signal.aborted) {
            this.#end(leaseId, 'Browser action was cancelled');
            return Promise.reject(new Error('Browser action was cancelled'));
        }
        const actionId = randomUUID();
        return new Promise<BrowserContext>((resolve, reject) => {
            const cancel = () => this.#end(leaseId, 'Browser action was cancelled');
            const timeout = setTimeout(() => this.#end(leaseId, 'Browser action timed out'), this.timeoutMs);
            signal.addEventListener('abort', cancel, { once: true });
            lease.pending = {
                actionId,
                action,
                resolve: () => undefined,
                resolveContext: resolve,
                reject,
                cleanup: () => {
                    clearTimeout(timeout);
                    signal.removeEventListener('abort', cancel);
                },
            };
            try {
                lease.connection.send({
                    type: 'action',
                    ...owner,
                    spaceId: lease.spaceId,
                    actionId,
                    leaseId,
                    action,
                    ...(normalizedTitle && { callTitle: normalizedTitle }),
                });
            } catch {
                this.#end(leaseId, 'Browser desktop disconnected');
            }
        }).then(result => {
            if (signal.aborted) {
                this.#end(leaseId, 'Browser action was cancelled');
                throw new Error('Browser action was cancelled');
            }
            if (this.#leases.get(leaseId) !== lease || lease.state !== 'active' || !this.#browserActive(owner))
                throw new Error('Browser lease is unavailable');
            return immutableContext(result);
        });
    }

    async action(
        owner: BrowserOwner,
        leaseId: string,
        action: BrowserAction,
        signal: AbortSignal,
        permit?: BrowserContext,
        title?: string,
        navigationThumbnail?: true
    ): Promise<{ actionId: string; result: BrowserResult }> {
        owner = { ...owner };
        const lease = this.#leases.get(leaseId);
        if (!lease || lease.runId !== owner.runId || lease.chatId !== owner.chatId || !this.#browserActive(owner))
            throw new Error('Browser lease is unavailable');
        if (lease.operation) throw new Error('Browser tab is busy');
        lease.operation = true;
        let actionId: string | undefined;
        try {
            const response = await this.#dispatch(owner, leaseId, action, signal, permit, title, navigationThumbnail);
            actionId = response.actionId;
            if (
                signal.aborted ||
                this.#leases.get(leaseId) !== lease ||
                (lease.state !== 'active' && !(lease.state === 'handed_off' && action.type === 'handoff')) ||
                !this.valid(owner, leaseId)
            )
                throw new Error('Browser lease is unavailable');
            return response;
        } catch (error) {
            if (actionId) this.discardResult(owner, leaseId, actionId);
            // Opening can retain a paused or hidden lease without returning its ID
            // to the caller. Clear this operation's title before releasing the slot.
            if (
                action.type === 'open' &&
                error instanceof Error &&
                (error.message === BROWSER_ERROR.paused || error.message === BROWSER_ERROR.tabHidden)
            )
                this.clearCallTitle(owner, leaseId);
            throw error;
        } finally {
            lease.operation = false;
        }
    }

    #dispatch(
        owner: BrowserOwner,
        leaseId: string,
        action: BrowserAction,
        signal: AbortSignal,
        _permit?: BrowserContext,
        title?: string,
        navigationThumbnail?: true
    ): Promise<{ actionId: string; result: BrowserResult }> {
        const lease = this.#leases.get(leaseId);
        if (!lease || lease.runId !== owner.runId || lease.chatId !== owner.chatId || !this.#browserActive(owner))
            return Promise.reject(new Error('Browser lease is unavailable'));
        if (lease.state !== 'active') return Promise.reject(new Error(BROWSER_ERROR.paused));
        if (!this.#speaks(lease.connection, action)) return Promise.reject(new Error(BROWSER_ERROR.updateRequired));
        if (lease.pending) return Promise.reject(new Error('Browser tab is busy'));
        let normalizedTitle: string | undefined;
        try {
            normalizedTitle = callTitle(title);
        } catch (error) {
            return Promise.reject(error);
        }
        if (lease.staged) this.discardResult(owner, leaseId, lease.staged.actionId);
        if (signal.aborted) {
            this.#end(leaseId, 'Browser action was cancelled');
            return Promise.reject(new Error('Browser action was cancelled'));
        }
        const issuedAction = structuredClone(action);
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
                action: issuedAction,
            };
            // Keep the signal for the approval interval after the reply.
            const originalResolve = lease.pending.resolve;
            lease.pending.resolve = value => {
                const cancel = () => this.#end(leaseId, 'Browser action was cancelled');
                lease.staged = {
                    actionId,
                    action: issuedAction,
                    result: structuredClone(value.result),
                    cleanup: () => signal.removeEventListener('abort', cancel),
                };
                signal.addEventListener('abort', cancel, { once: true });
                if (signal.aborted) cancel();
                originalResolve(value);
            };
            try {
                lease.connection.send({
                    type: 'action',
                    ...owner,
                    spaceId: lease.spaceId,
                    actionId,
                    leaseId,
                    action: structuredClone(issuedAction),
                    ...(normalizedTitle && { callTitle: normalizedTitle }),
                    ...(navigationThumbnail && action.type === 'screenshot' && { navigationThumbnail }),
                });
            } catch {
                this.#end(leaseId, 'Browser desktop disconnected');
            }
        }).then(result => {
            if (signal.aborted) {
                this.#end(leaseId, 'Browser action was cancelled');
                throw new Error('Browser action was cancelled');
            }
            if (this.#leases.get(leaseId) !== lease) throw new Error('Browser lease is unavailable');
            return result;
        });
    }

    state(connection: BrowserConnection, leaseId: string, state: 'active' | 'paused' | 'handed_off' | 'ended'): void {
        const lease = this.#leases.get(leaseId);
        if (!lease || lease.connection !== connection) return;
        if (state === 'ended') {
            this.#end(leaseId, 'Browser page is unavailable');
            return;
        }
        const changed = lease.state !== state;
        lease.state = state;
        if (changed) this.#armIdleRelease(leaseId, lease);
        if (state !== 'active' && lease.staged && !(state === 'handed_off' && lease.staged.action.type === 'handoff'))
            this.discardResult(lease, leaseId, lease.staged.actionId);
        if (state !== 'active' && lease.pending) {
            const pending = lease.pending;
            lease.pending = undefined;
            pending.cleanup();
            pending.reject(new Error(BROWSER_ERROR.paused));
        }
        if (state === 'paused') this.#notify(lease, BROWSER_ERROR.paused);
    }

    /** A late or foreign reply cannot complete another action. */
    reply(connection: BrowserConnection, leaseId: string, actionId: string, result: unknown, error?: string): void {
        const lease = this.#leases.get(leaseId);
        const pending = lease?.pending;
        if (!lease || lease.connection !== connection || !pending || pending.actionId !== actionId) return;
        if (!this.#browserActive(lease)) {
            this.#end(leaseId, 'Browser run ended');
            return;
        }
        lease.pending = undefined;
        pending.cleanup();
        this.#armIdleRelease(leaseId, lease);
        if (error) {
            // Desktop errors may contain page-controlled URLs or text.
            pending.reject(
                new Error(safeBrowserError(error, pending.action.type === 'context' ? undefined : pending.action))
            );
            return;
        }
        try {
            if (pending.action.type === 'context') {
                const context = browserContextSchema.safeParse(result);
                if (!context.success || context.data.complete || !pending.resolveContext)
                    throw new Error('Invalid browser context');
                pending.resolveContext(context.data);
                return;
            }
            const parsed = browserResultSchema.safeParse(result);
            if (!parsed.success) throw new Error('Invalid browser result');
            const value = parsed.data;
            if (lease.scoped) {
                try {
                    lease.scoped.assertResult(value);
                } catch {
                    throw new Error('Browser controller result is unavailable');
                }
                if (!value.tabId || (lease.scoped.tabId && lease.scoped.tabId !== value.tabId))
                    throw new Error('Browser controller tab changed');
                lease.scoped.tabId = value.tabId;
                if (!this.#browserActive(lease)) throw new Error('Browser controller ended');
            }
            pending.resolve({ actionId, result: value });
        } catch (failure) {
            if (lease.scoped) this.#end(leaseId, 'Browser controller result is unavailable');
            pending.reject(failure instanceof Error ? failure : new Error('Invalid browser result'));
        }
    }

    closeRun(runId: string): void {
        for (const [key, selected] of this.#controllers) {
            if (JSON.parse(key)[0] !== runId) continue;
            selected.invalidate();
            this.#controllers.delete(key);
        }
        this.#attachedRuns.delete(runId);
        for (const pending of this.#native.values()) if (pending.owner.runId === runId) pending.cancel();
        for (const [id, lease] of this.#leases) {
            if (lease.runId === runId) this.#end(id, 'Browser run ended');
        }
    }

    #end(leaseId: string, reason: string, notify = true): void {
        const lease = this.#leases.get(leaseId);
        if (!lease) return;
        this.#leases.delete(leaseId);
        if (lease.scoped) this.#controllers.get(this.#ownerKey(lease))?.invalidate();
        clearTimeout(lease.idleTimer);
        lease.staged?.cleanup();
        lease.pending?.cleanup();
        lease.pending?.reject(new Error(reason));
        if (notify) this.#notify(lease, reason);
        try {
            lease.connection.send({ type: 'end', leaseId });
        } catch {
            // A disconnected desktop has already lost its transport.
        }
        try {
            lease.scoped?.release?.();
        } catch {
            /* Binder cleanup cannot revive a lease. */
        }
    }
}
