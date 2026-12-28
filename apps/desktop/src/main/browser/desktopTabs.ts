import {
    BROWSER_DISABLED_MESSAGE,
    DESKTOP_TAB_EVENTS,
    DESKTOP_TAB_METHODS,
    DESKTOP_TABS_MAX_ATTACHMENTS,
    DESKTOP_TABS_MAX_MESSAGE_BYTES,
    DESKTOP_TABS_MAX_REQUEST_BYTES,
    DESKTOP_TABS_MAX_TABS,
    DESKTOP_TABS_PATH,
    DESKTOP_TABS_SUBPROTOCOL,
    DESKTOP_TABS_VERSION,
    desktopTabsRequestSchema,
    terminalTokenProtocol,
} from '@clowdy/protocol';

import { browserUrl } from './browserAddressPolicy';
import { VIEWER_ANSWERS_MS } from './browserClose';

import type {
    DesktopTab,
    DesktopTabAttached,
    DesktopTabEvent,
    DesktopTabMethod,
    DesktopTabSize,
    DesktopTabsMessage,
    DesktopTabsRequest,
} from '@clowdy/protocol';
import type { WebContents } from 'electron';
import type { BrowserViewport } from '../../shared/browserDevices';
import type { DaemonAddress } from '../remote/connection';
import type { TabDebugger, TabDebuggerHold } from './tabDebugger';

const ALLOWED_METHODS = new Set<string>(DESKTOP_TAB_METHODS);
const ALLOWED_EVENTS = new Set<string>(DESKTOP_TAB_EVENTS);
const MAX_ERROR_BYTES = 2048;
export interface DesktopTabHandle {
    readonly id: string;
    readonly contents: WebContents;
    readonly debugger: TabDebugger;
    readonly url: string;
}

export interface DesktopTabsTarget {
    desktopTabs(space: string): DesktopTab[];
    openDesktopTab(space: string, url: string): { tabId: string };
    closeDesktopTab(space: string, id: string): Promise<boolean>;
    desktopTab(space: string, id: string): DesktopTabHandle | undefined;
    desktopTabSize(id: string): DesktopTabSize;
    holdRemoteViewer(id: string, holderId: string, autoSize?: { width: number; height: number }): void;
    releaseRemoteViewer(id: string, holderId: string): void;
    setDesktopViewport(
        id: string,
        viewport: BrowserViewport | null,
        autoSize: { width: number; height: number },
        holderId: string
    ): DesktopTabSize;
    agentInputScale(id: string): number;
    reportUserInput(id: string): void;
    isTabOnShow(id: string): boolean;
    isTabControlled(id: string): boolean;
    showsSpace?(space: string): boolean;
    onTabLayout(listener: (id: string, hostChanged: boolean) => void): () => void;
    blocksRemoteRequest?(contentsId: number, url: string): boolean;
}

export interface DesktopTabsDeps {
    /** Returns the local device's BrowserViews instances (never routed remote browsers). */
    views: () => Promise<readonly DesktopTabsTarget[]> | readonly DesktopTabsTarget[];
    /** Whether the local browser is currently enabled and available to serve tabs. */
    enabled?: () => boolean;
    chromeMajor?: string;
    now?: () => number;
}

/** True for web addresses that can be listed and attached remotely (credential-free http/https). */
export function isAttachableWebUrl(address: string): boolean {
    if (!address || address.length > 2048) return false;
    const parsed = URL.parse(address);
    return (
        !!parsed &&
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        Boolean(parsed.hostname) &&
        !parsed.username &&
        !parsed.password
    );
}

/** True for deliberate viewer input that takes over an agent-controlled tab; passive pointer moves return false. */
export function isDeliberateViewerInput(method: DesktopTabMethod, params: Record<string, unknown>): boolean {
    switch (method) {
        case 'Input.dispatchMouseEvent':
            return (
                params.type === 'mousePressed' ||
                params.type === 'mouseWheel' ||
                (params.type === 'mouseMoved' && typeof params.buttons === 'number' && params.buttons > 0)
            );
        case 'Input.dispatchKeyEvent':
        case 'Input.insertText':
        case 'Page.navigate':
        case 'Page.navigateToHistoryEntry':
        case 'Page.reload':
            return true;
        default:
            return false;
    }
}

