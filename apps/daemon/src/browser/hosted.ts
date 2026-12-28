import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { BROWSER_CONTRACT_VERSION, DESKTOP_TABS_MAX_ATTACHMENTS, HOSTED_BROWSER_NOT_INSTALLED } from '@clowdy/protocol';

import { conflict, unavailable } from '../errors';
import { launchHostedTab } from './hosted-launch';
import { isWebPage } from './hosted-url';

import type {
    BrowserAction,
    BrowserContext,
    BrowserResult,
    HostedBrowserReply,
    HostedBrowserRequest,
} from '@clowdy/protocol';
import type { ActorContext } from '../actor';
import type { BrowserBroker, BrowserConnection, BrowserOwner } from './broker';
import type { HostedBrowserCapture, HostedBrowserStream } from './hosted-stream';
import type { HostedTab } from './hosted-tab';

const MAX_SESSIONS = 3;
const IDLE_MS = 60_000;
/** Viewers that may be attaching to one session at a time. */
const MAX_ATTACHING = 4;

/** Injected presentation authority; never derived from a session ID or viewer request lifetime. */
export interface HostedSessionScope {
    readonly lifetime: AbortSignal;
    authorize(actor: ActorContext, signal: AbortSignal): Promise<void>;
    assertCurrent(): void;
    closed?(): void;
}

interface Preview {
    scope?: HostedSessionScope;
    desktop?: boolean;
    agent?: boolean;
    tab: Promise<HostedTab>;
    lifetime: AbortController;
    idle?: ReturnType<typeof setTimeout>;
    stream?: HostedBrowserStream;
    attaching: number;
    busy: boolean;
}

export class HostedBrowser {
    readonly #sessions = new Map<string, Preview>();
    readonly #retiring = new Set<Promise<void>>();
    #stopped = false;

    constructor(
        private readonly executable?: string | ((signal: AbortSignal) => Promise<string | undefined>),
        private readonly options: { useSystemUser?: boolean; idleMs?: number } = {}
    ) {}

