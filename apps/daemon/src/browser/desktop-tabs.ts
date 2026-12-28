import { randomUUID } from 'node:crypto';
import {
    DESKTOP_TAB_METHODS,
    DESKTOP_TABS_MAX_ATTACHMENTS,
    DESKTOP_TABS_MAX_REQUEST_BYTES,
    DESKTOP_TABS_MAX_TABS,
    desktopTabAttachedSchema,
    desktopTabSchema,
    desktopTabSizeSchema,
    deviceBrowserTabsSchema,
} from '@clowdy/protocol';
import { z } from 'zod';

import { type CommandError, invalid, unavailable } from '../errors';
import { BrowserProtocolError, type HostedTabPipe } from './cdp-pipe';
import { HostedTab } from './hosted-tab';

import type {
    DesktopTabEvent,
    DesktopTabMethod,
    DesktopTabSize,
    DesktopTabsMessage,
    DesktopTabsRequest,
    DeviceBrowserTabs,
} from '@clowdy/protocol';
import type { BrowserViewport } from '@clowdy/protocol/browserDevices';

const DEFAULT_REQUEST_TIMEOUT_MS = 8_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 4_000;
const DEFAULT_OPTIONAL_TIMEOUT_MS = 1_500;

const ALLOWED_METHODS: ReadonlySet<string> = new Set(DESKTOP_TAB_METHODS);
const tabListSchema = z.array(desktopTabSchema).max(DESKTOP_TABS_MAX_TABS);
const openedTabSchema = z.strictObject({ tabId: z.string().min(1).max(200) });
const closedTabSchema = z.strictObject({ closed: z.boolean() });

export interface DesktopTabsConnection {
    send(text: string): void;
    close(code?: number, reason?: string): void;
}

export interface DesktopTabsOptions {
    platform?: NodeJS.Platform;
    requestTimeoutMs?: number;
    commandTimeoutMs?: number;
    optionalTimeoutMs?: number;
}

interface PendingRequest {
    connection: DesktopTabsConnection;
    kind: 'request' | 'command';
    resolve: (result: unknown) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    cleanup: () => void;
}

function normalizeMessage(message: string, fallback: string): string {
    const trimmed = message.trim();
    return trimmed || fallback;
}

/** One attached tab of the desktop app, implementing the same narrow pipe `HostedTab` uses for headless Chromium. */
export class DesktopTabPipe implements HostedTabPipe {
    readonly #stopped = new AbortController();
    readonly stopped = this.#stopped.signal;
    onEvent?: (method: string, params: Record<string, unknown>, sessionId?: string) => void;
    onSize?: (size: DesktopTabSize) => void;
    #closed = false;

    constructor(
        private readonly owner: DesktopTabs,
        readonly connection: DesktopTabsConnection,
        readonly attachmentId: string,
        private readonly onClose: () => void
    ) {}