/** Scales viewer CSS-pixel mouse coordinates to view pixels when the page is shrunk to fit its container. */
export function scaleViewerMouseParams(params: Record<string, unknown>, scale: number): Record<string, unknown> {
    if (!Number.isFinite(scale) || scale <= 0 || scale === 1) return params;
    if (typeof params.x !== 'number' || typeof params.y !== 'number') return params;
    return { ...params, x: params.x * scale, y: params.y * scale };
}

/** Normalizes screencast frame metadata back into unscaled page CSS pixels when the view is scaled down. */
export function normalizeScreencastFrame(
    params: Record<string, unknown>,
    size: Pick<DesktopTabSize, 'width' | 'height'>,
    scale: number
): Record<string, unknown> {
    if (!Number.isFinite(scale) || scale <= 0 || scale === 1) return params;
    const metadata = params.metadata as Record<string, unknown> | undefined;
    if (!metadata || typeof metadata !== 'object') return params;
    const width = metadata.deviceWidth;
    const height = metadata.deviceHeight;
    if (typeof width !== 'number' || typeof height !== 'number') return params;

    let nextWidth = width;
    let nextHeight = height;
    let nextPageScale = metadata.pageScaleFactor;
    let changed = false;

    const scaledWidth = size.width * scale;
    const scaledHeight = size.height * scale;
    if (
        (Math.abs(width - size.width) > 1 || Math.abs(height - size.height) > 1) &&
        Math.abs(width - scaledWidth) <= 2 &&
        Math.abs(height - scaledHeight) <= 2
    ) {
        nextWidth = size.width;
        nextHeight = size.height;
        changed = true;
    }

    if (
        typeof nextPageScale === 'number' &&
        nextPageScale > 0 &&
        Math.abs(nextPageScale - scale) <= 0.02 &&
        Math.abs(nextWidth - size.width) <= 1 &&
        Math.abs(nextHeight - size.height) <= 1
    ) {
        nextPageScale = nextPageScale / scale;
        changed = true;
    }

    if (!changed) return params;
    return {
        ...params,
        metadata: {
            ...metadata,
            deviceWidth: nextWidth,
            deviceHeight: nextHeight,
            ...(nextPageScale !== undefined && { pageScaleFactor: nextPageScale }),
        },
    };
}

function sameSize(a: DesktopTabSize, b: DesktopTabSize): boolean {
    if (a.width !== b.width || a.height !== b.height) return false;
    if (a.viewport === b.viewport) return true;
    if (!a.viewport || !b.viewport) return false;
    return (
        a.viewport.width === b.viewport.width &&
        a.viewport.height === b.viewport.height &&
        a.viewport.deviceScaleFactor === b.viewport.deviceScaleFactor &&
        a.viewport.mobile === b.viewport.mobile &&
        a.viewport.device === b.viewport.device
    );
}

function mergeScreencastParams(list: ReadonlyArray<Record<string, unknown>>): Record<string, unknown> {
    const first = list[0] ?? {};
    let maxWidth: number | undefined;
    let maxHeight: number | undefined;
    let quality: number | undefined;
    let everyNthFrame: number | undefined;
    for (const item of list) {
        if (typeof item.maxWidth === 'number') maxWidth = Math.max(maxWidth ?? 0, item.maxWidth);
        if (typeof item.maxHeight === 'number') maxHeight = Math.max(maxHeight ?? 0, item.maxHeight);
        if (typeof item.quality === 'number') quality = Math.max(quality ?? 0, item.quality);
        if (typeof item.everyNthFrame === 'number')
            everyNthFrame =
                everyNthFrame === undefined ? item.everyNthFrame : Math.min(everyNthFrame, item.everyNthFrame);
    }
    return {
        ...first,
        ...(maxWidth !== undefined && { maxWidth }),
        ...(maxHeight !== undefined && { maxHeight }),
        ...(quality !== undefined && { quality }),
        ...(everyNthFrame !== undefined && { everyNthFrame }),
    };
}