    #reserve(key: string, signal: AbortSignal, scope?: HostedSessionScope): Preview {
        scope?.assertCurrent();
        scope?.lifetime.throwIfAborted();
        signal.throwIfAborted();
        if (this.#stopped || process.platform !== 'linux')
            throw unavailable('Browser preview is unavailable on this device');
        let hostedCount = 0;
        for (const session of this.#sessions.values()) if (!session.desktop) hostedCount++;
        if (hostedCount + this.#retiring.size >= MAX_SESSIONS) throw unavailable('Too many browser previews are open');
        const lifetime = new AbortController();
        // Reserve the session before discovery yields: close and competing opens see the same lifetime.
        const fresh: Preview = {
            scope,
            attaching: 0,
            busy: false,
            lifetime,
            tab: Promise.resolve().then(async () => {
                const executable =
                    typeof this.executable === 'function' ? await this.executable(lifetime.signal) : this.executable;
                lifetime.signal.throwIfAborted();
                signal.throwIfAborted();
                if (this.#stopped) throw unavailable('Browser preview is unavailable on this device');
                if (!executable || !isAbsolute(executable)) {
                    throw unavailable('Chrome or Chromium is not installed on this device', {
                        reason: HOSTED_BROWSER_NOT_INSTALLED,
                    });
                }
                const tab = await launchHostedTab(
                    executable,
                    this.options.useSystemUser === true,
                    lifetime.signal,
                    () => {
                        if (this.#sessions.get(key) !== fresh) return;
                        this.#sessions.delete(key);
                        clearTimeout(fresh.idle);
                        fresh.lifetime.abort();
                    }
                );
                tab.onUnsafeInput = () => this.#retire(key, fresh);
                return tab;
            }),
        };
        this.#sessions.set(key, fresh);
        if (scope) {
            lifetime.signal.addEventListener('abort', () => scope.closed?.(), { once: true });
            const retire = () => void this.#retire(key, fresh);
            scope.lifetime.addEventListener('abort', retire, { once: true });
            lifetime.signal.addEventListener('abort', () => scope.lifetime.removeEventListener('abort', retire), {
                once: true,
            });
            if (scope.lifetime.aborted) retire();
        }
        return fresh;
    }

    /**
     * Admits an actor with a live check of the grant, which is a round trip to the relay. Do it once per attachment or
     * request, never per frame or input: the relay pushes a revocation, which aborts the scope's lifetime.
     */
    async #authorize(preview: Preview, actor: ActorContext, signal: AbortSignal): Promise<void> {
        this.#assertCurrent(preview, signal);
        await preview.scope?.authorize(actor, signal);
        this.#assertCurrent(preview, signal);
    }

    /** What an admitted attachment checks before each step, without leaving the device. */
    #assertCurrent(preview: Preview, signal: AbortSignal): void {
        signal.throwIfAborted();
        preview.scope?.assertCurrent();
        preview.scope?.lifetime.throwIfAborted();
        preview.lifetime.signal.throwIfAborted();
    }

    /** Registers an attached desktop app tab as a streamable session, without launching a daemon browser. */
    async attachDesktop(
        actor: ActorContext,
        projectId: string,
        sessionId: string,
        attach: (signal: AbortSignal, onClose: () => void) => Promise<{ tab: HostedTab; tabId: string }>,
        signal: AbortSignal,
        scope?: HostedSessionScope
    ): Promise<{ tabId: string }> {
        try {
            scope?.assertCurrent();
            scope?.lifetime.throwIfAborted();
            signal.throwIfAborted();
            if (this.#stopped) throw unavailable('Browser preview is unavailable on this device');
            const key = this.#key(actor, projectId, sessionId);
            if (this.#sessions.has(key)) throw conflict('The browser session already exists');
            let desktopCount = 0;
            for (const session of this.#sessions.values()) if (session.desktop) desktopCount++;
            if (desktopCount >= DESKTOP_TABS_MAX_ATTACHMENTS) throw unavailable('Too many browser tabs are open');
            const lifetime = new AbortController();
            const deferred = Promise.withResolvers<HostedTab>();
            deferred.promise.catch(() => undefined);
            const fresh: Preview = {
                scope,
                desktop: true,
                attaching: 0,
                busy: true,
                lifetime,
                tab: deferred.promise,
            };
            this.#sessions.set(key, fresh);
            if (scope) {
                lifetime.signal.addEventListener('abort', () => scope.closed?.(), { once: true });
                const retire = () => void this.#retire(key, fresh);
                scope.lifetime.addEventListener('abort', retire, { once: true });
                lifetime.signal.addEventListener('abort', () => scope.lifetime.removeEventListener('abort', retire), {
                    once: true,
                });
                if (scope.lifetime.aborted) retire();
            }
            const attachSignal = AbortSignal.any([signal, lifetime.signal]);
            const onClose = () => {
                if (this.#sessions.get(key) !== fresh) return;
                this.#sessions.delete(key);
                clearTimeout(fresh.idle);
                fresh.lifetime.abort();
            };
            try {
                if (scope) {
                    await scope.authorize(actor, attachSignal);
                    scope.assertCurrent();
                }
                const { tab, tabId } = await attach(attachSignal, onClose);
                tab.onUnsafeInput = () => this.#retire(key, fresh);
                if (this.#sessions.get(key) !== fresh || lifetime.signal.aborted || signal.aborted) {
                    await tab.close();
                    throw unavailable('The browser preview has closed');
                }
                deferred.resolve(tab);
                return { tabId };
            } catch (error) {
                deferred.reject(error);
                await this.#retire(key, fresh);
                throw error;
            } finally {
                fresh.busy = false;
                this.#touch(key, fresh);
            }
        } catch (error) {
            scope?.closed?.();
            throw error;
        }
    }

    /** A new scoped manual target. Existing legacy sessions can never acquire scope retroactively. */
    async openScoped(
        actor: ActorContext,
        projectId: string,
        sessionId: string,
        url: string,
        scope: HostedSessionScope,
        signal: AbortSignal
    ): Promise<{ sessionId: string; tabId: string; url: string }> {
        if (!isWebPage(url)) throw new Error('unsupported');
        await scope.authorize(actor, signal);
        scope.assertCurrent();
        const key = this.#key(actor, projectId, sessionId);
        if (this.#sessions.has(key)) throw conflict('The browser session already exists');
        const preview = this.#reserve(key, signal, scope);
        preview.busy = true;
        try {
            const tab = await preview.tab;
            await tab.agent.navigate(url, () => this.#assertCurrent(preview, signal));
            return await this.inspectAgentTarget(actor, projectId, sessionId, signal);
        } catch (error) {
            await this.#retire(key, preview);
            throw error;
        } finally {
            preview.busy = false;
            this.#touch(key, preview);
        }
    }

    async inspectAgentTarget(
        actor: ActorContext,
        projectId: string,
        sessionId: string,
        signal: AbortSignal
    ): Promise<{ sessionId: string; tabId: string; url: string }> {
        signal.throwIfAborted();
        const key = this.#key(actor, projectId, sessionId);
        const preview = this.#sessions.get(key);
        if (!preview) throw unavailable('The browser preview has closed');
        if (preview.desktop) throw unavailable('The browser preview is unavailable for agent control');
        const tab = await preview.tab;
        await this.#authorize(preview, actor, signal);
        if (this.#sessions.get(key) !== preview) throw unavailable('The browser preview has closed');
        const { tabId, url } = tab.agent.opened();
        return { sessionId, tabId: tabId!, url };
    }

    async createAgent(
        actor: ActorContext,
        projectId: string,
        url: string,
        broker: BrowserBroker,
        owner: BrowserOwner,
        lifetime: AbortSignal,
        operationSignal: AbortSignal,
        assertCurrent: () => void,
        presentation?: HostedSessionScope
    ): Promise<{
        leaseId: string;
        actionId: string;
        result: BrowserResult;
        release: () => void;
        sessionId: string;
        dispose: () => Promise<void>;
    }> {
        assertCurrent();
        lifetime.throwIfAborted();
        operationSignal.throwIfAborted();
        if (!isWebPage(url)) throw new Error('unsupported');
        const sessionId = randomUUID();
        const key = this.#key(actor, projectId, sessionId);
        if (presentation) await presentation.authorize(actor, operationSignal);
        const preview = this.#reserve(key, operationSignal, presentation);
        const targetLifetime = presentation?.lifetime ?? lifetime;
        const dispose = async () => {
            targetLifetime.removeEventListener('abort', abort);
            operationSignal.removeEventListener('abort', abort);
            await this.#retire(key, preview);
        };
        const abort = () => {
            void dispose();
        };
        targetLifetime.addEventListener('abort', abort, { once: true });
        operationSignal.addEventListener('abort', abort, { once: true });
        try {
            const opened = await this.attachAgent(actor, projectId, sessionId, broker, owner, lifetime, {
                operationSignal,
                initialUrl: url,
                allowNavigation: true,
                assertCurrent,
            });
            operationSignal.removeEventListener('abort', abort);
            return { ...opened, sessionId, dispose };
        } catch (error) {
            await dispose();
            throw error;
        }
    }

    /** Explicit admission to the actor's existing tab, independent of a viewer's stream. */
    async attachAgent(
        actor: ActorContext,
        projectId: string,
        sessionId: string,
        broker: BrowserBroker,
        owner: BrowserOwner,
        signal: AbortSignal,
        options: {
            operationSignal?: AbortSignal;
            initialUrl?: string;
            allowNavigation?: boolean;
            assertCurrent?: () => void;
        } = {}
    ): Promise<{ leaseId: string; actionId: string; result: BrowserResult; release: () => void }> {
        owner = { ...owner };
        options = { ...options };
        signal.throwIfAborted();
        const key = this.#key(actor, projectId, sessionId);
        const preview = this.#sessions.get(key);
        if (!preview) throw unavailable('The browser preview has closed');
        if (preview.desktop) throw unavailable('The browser preview is unavailable for agent control');
        await this.#authorize(preview, actor, options.operationSignal ?? signal);
        if (preview.agent) throw conflict('The browser tab is already controlled');
        preview.agent = true;
        clearTimeout(preview.idle);
        let active = true;
        let initializing = true;
        let opening = true;
        let attachedTab: HostedTab | undefined;
        let probe: { leaseId: string; context: BrowserContext } | undefined;
        const check = () => {
            preview.scope?.assertCurrent();
            preview.scope?.lifetime.throwIfAborted();
            options.assertCurrent?.();
            if (initializing) options.operationSignal?.throwIfAborted();
            if (!active || signal.aborted || preview.lifetime.signal.aborted || this.#sessions.get(key) !== preview)
                throw unavailable('Browser attachment ended');
        };
        const release = () => {
            if (!active) return;
            active = false;
            signal.removeEventListener('abort', release);
            options.operationSignal?.removeEventListener('abort', release);
            preview.lifetime.signal.removeEventListener('abort', release);
            preview.agent = false;
            if (attachedTab?.onManualInput === release) attachedTab.onManualInput = undefined;
            broker.releaseAttachment(connection);
            this.#touch(key, preview);
        };
        const act = async (leaseId: string, action: BrowserAction): Promise<BrowserResult | BrowserContext> => {
            check();
            await this.#authorize(preview, actor, initializing ? (options.operationSignal ?? signal) : signal);
            const { agent } = await preview.tab;
            const guard = () => {
                check();
                if (!broker.canAct(owner, leaseId)) throw unavailable('Browser attachment ended');
            };
            const run = async () => {
                if (action.type === 'context') {
                    const context = await agent.context(guard);
                    probe = { leaseId, context };
                    return { ...context, complete: false };
                }
                const navigates = action.type === 'navigate' && options.allowNavigation && !action.history;
                const opens = action.type === 'open' && opening && action.url === options.initialUrl;
                if ((navigates || opens) && action.url) {
                    probe = undefined;
                    return agent.navigate(action.url, guard);
                }
                if (action.type === 'open' && action.url === agent.opened().url) return agent.opened();
                return agent.act(action, guard, probe?.leaseId === leaseId ? probe.context : undefined);
            };
            const result = await run();
            if (action.type === 'open') opening = false;
            check();
            // What was read leaves the device only for an actor who may still have it.
            await this.#authorize(preview, actor, signal);
            check();
            return result;
        };
        const connection: BrowserConnection = {
            close: release,
            send: message => {
                if (message.type === 'end') return release();
                if (message.type !== 'action') return;
                const { leaseId, actionId, action } = message;
                void act(leaseId, action)
                    .then(result => broker.reply(connection, leaseId, actionId, result))
                    .catch(error => {
                        const reason = error instanceof Error ? error.message : 'Browser attachment ended';
                        broker.reply(connection, leaseId, actionId, undefined, reason);
                    });
            },
        };
        signal.addEventListener('abort', release, { once: true });
        options.operationSignal?.addEventListener('abort', release, { once: true });
        preview.lifetime.signal.addEventListener('abort', release, { once: true });
        try {
            const tab = await preview.tab;
            check();
            attachedTab = tab;
            tab.onManualInput = release;
            const opened = await broker.openAttached(
                owner,
                projectId,
                options.initialUrl ?? tab.agent.opened().url,
                options.operationSignal ?? signal,
                connection,
                {
                    type: 'hello',
                    version: BROWSER_CONTRACT_VERSION,
                    actions: [
                        'open',
                        'observe',
                        'context',
                        'type',
                        'key',
                        'screenshot',
                        'click',
                        ...(options.allowNavigation ? ['navigate'] : []),
                    ],
                }
            );
            initializing = false;
            options.operationSignal?.removeEventListener('abort', release);
            return { ...opened, release };
        } catch (error) {
            release();
            throw error;
        }
    }

    async request(
        actor: ActorContext,
        projectId: string,
        request: HostedBrowserRequest,
        signal: AbortSignal
    ): Promise<HostedBrowserReply> {
        const key = this.#key(actor, projectId, request.sessionId);
        let preview = this.#sessions.get(key);
        if (preview) await this.#authorize(preview, actor, signal);
        if (request.action === 'close') {
            if (preview) await this.#retire(key, preview);
            return {};
        }
        signal.throwIfAborted();
        if (preview?.desktop || this.#stopped || process.platform !== 'linux') {
            throw unavailable('Browser preview is unavailable on this device');
        }
        if (!preview) {
            if (request.action !== 'open') throw unavailable('The browser preview has closed');
            preview = this.#reserve(key, signal);
        }
        if (preview.busy) throw conflict('The browser preview is handling another action');
        preview.busy = true;
        clearTimeout(preview.idle);
        const active = preview;
        const abort = () => void this.#retire(key, active);
        if (request.action === 'open') signal.addEventListener('abort', abort, { once: true });
        try {
            const tab = await active.tab;
            this.#assertCurrent(active, signal);
            if (request.action !== 'frame') await tab.act(request);
            const result = await tab.frame();
            this.#assertCurrent(active, signal);
            return result;
        } catch (error) {
            const interrupted = active.lifetime.signal.aborted;
            await this.#retire(key, active);
            if (interrupted) throw unavailable('The browser preview has closed');
            throw error;
        } finally {
            signal.removeEventListener('abort', abort);
            active.busy = false;
            this.#touch(key, active);
        }
    }

    /**
     * Attaches a viewer to a live session of this actor and project. The stream ends when `signal` aborts, when it is
     * closed and when the session ends. The session outlives it for the idle time, so the viewer can attach again.
     *
     * `next` throws `unavailable` when no picture of the page can be verified, for one in a browser that does not send
     * capture times. The tab stays: `request`, which serves `POST /v1/projects/:projectId/browser-preview`, does not
     * depend on the stream and still returns snapshots and takes input.
     */
    async subscribe(
        actor: ActorContext,
        projectId: string,
        sessionId: string,
        signal: AbortSignal,
        capture: HostedBrowserCapture = {}
    ): Promise<HostedBrowserStream> {
        signal.throwIfAborted();
        const key = this.#key(actor, projectId, sessionId);
        const preview = this.#sessions.get(key);
        if (!preview) throw unavailable('The browser preview has closed');
        await this.#authorize(preview, actor, signal);
        if (preview.attaching >= MAX_ATTACHING) throw conflict('The browser preview is attaching other viewers');
        // The idle time does not end the session meanwhile, and goes on however this ends.
        preview.attaching++;
        try {
            const tab = await preview.tab;
            this.#assertCurrent(preview, signal);
            if (this.#sessions.get(key) !== preview) throw unavailable('The browser preview has closed');
            const stream = await tab.stream(
                signal,
                capture,
                () => this.#touch(key, preview),
                () => this.#assertCurrent(preview, signal)
            );
            // A later viewer may already have replaced this one.
            if (!stream.closed) preview.stream = stream;
            return stream;
        } finally {
            preview.attaching--;
            this.#touch(key, preview);
        }
    }

    #key({ workerScope, backendId, userId }: ActorContext, projectId: string, sessionId: string): string {
        return JSON.stringify([
            workerScope?.backendId,
            workerScope?.machineId,
            backendId,
            userId,
            projectId,
            sessionId,
        ]);
    }

    /** Restarts the idle time. A viewer waiting on a still page keeps the session, one that stopped reading does not. */
    #touch(key: string, preview: Preview): void {
        if (preview.agent || preview.busy || this.#sessions.get(key) !== preview) return;
        clearTimeout(preview.idle);
        preview.idle = setTimeout(() => {
            if (preview.attaching || preview.stream?.reading) this.#touch(key, preview);
            else void this.#retire(key, preview);
        }, this.options.idleMs ?? IDLE_MS).unref();
    }

    async stop(): Promise<void> {
        this.#stopped = true;
        await this.closeAll();
    }

    async closeAll(): Promise<void> {
        for (const [key, preview] of this.#sessions) void this.#retire(key, preview);
        await Promise.all(this.#retiring);
    }

    #retire(key: string, preview: Preview): Promise<void> {
        if (this.#sessions.get(key) !== preview) return Promise.resolve();
        this.#sessions.delete(key);
        clearTimeout(preview.idle);
        preview.lifetime.abort();
        const done = preview.tab.then(tab => tab.close()).catch(() => undefined);
        this.#retiring.add(done);
        void done.then(() => this.#retiring.delete(done));
        return done;
    }
}