    emitEvent(method: DesktopTabEvent, params: Record<string, unknown>): void {
        if (this.#closed) return;
        this.onEvent?.(method, params, this.attachmentId);
    }

    emitSize(size: DesktopTabSize): void {
        if (this.#closed) return;
        this.onSize?.(size);
    }

    async send(method: string, params: object = {}, _sessionId?: string): Promise<Record<string, unknown>> {
        if (this.#closed || this.#stopped.signal.aborted) throw unavailable('The browser tab closed');
        if (!ALLOWED_METHODS.has(method)) throw unavailable('The desktop browser does not support this action');
        const result = await this.owner.sendCommand(
            this.connection,
            this.attachmentId,
            method as DesktopTabMethod,
            params as Record<string, unknown>,
            this.#stopped.signal,
            this.owner.commandTimeoutMs
        );
        return result && typeof result === 'object' && !Array.isArray(result)
            ? (result as Record<string, unknown>)
            : {};
    }

    async optional(
        method: string,
        params: object,
        _sessionId: string,
        signal: AbortSignal
    ): Promise<Record<string, unknown>> {
        const ended = () => unavailable('The optional browser request ended');
        if (this.#closed || signal.aborted || this.#stopped.signal.aborted) throw ended();
        if (!ALLOWED_METHODS.has(method)) throw unavailable('The desktop browser does not support this action');
        const combined = AbortSignal.any([signal, this.#stopped.signal]);
        try {
            const result = await this.owner.sendCommand(
                this.connection,
                this.attachmentId,
                method as DesktopTabMethod,
                params as Record<string, unknown>,
                combined,
                this.owner.optionalTimeoutMs
            );
            return result && typeof result === 'object' && !Array.isArray(result)
                ? (result as Record<string, unknown>)
                : {};
        } catch (error) {
            if (signal.aborted) throw ended();
            throw error;
        }
    }

    async setViewport(
        viewport: BrowserViewport | null,
        autoSize: { width: number; height: number }
    ): Promise<DesktopTabSize> {
        if (this.#closed || this.#stopped.signal.aborted) throw unavailable('The browser tab closed');
        const result = await this.owner.sendViewport(
            this.connection,
            this.attachmentId,
            viewport,
            autoSize,
            this.#stopped.signal
        );
        const parsed = desktopTabSizeSchema.safeParse(result);
        if (!parsed.success) throw unavailable('The Clowdy app returned an invalid tab size');
        return parsed.data;
    }

    /** Ends the pipe from the daemon side (viewer closed, idle, revoked access, browser switched off) and detaches the tab. */
    close(): Promise<void> {
        if (this.#closed) return Promise.resolve();
        this.#closed = true;
        this.owner.detachAttachment(this.connection, this.attachmentId);
        this.#stopped.abort();
        this.onClose();
        return Promise.resolve();
    }

    /** Ends the pipe when the app reports `detached` or the socket drops; leaves no `detach` behind. */
    endFromApp(reason: CommandError): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#stopped.abort(reason);
        this.onClose();
    }
}

/**
 * Local WebSocket bridge to the Clowdy desktop app's browser tabs (`DESKTOP_TABS_PATH`).
 * One connection is active at a time; a newer connection replaces the previous one and ends its attachments.
 */
export class DesktopTabs {
    readonly platform: NodeJS.Platform;
    readonly requestTimeoutMs: number;
    readonly commandTimeoutMs: number;
    readonly optionalTimeoutMs: number;

    #connection?: DesktopTabsConnection;
    #helloReceived = false;
    #ready?: ReturnType<typeof Promise.withResolvers<void>>;
    #helloTimer?: ReturnType<typeof setTimeout>;
    #sequence = 0;
    #attaching = 0;
    #stopped = false;
    readonly #pending = new Map<number, PendingRequest>();
    readonly #attachments = new Map<string, DesktopTabPipe>();

    constructor(options: DesktopTabsOptions = {}) {
        this.platform = options.platform ?? process.platform;
        this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
        this.optionalTimeoutMs = options.optionalTimeoutMs ?? DEFAULT_OPTIONAL_TIMEOUT_MS;
    }

    get connected(): boolean {
        return this.#connection !== undefined && !this.#stopped;
    }

    get #idleState(): 'closed' | 'none' {
        return this.platform === 'darwin' || this.platform === 'win32' ? 'closed' : 'none';
    }

    #unavailableError(): CommandError {
        return this.#idleState === 'closed'
            ? unavailable('The Clowdy app is not running')
            : unavailable('Desktop browser tabs are unavailable on this device');
    }

    connect(connection: DesktopTabsConnection): void {
        if (this.#stopped) {
            connection.close(1001, 'Daemon stopping');
            return;
        }
        if (this.#connection) {
            const previous = this.#connection;
            this.#connection = undefined;
            this.#dropConnection(previous, unavailable('The Clowdy app disconnected'), true);
        }
        this.#connection = connection;
        this.#helloReceived = false;
        const ready = Promise.withResolvers<void>();
        ready.promise.catch(() => undefined);
        this.#ready = ready;
        this.#helloTimer = setTimeout(() => {
            if (this.#connection !== connection || this.#helloReceived) return;
            this.#connection = undefined;
            this.#dropConnection(connection, unavailable('The Clowdy app did not respond in time'), true);
        }, this.requestTimeoutMs).unref();
    }

    disconnect(connection: DesktopTabsConnection): void {
        if (this.#connection !== connection) return;
        this.#connection = undefined;
        this.#dropConnection(connection, unavailable('The Clowdy app disconnected'), false);
    }

    receive(connection: DesktopTabsConnection, message: DesktopTabsMessage): void {
        if (this.#connection !== connection) return;
        if (message.type === 'hello') {
            this.#helloReceived = true;
            clearTimeout(this.#helloTimer);
            this.#helloTimer = undefined;
            this.#ready?.resolve();
            return;
        }
        if (!this.#helloReceived) {
            this.#connection = undefined;
            this.#dropConnection(connection, unavailable('The Clowdy app disconnected'), true, 1008, 'Expected hello');
            return;
        }
        if (message.type === 'result') {
            const pending = this.#pending.get(message.id);
            if (!pending || pending.connection !== connection) return;
            this.#pending.delete(message.id);
            pending.cleanup();
            pending.resolve(message.result);
            return;
        }
        if (message.type === 'error') {
            const pending = this.#pending.get(message.id);
            if (!pending || pending.connection !== connection) return;
            this.#pending.delete(message.id);
            pending.cleanup();
            if (pending.kind === 'command' && message.refused) {
                pending.reject(new BrowserProtocolError(message.message));
            } else {
                pending.reject(
                    unavailable(normalizeMessage(message.message, 'The desktop browser couldn’t complete the action'))
                );
            }
            return;
        }
        const attachment = this.#attachments.get(message.attachmentId);
        if (!attachment || attachment.connection !== connection) return;
        if (message.type === 'event') {
            attachment.emitEvent(message.method, message.params);
        } else if (message.type === 'size') {
            attachment.emitSize(message.size);
        } else if (message.type === 'detached') {
            this.#attachments.delete(message.attachmentId);
            attachment.endFromApp(unavailable('The browser tab closed'));
        }
    }

    async list(spaceId: string, signal: AbortSignal): Promise<DeviceBrowserTabs> {
        signal.throwIfAborted();
        const connection = this.#connection;
        if (!connection || this.#stopped) {
            return deviceBrowserTabsSchema.parse({ state: this.#idleState });
        }
        const result = await this.#request(
            connection,
            id => ({ type: 'list', id, spaceId }),
            'request',
            signal,
            this.requestTimeoutMs
        );
        const parsed = tabListSchema.safeParse(result);
        if (!parsed.success) throw unavailable('The Clowdy app returned an invalid tab list');
        return deviceBrowserTabsSchema.parse({ state: 'open', tabs: parsed.data });
    }

    async open(spaceId: string, url: string, signal: AbortSignal): Promise<{ tabId: string }> {
        signal.throwIfAborted();
        const connection = this.#requireConnection();
        const result = await this.#request(
            connection,
            id => ({ type: 'open', id, spaceId, url }),
            'request',
            signal,
            this.requestTimeoutMs
        );
        const parsed = openedTabSchema.safeParse(result);
        if (!parsed.success) throw unavailable('The Clowdy app returned an invalid tab');
        return parsed.data;
    }

    async closeTab(spaceId: string, tabId: string, signal: AbortSignal): Promise<{ closed: boolean }> {
        signal.throwIfAborted();
        const connection = this.#requireConnection();
        const result = await this.#request(
            connection,
            id => ({ type: 'close', id, spaceId, tabId }),
            'request',
            signal,
            this.requestTimeoutMs
        );
        const parsed = closedTabSchema.safeParse(result);
        if (!parsed.success) throw unavailable('The Clowdy app returned an invalid response');
        return parsed.data;
    }

    async attach(
        spaceId: string,
        tabId: string,
        signal: AbortSignal,
        onClose: () => void
    ): Promise<{ tab: HostedTab; tabId: string }> {
        signal.throwIfAborted();
        const connection = this.#requireConnection();
        if (this.#attachments.size + this.#attaching >= DESKTOP_TABS_MAX_ATTACHMENTS) {
            throw unavailable('Too many browser tabs are open');
        }
        const attachmentId = randomUUID();
        this.#attaching++;
        let sent = false;
        try {
            const result = await this.#request(
                connection,
                id => {
                    sent = true;
                    return { type: 'attach', id, attachmentId, spaceId, tabId };
                },
                'request',
                signal,
                this.requestTimeoutMs
            );
            if (signal.aborted || this.#connection !== connection || this.#stopped) {
                throw unavailable('The browser preview has closed');
            }
            const parsed = desktopTabAttachedSchema.safeParse(result);
            if (!parsed.success) throw unavailable('The Clowdy app returned an invalid tab attachment');
            const info = parsed.data;
            const pipe = new DesktopTabPipe(this, connection, attachmentId, onClose);
            this.#attachments.set(attachmentId, pipe);
            const tab = new HostedTab(pipe, info.frameId, attachmentId, info.chromeMajor, {
                desktop: true,
                url: info.url,
                size: { width: info.width, height: info.height, viewport: info.viewport },
                setViewport: (viewport, autoSize) => pipe.setViewport(viewport, autoSize),
            });
            pipe.onSize = size => tab.updateSize(size);
            return { tab, tabId };
        } catch (error) {
            if (sent && !this.#attachments.has(attachmentId)) {
                this.#sendDetach(connection, attachmentId);
            }
            throw error;
        } finally {
            this.#attaching--;
        }
    }

    sendCommand(
        connection: DesktopTabsConnection,
        attachmentId: string,
        method: DesktopTabMethod,
        params: Record<string, unknown>,
        signal: AbortSignal,
        timeoutMs: number
    ): Promise<unknown> {
        return this.#request(
            connection,
            id => ({ type: 'command', id, attachmentId, method, params }),
            'command',
            signal,
            timeoutMs
        );
    }

    sendViewport(
        connection: DesktopTabsConnection,
        attachmentId: string,
        viewport: BrowserViewport | null,
        autoSize: { width: number; height: number },
        signal: AbortSignal
    ): Promise<unknown> {
        return this.#request(
            connection,
            id => ({ type: 'viewport', id, attachmentId, viewport, autoSize }),
            'request',
            signal,
            this.requestTimeoutMs
        );
    }

    detachAttachment(connection: DesktopTabsConnection, attachmentId: string): void {
        this.#attachments.delete(attachmentId);
        this.#sendDetach(connection, attachmentId);
    }

    stop(): void {
        this.#stopped = true;
        if (this.#connection) {
            const connection = this.#connection;
            this.#connection = undefined;
            this.#dropConnection(connection, unavailable('The Clowdy daemon stopped'), true, 1001, 'Daemon stopping');
        }
    }

    #requireConnection(): DesktopTabsConnection {
        if (!this.#connection || this.#stopped) throw this.#unavailableError();
        return this.#connection;
    }

    #serialize(request: DesktopTabsRequest): string {
        const text = JSON.stringify(request);
        if (Buffer.byteLength(text) > DESKTOP_TABS_MAX_REQUEST_BYTES) {
            throw invalid('Desktop tab request is too large');
        }
        return text;
    }

    #sendDetach(connection: DesktopTabsConnection, attachmentId: string): void {
        if (this.#connection !== connection || !this.#helloReceived) return;
        try {
            connection.send(this.#serialize({ type: 'detach', attachmentId }));
        } catch {
            // Connection already closed.
        }
    }

    async #waitReady(connection: DesktopTabsConnection, signal: AbortSignal, timeoutMs: number): Promise<void> {
        if (this.#connection !== connection) throw unavailable('The Clowdy app disconnected');
        if (this.#helloReceived) return;
        const ready = this.#ready?.promise;
        if (!ready) throw unavailable('The Clowdy app disconnected');
        await new Promise<void>((resolve, reject) => {
            const cleanup = () => {
                clearTimeout(timer);
                signal.removeEventListener('abort', onAbort);
            };
            const onAbort = () => {
                cleanup();
                reject(
                    signal.reason instanceof Error ? signal.reason : unavailable('The desktop browser request ended')
                );
            };
            const timer = setTimeout(() => {
                cleanup();
                reject(unavailable('The Clowdy app did not respond in time'));
            }, timeoutMs).unref();
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) {
                onAbort();
                return;
            }
            ready.then(
                () => {
                    cleanup();
                    resolve();
                },
                (error: unknown) => {
                    cleanup();
                    reject(error);
                }
            );
        });
        if (this.#connection !== connection) throw unavailable('The Clowdy app disconnected');
    }

    async #request(
        connection: DesktopTabsConnection,
        build: (id: number) => DesktopTabsRequest,
        kind: 'request' | 'command',
        signal: AbortSignal,
        timeoutMs: number
    ): Promise<unknown> {
        await this.#waitReady(connection, signal, timeoutMs);
        if (signal.aborted) {
            throw signal.reason instanceof Error ? signal.reason : unavailable('The desktop browser request ended');
        }
        if (this.#connection !== connection || this.#stopped) {
            throw unavailable('The Clowdy app disconnected');
        }
        const id = ++this.#sequence;
        const text = this.#serialize(build(id));
        return new Promise<unknown>((resolve, reject) => {
            const cleanup = () => {
                clearTimeout(timer);
                signal.removeEventListener('abort', onAbort);
            };
            const fail = (error: Error) => {
                if (!this.#pending.delete(id)) return;
                cleanup();
                reject(error);
            };
            const onAbort = () =>
                fail(signal.reason instanceof Error ? signal.reason : unavailable('The desktop browser request ended'));
            const timer = setTimeout(
                () => fail(unavailable('The Clowdy app did not respond in time')),
                timeoutMs
            ).unref();
            this.#pending.set(id, { connection, kind, resolve, reject, timer, cleanup });
            signal.addEventListener('abort', onAbort, { once: true });
            try {
                connection.send(text);
            } catch (error) {
                fail(error instanceof Error ? error : unavailable('The Clowdy app disconnected'));
            }
            if (signal.aborted) onAbort();
        });
    }

    #dropConnection(
        connection: DesktopTabsConnection,
        reason: CommandError,
        closeSocket: boolean,
        code = 1001,
        closeReason = 'Desktop tabs connection replaced'
    ): void {
        clearTimeout(this.#helloTimer);
        this.#helloTimer = undefined;
        this.#helloReceived = false;
        this.#ready?.reject(reason);
        this.#ready = undefined;
        for (const [id, pending] of this.#pending) {
            if (pending.connection !== connection) continue;
            this.#pending.delete(id);
            pending.cleanup();
            pending.reject(reason);
        }
        for (const [attachmentId, attachment] of this.#attachments) {
            if (attachment.connection !== connection) continue;
            this.#attachments.delete(attachmentId);
            attachment.endFromApp(reason);
        }
        if (closeSocket) {
            try {
                connection.close(code, closeReason);
            } catch {
                // Socket already closed.
            }
        }
    }
}