function requestIdOf(value: unknown): number | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    if (record.type === 'detach') return undefined;
    return typeof record.id === 'number' &&
        Number.isSafeInteger(record.id) &&
        record.id >= 1 &&
        record.id <= Number.MAX_SAFE_INTEGER
        ? record.id
        : undefined;
}

interface Attachment {
    readonly id: string;
    readonly tab: SharedTab;
    hold: TabDebuggerHold | undefined;
    screencast: Record<string, unknown> | null;
    lastSentSize: DesktopTabSize;
    updatingViewport: boolean;
    detached: boolean;
}

interface SharedTab {
    readonly key: string;
    readonly target: DesktopTabsTarget;
    readonly tabId: string;
    readonly contents: WebContents;
    readonly debugger: TabDebugger;
    readonly attachments: Map<string, Attachment>;
    readonly pendingAcks: Set<number>;
    screencastActive: boolean;
    restartingScreencast: boolean;
    suspended: boolean;
    lastDeliberateInputAt: number;
    cleanup: () => void;
}

/**
 * Serves the desktop app's own local Browser tabs to the local daemon over `DESKTOP_TABS_PATH`.
 * Follows the same daemon discovery, authentication and reconnection lifecycle as `BrowserControl`.
 */
export class DesktopTabs {
    #socket?: WebSocket;
    #identity = '';
    readonly #attachments = new Map<string, Attachment>();
    /** Attachments still being made, each with what lets go of its tab: the daemon can give up before the page answers. */
    readonly #attaching = new Map<string, () => void>();
    readonly #tabs = new Map<string, SharedTab>();
    readonly #chromeMajor: string;
    readonly #now: () => number;

    constructor(private readonly deps: DesktopTabsDeps) {
        const major = deps.chromeMajor ?? (process.versions.chrome ?? '130').split('.')[0] ?? '130';
        this.#chromeMajor = /^\d{1,4}$/.test(major) ? major : '130';
        this.#now = deps.now ?? (() => Date.now());
    }

    setDaemon(address: DaemonAddress | undefined): void {
        const identity = address ? `${address.url}\0${address.token}` : '';
        if (identity === this.#identity && this.#socket && this.#socket.readyState < WebSocket.CLOSING) return;
        this.close();
        if (!address) return;
        this.#identity = identity;
        const url = new URL(DESKTOP_TABS_PATH, address.url);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        const socket = new WebSocket(url, [DESKTOP_TABS_SUBPROTOCOL, terminalTokenProtocol(address.token)]);
        this.#socket = socket;

        socket.addEventListener('open', () => {
            if (socket !== this.#socket) return;
            this.#send(socket, { type: 'hello', version: DESKTOP_TABS_VERSION });
        });

        socket.addEventListener('message', event => {
            if (socket !== this.#socket || typeof event.data !== 'string') return;
            if (event.data.length > DESKTOP_TABS_MAX_REQUEST_BYTES) {
                socket.close();
                return;
            }
            let raw: unknown;
            try {
                raw = JSON.parse(event.data);
            } catch {
                socket.close();
                return;
            }
            const parsed = desktopTabsRequestSchema.safeParse(raw);
            if (!parsed.success) {
                const id = requestIdOf(raw);
                if (id !== undefined) this.#sendError(socket, id, 'Invalid browser tab request');
                else socket.close();
                return;
            }
            if (parsed.data.type === 'detach') {
                this.#detachAttachment(parsed.data.attachmentId, false);
                return;
            }
            void this.#handle(socket, parsed.data);
        });

        socket.addEventListener('close', () => {
            if (this.#socket === socket) this.close();
        });
        socket.addEventListener('error', () => {
            if (this.#socket === socket) this.close();
        });
    }

    close(): void {
        const socket = this.#socket;
        this.#socket = undefined;
        this.#identity = '';
        this.#detachEverything(false);
        socket?.close();
    }

    #send(socket: WebSocket | undefined, message: DesktopTabsMessage): boolean {
        if (!socket || socket !== this.#socket || socket.readyState !== WebSocket.OPEN) return false;
        const payload = JSON.stringify(message);
        if (Buffer.byteLength(payload, 'utf8') > DESKTOP_TABS_MAX_MESSAGE_BYTES) return false;
        socket.send(payload);
        return true;
    }

    #sendResult(socket: WebSocket, id: number, result: unknown): void {
        if (!this.#send(socket, { type: 'result', id, result })) {
            this.#sendError(socket, id, 'Browser tab response exceeded maximum message size');
        }
    }

    #sendError(socket: WebSocket, id: number, message: string, refused?: boolean): void {
        this.#send(socket, {
            type: 'error',
            id,
            message: message.slice(0, MAX_ERROR_BYTES),
            ...(refused ? { refused: true } : {}),
        });
    }

    async #handle(socket: WebSocket, request: Exclude<DesktopTabsRequest, { type: 'detach' }>): Promise<void> {
        const { id } = request;
        try {
            if (this.deps.enabled && !this.deps.enabled()) {
                this.#detachEverything(true);
                this.#sendError(socket, id, BROWSER_DISABLED_MESSAGE);
                return;
            }
            switch (request.type) {
                case 'list': {
                    const targets = await this.deps.views();
                    const seen = new Set<string>();
                    const tabs: DesktopTab[] = [];
                    for (const target of targets) {
                        for (const tab of target.desktopTabs(request.spaceId)) {
                            if (seen.has(tab.tabId)) continue;
                            seen.add(tab.tabId);
                            tabs.push(tab);
                            if (tabs.length >= DESKTOP_TABS_MAX_TABS) break;
                        }
                        if (tabs.length >= DESKTOP_TABS_MAX_TABS) break;
                    }
                    this.#sendResult(socket, id, tabs);
                    return;
                }
                case 'open': {
                    const targets = await this.deps.views();
                    const target =
                        targets.find(candidate => candidate.showsSpace?.(request.spaceId)) ??
                        targets.find(candidate => candidate.desktopTabs(request.spaceId).length > 0) ??
                        targets[0];
                    if (!target) {
                        this.#sendError(socket, id, 'Browser window is unavailable');
                        return;
                    }
                    const opened = target.openDesktopTab(request.spaceId, request.url);
                    this.#sendResult(socket, id, opened);
                    return;
                }
                case 'close': {
                    const found = await this.#findTab(request.spaceId, request.tabId);
                    if (!found) {
                        this.#sendError(socket, id, 'Browser tab is unavailable');
                        return;
                    }
                    const { target, handle } = found;
                    const shared = this.#findSharedTab(target, request.tabId);
                    if (shared) await this.#suspendSharedTab(shared);
                    let closed: boolean;
                    try {
                        closed = await target.closeDesktopTab(request.spaceId, request.tabId);
                    } catch (error) {
                        if (shared && !handle.contents.isDestroyed()) await this.#resumeSharedTab(shared);
                        throw error;
                    }
                    if (!closed && shared && !handle.contents.isDestroyed()) await this.#resumeSharedTab(shared);
                    this.#sendResult(socket, id, { closed });
                    return;
                }
                case 'attach': {
                    const attached = await this.#attach(socket, request);
                    this.#sendResult(socket, id, attached);
                    return;
                }
                case 'viewport': {
                    const attachment = this.#attachments.get(request.attachmentId);
                    if (!attachment || attachment.detached) {
                        this.#sendError(socket, id, 'Browser tab is not attached');
                        return;
                    }
                    attachment.updatingViewport = true;
                    let size: DesktopTabSize;
                    try {
                        size = attachment.tab.target.setDesktopViewport(
                            attachment.tab.tabId,
                            request.viewport,
                            request.autoSize,
                            attachment.id
                        );
                        attachment.lastSentSize = size;
                    } finally {
                        attachment.updatingViewport = false;
                    }
                    this.#sendResult(socket, id, size);
                    return;
                }
                case 'command': {
                    const outcome = await this.#command(request);
                    if ('message' in outcome) this.#sendError(socket, id, outcome.message, outcome.refused);
                    else this.#sendResult(socket, id, outcome.result);
                    return;
                }
            }
        } catch (error) {
            this.#sendError(socket, id, error instanceof Error ? error.message : 'Browser tab request failed');
        }
    }

    async #findTab(
        spaceId: string,
        tabId: string
    ): Promise<{ target: DesktopTabsTarget; handle: DesktopTabHandle } | undefined> {
        const targets = await this.deps.views();
        for (const target of targets) {
            const handle = target.desktopTab(spaceId, tabId);
            if (handle) return { target, handle };
        }
        return undefined;
    }

    #findSharedTab(target: DesktopTabsTarget, tabId: string): SharedTab | undefined {
        for (const shared of this.#tabs.values()) if (shared.target === target && shared.tabId === tabId) return shared;
        return undefined;
    }

    async #attach(
        socket: WebSocket,
        request: Extract<DesktopTabsRequest, { type: 'attach' }>
    ): Promise<DesktopTabAttached> {
        const { attachmentId } = request;
        if (this.#attachments.size + this.#attaching.size >= DESKTOP_TABS_MAX_ATTACHMENTS)
            throw new Error('Too many attached browser tabs');
        if (this.#attachments.has(attachmentId) || this.#attaching.has(attachmentId))
            throw new Error('Browser tab attachment already exists');
        this.#attaching.set(attachmentId, () => undefined);
        try {
            return await this.#attachTab(socket, request);
        } finally {
            this.#attaching.delete(attachmentId);
        }
    }

    async #attachTab(
        socket: WebSocket,
        request: Extract<DesktopTabsRequest, { type: 'attach' }>
    ): Promise<DesktopTabAttached> {
        const found = await this.#findTab(request.spaceId, request.tabId);
        if (!this.#attaching.has(request.attachmentId)) throw new Error('Browser tab attachment was cancelled');
        if (!found) throw new Error('Browser tab is unavailable');
        const { target, handle } = found;
        if (!isAttachableWebUrl(handle.url)) throw new Error('Only web pages can be attached');

        const hold = handle.debugger.acquire('viewer');
        target.holdRemoteViewer(request.tabId, request.attachmentId);
        const release = () => {
            target.releaseRemoteViewer(request.tabId, request.attachmentId);
            hold.release();
        };
        this.#attaching.set(request.attachmentId, release);

        let frameId: string | undefined;
        try {
            await handle.contents.debugger.sendCommand('Page.enable');
            const tree = (await handle.contents.debugger.sendCommand('Page.getFrameTree')) as {
                frameTree?: { frame?: { id?: unknown } };
            };
            frameId = typeof tree?.frameTree?.frame?.id === 'string' ? tree.frameTree.frame.id : undefined;
            if (!frameId) throw new Error('Browser tab main frame is unavailable');
            if (
                socket !== this.#socket ||
                !this.#attaching.has(request.attachmentId) ||
                handle.contents.isDestroyed() ||
                hold.released
            )
                throw new Error('Browser tab attachment was cancelled');
        } catch (error) {
            release();
            throw error;
        }

        const shared = this.#ensureSharedTab(target, handle);
        const size = target.desktopTabSize(request.tabId);
        const attachment: Attachment = {
            id: request.attachmentId,
            tab: shared,
            hold,
            screencast: null,
            lastSentSize: size,
            updatingViewport: false,
            detached: false,
        };
        shared.attachments.set(attachment.id, attachment);
        this.#attachments.set(attachment.id, attachment);

        const url = (handle.contents.getURL() || handle.url).slice(0, 8192);
        return {
            ...size,
            frameId,
            url,
            chromeMajor: this.#chromeMajor,
        };
    }

    #ensureSharedTab(target: DesktopTabsTarget, handle: DesktopTabHandle): SharedTab {
        const existing = this.#findSharedTab(target, handle.id);
        if (existing) return existing;
        const key = `${handle.contents.id}:${handle.id}`;
        const shared: SharedTab = {
            key,
            target,
            tabId: handle.id,
            contents: handle.contents,
            debugger: handle.debugger,
            attachments: new Map(),
            pendingAcks: new Set(),
            screencastActive: false,
            restartingScreencast: false,
            suspended: false,
            lastDeliberateInputAt: Number.NEGATIVE_INFINITY,
            cleanup: () => undefined,
        };

        const onMessage = (_event: unknown, method: string, rawParams: unknown, sessionId?: string) => {
            if (sessionId || !ALLOWED_EVENTS.has(method)) return;
            const eventMethod = method as DesktopTabEvent;
            const params =
                rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
                    ? (rawParams as Record<string, unknown>)
                    : {};
            if (eventMethod === 'Page.screencastFrame') {
                this.#forwardScreencastFrame(shared, params);
                return;
            }
            if (eventMethod === 'Page.javascriptDialogOpening') {
                const hasAgent = shared.debugger.hasHolder('agent') || shared.target.isTabControlled(shared.tabId);
                const onShow = shared.target.isTabOnShow(shared.tabId);
                const recentViewerInput = this.#now() - shared.lastDeliberateInputAt <= VIEWER_ANSWERS_MS;
                if (hasAgent || (onShow && !recentViewerInput)) return;
            }
            for (const attachment of shared.attachments.values()) {
                if (attachment.detached) continue;
                this.#send(this.#socket, {
                    type: 'event',
                    attachmentId: attachment.id,
                    method: eventMethod,
                    params,
                });
            }
        };

        const detachAll = () => this.#detachSharedTab(shared, true);
        const onStartNav = (_event: unknown, url: string, inPlace: boolean, mainFrame: boolean) => {
            if (mainFrame && !inPlace && url && !isAttachableWebUrl(url) && !url.startsWith('about:')) detachAll();
        };
        const onDidNav = (_event: unknown, url: string) => {
            if (url && !isAttachableWebUrl(url)) detachAll();
        };

        handle.contents.debugger.on('message', onMessage);
        handle.contents.once('destroyed', detachAll);
        handle.contents.on('render-process-gone', detachAll);
        handle.contents.on('did-start-navigation', onStartNav);
        handle.contents.on('did-navigate', onDidNav);
        const offDetach = handle.debugger.onDetach(() => {
            if (!shared.suspended) detachAll();
        });
        const offLayout = target.onTabLayout((id, hostChanged) => {
            if (id !== shared.tabId || shared.suspended) return;
            this.#handleLayoutChange(shared, hostChanged);
        });

        shared.cleanup = () => {
            if (!handle.contents.isDestroyed()) {
                handle.contents.debugger.off('message', onMessage);
                handle.contents.off('destroyed', detachAll);
                handle.contents.off('render-process-gone', detachAll);
                handle.contents.off('did-start-navigation', onStartNav);
                handle.contents.off('did-navigate', onDidNav);
            }
            offDetach();
            offLayout();
        };

        this.#tabs.set(key, shared);
        return shared;
    }

    #forwardScreencastFrame(shared: SharedTab, rawParams: Record<string, unknown>): void {
        const streaming = [...shared.attachments.values()].filter(item => !item.detached && item.screencast !== null);
        const frameSessionId = typeof rawParams.sessionId === 'number' ? rawParams.sessionId : undefined;
        if (streaming.length === 0) {
            if (
                frameSessionId !== undefined &&
                !shared.contents.isDestroyed() &&
                shared.contents.debugger.isAttached()
            ) {
                void shared.contents.debugger
                    .sendCommand('Page.screencastFrameAck', { sessionId: frameSessionId })
                    .catch(() => undefined);
            }
            if (shared.screencastActive) void this.#stopScreencast(shared);
            return;
        }
        let params = rawParams;
        try {
            const size = shared.target.desktopTabSize(shared.tabId);
            const scale = shared.target.agentInputScale(shared.tabId);
            params = normalizeScreencastFrame(rawParams, size, scale);
        } catch {
            // Keep raw params if size cannot be read.
        }
        if (frameSessionId !== undefined) {
            shared.pendingAcks.add(frameSessionId);
            if (shared.pendingAcks.size > 64) shared.pendingAcks.delete(shared.pendingAcks.values().next().value!);
        }
        let sent = false;
        for (const attachment of streaming) {
            if (
                this.#send(this.#socket, {
                    type: 'event',
                    attachmentId: attachment.id,
                    method: 'Page.screencastFrame',
                    params,
                })
            )
                sent = true;
        }
        if (!sent && frameSessionId !== undefined) {
            shared.pendingAcks.delete(frameSessionId);
            if (!shared.contents.isDestroyed() && shared.contents.debugger.isAttached()) {
                void shared.contents.debugger
                    .sendCommand('Page.screencastFrameAck', { sessionId: frameSessionId })
                    .catch(() => undefined);
            }
        }
    }

    #handleLayoutChange(shared: SharedTab, hostChanged: boolean): void {
        if (shared.contents.isDestroyed()) return;
        let size: DesktopTabSize;
        try {
            size = shared.target.desktopTabSize(shared.tabId);
        } catch {
            return;
        }
        for (const attachment of shared.attachments.values()) {
            if (attachment.detached || attachment.updatingViewport) continue;
            if (!sameSize(attachment.lastSentSize, size)) {
                attachment.lastSentSize = size;
                this.#send(this.#socket, { type: 'size', attachmentId: attachment.id, size });
            }
        }
        if (hostChanged && this.#activeScreencastParams(shared)) {
            void this.#restartScreencast(shared);
        }
    }

    #activeScreencastParams(shared: SharedTab): Record<string, unknown> | undefined {
        const list: Record<string, unknown>[] = [];
        for (const attachment of shared.attachments.values())
            if (!attachment.detached && attachment.screencast !== null) list.push(attachment.screencast);
        return list.length > 0 ? mergeScreencastParams(list) : undefined;
    }

    async #restartScreencast(shared: SharedTab): Promise<void> {
        if (shared.restartingScreencast || shared.suspended) return;
        shared.restartingScreencast = true;
        try {
            // Let a reparented WebContentsView finish attaching to its new window before restarting capture.
            await new Promise<void>(resolve => setImmediate(resolve));
            if (shared.suspended || shared.contents.isDestroyed() || !shared.contents.debugger.isAttached()) return;
            const params = this.#activeScreencastParams(shared);
            if (!params) return;
            await shared.contents.debugger.sendCommand('Page.stopScreencast', {}).catch(() => undefined);
            if (shared.suspended || shared.contents.isDestroyed() || !shared.contents.debugger.isAttached()) return;
            const current = this.#activeScreencastParams(shared);
            if (!current) return;
            await shared.contents.debugger.sendCommand('Page.startScreencast', current).catch(() => undefined);
            shared.screencastActive = true;
        } finally {
            shared.restartingScreencast = false;
        }
    }

    async #stopScreencast(shared: SharedTab): Promise<void> {
        shared.screencastActive = false;
        shared.pendingAcks.clear();
        if (!shared.contents.isDestroyed() && shared.contents.debugger.isAttached()) {
            await shared.contents.debugger.sendCommand('Page.stopScreencast', {}).catch(() => undefined);
        }
    }

    async #suspendSharedTab(shared: SharedTab): Promise<void> {
        shared.suspended = true;
        if (shared.screencastActive) await this.#stopScreencast(shared);
        for (const attachment of shared.attachments.values()) {
            attachment.hold?.release();
            attachment.hold = undefined;
        }
    }

    async #resumeSharedTab(shared: SharedTab): Promise<void> {
        if (!shared.suspended) return;
        shared.suspended = false;
        if (shared.contents.isDestroyed()) {
            this.#detachSharedTab(shared, true);
            return;
        }
        try {
            for (const attachment of shared.attachments.values()) {
                if (attachment.detached) continue;
                attachment.hold = shared.debugger.acquire('viewer');
            }
            if (shared.attachments.size > 0) {
                await shared.contents.debugger.sendCommand('Page.enable');
                const params = this.#activeScreencastParams(shared);
                if (params) {
                    await shared.contents.debugger.sendCommand('Page.startScreencast', params);
                    shared.screencastActive = true;
                }
            }
        } catch {
            this.#detachSharedTab(shared, true);
        }
    }

    async #command(
        request: Extract<DesktopTabsRequest, { type: 'command' }>
    ): Promise<{ result: unknown } | { message: string; refused?: boolean }> {
        const attachment = this.#attachments.get(request.attachmentId);
        if (!attachment || attachment.detached) return { message: 'Browser tab is not attached' };
        if (!ALLOWED_METHODS.has(request.method)) return { message: 'Browser command is not allowed', refused: true };
        const { tab } = attachment;
        if (tab.suspended) return { message: 'Browser tab is closing', refused: true };
        if (tab.contents.isDestroyed() || !tab.contents.debugger.isAttached())
            return { message: 'Browser tab is unavailable' };

        let params: Record<string, unknown> = request.params;
        if (request.method === 'Page.navigate') {
            const rawUrl = typeof params.url === 'string' ? params.url : '';
            const allowed = browserUrl(rawUrl);
            if (!allowed || tab.target.blocksRemoteRequest?.(tab.contents.id, allowed))
                return { message: 'Invalid browser address', refused: true };
            params = { ...params, url: allowed };
        }

        if (isDeliberateViewerInput(request.method, params)) {
            tab.lastDeliberateInputAt = this.#now();
            tab.target.reportUserInput(tab.tabId);
        }

        if (request.method === 'Input.dispatchMouseEvent') {
            params = scaleViewerMouseParams(params, tab.target.agentInputScale(tab.tabId));
        }

        if (request.method === 'Page.startScreencast') {
            attachment.screencast = params;
            const merged = this.#activeScreencastParams(tab) ?? params;
            try {
                if (tab.screencastActive)
                    await tab.contents.debugger.sendCommand('Page.stopScreencast', {}).catch(() => undefined);
                const result = await tab.contents.debugger.sendCommand('Page.startScreencast', merged);
                tab.screencastActive = true;
                return { result: result ?? {} };
            } catch (error) {
                return this.#commandError(attachment, error);
            }
        }

        if (request.method === 'Page.stopScreencast') {
            attachment.screencast = null;
            if (this.#activeScreencastParams(tab)) return { result: {} };
            tab.screencastActive = false;
            tab.pendingAcks.clear();
            try {
                const result = await tab.contents.debugger.sendCommand('Page.stopScreencast', {});
                return { result: result ?? {} };
            } catch (error) {
                return this.#commandError(attachment, error);
            }
        }

        if (request.method === 'Page.screencastFrameAck') {
            const frameSessionId = typeof params.sessionId === 'number' ? params.sessionId : undefined;
            if (frameSessionId !== undefined && tab.attachments.size > 1) {
                if (!tab.pendingAcks.delete(frameSessionId)) return { result: {} };
            } else if (frameSessionId !== undefined) {
                tab.pendingAcks.delete(frameSessionId);
            }
        }

        try {
            const result = await tab.contents.debugger.sendCommand(request.method, params);
            return { result: result ?? {} };
        } catch (error) {
            return this.#commandError(attachment, error);
        }
    }

    #commandError(attachment: Attachment, error: unknown): { message: string; refused?: boolean } {
        const message = error instanceof Error ? error.message : 'Browser command failed';
        const alive =
            !attachment.detached &&
            !attachment.tab.contents.isDestroyed() &&
            attachment.tab.contents.debugger.isAttached();
        return alive ? { message, refused: true } : { message };
    }

    #detachSharedTab(shared: SharedTab, notify: boolean): void {
        for (const id of [...shared.attachments.keys()]) this.#detachAttachment(id, notify);
    }

    #detachEverything(notify: boolean): void {
        for (const id of [...this.#attaching.keys(), ...this.#attachments.keys()]) this.#detachAttachment(id, notify);
    }

    #detachAttachment(attachmentId: string, notify: boolean): void {
        const release = this.#attaching.get(attachmentId);
        if (release) {
            this.#attaching.delete(attachmentId);
            release();
            return;
        }
        const attachment = this.#attachments.get(attachmentId);
        if (!attachment || attachment.detached) return;
        attachment.detached = true;
        attachment.screencast = null;
        this.#attachments.delete(attachmentId);
        const { tab } = attachment;
        tab.attachments.delete(attachmentId);
        if (tab.screencastActive && !this.#activeScreencastParams(tab)) {
            void this.#stopScreencast(tab);
        }
        attachment.hold?.release();
        attachment.hold = undefined;
        tab.target.releaseRemoteViewer(tab.tabId, attachmentId);
        if (tab.attachments.size === 0) {
            tab.cleanup();
            this.#tabs.delete(tab.key);
        }
        if (notify) this.#send(this.#socket, { type: 'detached', attachmentId });
    }
}
