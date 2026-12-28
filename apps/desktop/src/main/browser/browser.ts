import { randomUUID } from 'node:crypto';
import * as m from '@clowdy/i18n/messages';
import { BROWSER_ERROR, DESKTOP_TABS_MAX_TABS } from '@clowdy/protocol';
import {
    BaseWindow,
    clipboard,
    dialog,
    Menu,
    nativeTheme,
    screen,
    shell,
    systemPreferences,
    View,
    WebContentsView,
    webContents,
} from 'electron';

import { IPC_CHANNELS } from '../../shared/bridge';
import { localFileUrl } from '../../shared/browser';
import { fitViewport } from '../../shared/browserDevices';
import { setAnnotationSurfacePageVisible } from './annotationSurface';
import { browserUrl, browserUserUrl } from './browserAddressPolicy';
import { BrowserAnnotationController } from './browserAnnotationController';
import { closeBrowserContents, refuseAgentBeforeUnload, VIEWER_ANSWERS_MS } from './browserClose';
import { controlledPages, registerControlledPage } from './browserControlledPages';
import { isRemoteLoopback } from './browserControlPolicy';
import { installBluetoothChooser } from './browserDevices';
import { TabEmulation } from './browserEmulation';
import { loadBrowserFavicon } from './browserFavicon';
import { createBrowserPopup, focusPopupAddress } from './browserPopup';
import { stepZoomPercent, zoomKeyStep, zoomLevel, zoomPercent } from './browserZoom';
import { TabDebugger } from './tabDebugger';

import type { DesktopTab, DesktopTabSize } from '@clowdy/protocol';
import type { BrowserWindow, Session, WebContents } from 'electron';
import type { BrowserBounds, BrowserCommand, BrowserState, BrowserTabState } from '../../shared/browser';
import type { BrowserAnnotationCommand, BrowserAnnotationEvent } from '../../shared/browserAnnotation';
import type { BrowserViewport } from '../../shared/browserDevices';
import type { ControlledPageCallbacks } from './browserControlledPages';
import type { SavedBrowserSession } from './browserSessionStore';

/** Every tab of every space, as the saved session keeps them (`BrowserViews.snapshot`). */
export interface BrowserSnapshot {
    tabs: Array<{ url: string; title: string; space: string | null }>;
    /** The tab each space had selected, by its index in `tabs`; `space` is null for tabs that have none. */
    selected: Array<{ space: string | null; index: number }>;
}

interface Tab {
    id: string;
    view: WebContentsView;
    container: View;
    mask: View;
    maskRadius: number;
    error: string | null;
    favicon?: string;
    faviconRequest?: AbortController;
    savedUrl?: string;
    savedTitle?: string;
    lazy?: boolean;
    /** A tab opened for an agent of a remote environment may not reach loopback addresses. Nothing opens one while remote control is refused. */
    remoteRestricted?: boolean;
    /** The space (project) the tab belongs to. Null for a tab of a saved session that did not keep one, which the first space shown takes. */
    space: string | null;
    /** The search of the page while its find bar is open; `requestId` is the one of the last `findInPage`, whose results are the only ones that count. */
    find?: { text: string; ordinal: number; matches: number; requestId: number };
    /** How many times the find bar of this tab was asked for. The window focuses the field when it grows. */
    findRequests: number;
    /** The tab's shared debugger session owner, held by emulation, agents and remote viewers. */
    debugger: TabDebugger;
    /** The size the page is drawn at, which belongs to the tab and is not saved. */
    emulation: TabEmulation;
    /** The last on-screen surface, reused in the background to keep the page layout. */
    surface?: TabSurface;
    backgroundWindow?: BaseWindow;
    /** Tracks host transitions so active remote screencasts restart when the view reparents. */
    hostState?: 'visible' | 'background' | 'hidden';
}

interface TabSurface {
    area: BrowserBounds;
    preview?: PreviewSurface;
    previewViewport?: BrowserViewport;
}

interface PreviewSurface {
    bounds: BrowserBounds;
    tabId?: string;
    fillWidth?: true;
    whenUnselected?: true;
    legacy?: true;
}

/** Views of another device: every page stays on that device's route, and what reaches this computer is off. */
export interface RoutedViews {
    daemonId: string;
}

/** The WebRTC setting of a routed page: no UDP past the proxy. Chromium may still look a TCP server's name up on this computer. */
const ROUTED_WEBRTC_POLICY = 'disable_non_proxied_udp';

/** An address without its fragment, to tell whether two tabs show the same file. */
function withoutFragment(url: string): string {
    const hash = url.indexOf('#');
    return hash === -1 ? url : url.slice(0, hash);
}

/** A web URL safe to disclose and attach to from another device. */
function webTabUrl(address: string): string | null {
    if (!address || address.length > 2048) return null;
    const url = URL.parse(address);
    return url &&
        (url.protocol === 'http:' || url.protocol === 'https:') &&
        url.hostname &&
        !url.username &&
        !url.password
        ? address
        : null;
}

const MAX_REMOTE_FAVICON_LENGTH = 8 * 1024;
const REMOTE_FAVICON_PATTERN = /^data:image\//;

function sameViewport(a: BrowserViewport | undefined, b: BrowserViewport | undefined): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    return (
        a.width === b.width &&
        a.height === b.height &&
        a.mobile === b.mobile &&
        a.deviceScaleFactor === b.deviceScaleFactor &&
        a.device === b.device
    );
}

/** A selected tab URL that an agent can attach to (either a local file or a web page). */
function attachableUrl(address: string): string | null {
    if (localFileUrl(address) !== null) return address;
    const url = URL.parse(address);
    return url &&
        (url.protocol === 'http:' || url.protocol === 'https:') &&
        url.hostname &&
        !url.username &&
        !url.password
        ? url.href
        : null;
}

/**
 * How long a held key waits for its first auto-repeat, with room for the event to arrive. macOS keeps the
 * delay in 15 ms ticks; an unset value counts as the slower end of its range, and other systems allow up to 1 s.
 */
function firstKeyRepeatDelay(): number {
    const ticks = process.platform === 'darwin' ? systemPreferences.getUserDefault('InitialKeyRepeat', 'integer') : 0;
    return (process.platform === 'darwin' ? (ticks > 0 ? Math.min(ticks, 120) : 68) * 15 : 1000) + 150;
}

const BROWSER_RADIUS = 12;
// A zero radius on the layer-backed mask can blank its WebContentsView on macOS.
const EMULATED_BROWSER_RADIUS = 1;
/** What a preview draws a page at when the panel has not been on show in this window yet. */
const PREVIEW_FALLBACK_AREA = { width: 1280, height: 800 };

/**
 * Fits an un-emulated panel preview across the full dock width, keeping its aspect ratio vertically and cropping excess height below the mask instead of narrowing the page.
 */
function fitPreviewWidth(
    viewport: Pick<BrowserViewport, 'width' | 'height'>,
    area: { width: number; height: number }
): { x: number; y: number; width: number; height: number; viewHeight: number; scale: number } {
    const scale = viewport.width > 0 ? area.width / viewport.width : 1;
    const width = Math.min(area.width, Math.max(1, Math.round(viewport.width * scale)));
    const viewHeight = Math.max(1, Math.floor(viewport.height * scale));
    const height = Math.min(area.height, viewHeight);
    return {
        x: Math.floor((area.width - width) / 2),
        y: Math.floor((area.height - height) / 2),
        width,
        height,
        viewHeight,
        scale,
    };
}

/** Native browser views belong to one app window and never receive its preload. */
export class BrowserViews {
    readonly #window: BrowserWindow;
    readonly #session: Session;
    readonly #notify: (state: BrowserState) => void;
    readonly #routed: RoutedViews | undefined;
    readonly #tabs: Tab[] = [];
    readonly #popups = new Map<number, BaseWindow>();
    readonly #closeWaiters = new Map<number, () => void>();
    readonly #agentClosing = new Set<number>();
    readonly #userClosing = new Map<number, { space: string; url: string }>();
    readonly #closedTabs: { space: string; url: string }[] = [];
    #closingAll = false;
    #closeAllTask: Promise<boolean> | undefined;
    /** The space the window shows: its tabs are on show, the tabs of the other spaces are kept, hidden. */
    #space: string | null = null;
    /** The selected tab of the shown space. */
    #selected: string | null = null;
    /** The selected tab of each space that is not shown. */
    readonly #selection = new Map<string | null, string>();
    #bounds: BrowserBounds | null = null;
    #preview: PreviewSurface | undefined;
    /** The size of the panel's page area when it was last on show, which a preview keeps the page at. */
    #panelArea: { width: number; height: number } | null = null;
    readonly #annotations: BrowserAnnotationController;
    readonly #visibilityWaiters = new Set<() => void>();
    readonly #remoteViewers = new Map<string, Map<string, { width: number; height: number } | undefined>>();
    readonly #remoteInputAt = new Map<string, number>();
    readonly #layoutListeners = new Set<(id: string, hostChanged: boolean) => void>();
    onAgentInput?: (contents: WebContents) => void;
    onAgentCommand?: (id: string, command: 'pause' | 'resume' | 'done' | 'retry' | 'close') => void;
    agentState?: (id: string) => BrowserTabState['control'];
    hasAgentLease?: (id: string) => boolean;
    hasBackgroundLease?: (id: string) => boolean;
    endAgentForClose?: (id: string) => Promise<void>;

    registerControlledPage(contents: WebContents, callbacks: ControlledPageCallbacks): () => void {
        return registerControlledPage(contents, callbacks);
    }

    agentTab(
        space: string,
        existing?: string,
        attachSelected = false,
        activate = true,
        mustExist = false
    ): { id: string; contents: WebContents } {
        if (this.#closingAll) throw new Error('Browser is closing');
        let tab = attachSelected
            ? this.#tabs.find(
                  item =>
                      item.id === this.#selected &&
                      item.space === space &&
                      !item.view.webContents.isDestroyed() &&
                      item.error === null &&
                      attachableUrl(item.view.webContents.getURL()) !== null
              )
            : existing
              ? this.#tabs.find(item => item.id === existing && item.space === space)
              : undefined;
        if (attachSelected && !tab) throw new Error(BROWSER_ERROR.noSelectedPage);
        if (mustExist && !tab) throw new Error('The previous browser page is unavailable');
        if (!tab) tab = this.#create(undefined, this.#space !== space || activate, space);
        else if (activate && this.#space === space) this.#selected = tab.id;
        if (this.#space === space && this.#selected === tab.id) this.#activateSelected();
        this.#show();
        this.#emit();
        return { id: tab.id, contents: tab.view.webContents };
    }

    #notifyVisibilityWaiters(): void {
        for (const notify of [...this.#visibilityWaiters]) notify();
    }

    #windowVisible(): boolean {
        return (
            !this.#window.isDestroyed() &&
            this.#window.isVisible() &&
            !this.#window.isMinimized() &&
            this.#window.webContents.mainFrame.visibilityState === 'visible'
        );
    }

    #agentReadyWithoutBounds(id: string, space: string): boolean {
        return (
            this.#space === space &&
            !this.#closingAll &&
            this.#windowVisible() &&
            this.#tabs.some(
                tab => tab.id === id && tab.space === space && !tab.view.webContents.isDestroyed() && tab.error === null
            )
        );
    }

    agentVisible(id: string, space: string): boolean {
        return (
            this.#agentReadyWithoutBounds(id, space) &&
            this.#tabs.some(tab => tab.id === id && !tab.backgroundWindow && tab.container.getVisible())
        );
    }

    #hasRemoteViewer(id: string): boolean {
        return (this.#remoteViewers.get(id)?.size ?? 0) > 0;
    }

    #remoteAutoSizeOf(id: string): { width: number; height: number } | undefined {
        const viewers = this.#remoteViewers.get(id);
        if (!viewers) return undefined;
        let latest: { width: number; height: number } | undefined;
        for (const size of viewers.values()) if (size) latest = size;
        return latest;
    }

    #backgroundSurface(tab: Tab): TabSurface | undefined {
        if (tab.error !== null || (this.#closingAll && !tab.backgroundWindow)) return undefined;
        const state = this.agentState?.(tab.id);
        const backgroundLease = this.hasBackgroundLease?.(tab.id);
        const remoteViewer = this.#hasRemoteViewer(tab.id);
        // A page already in the background still needs frames for pause, handoff and pending cleanup.
        const keepHost =
            tab.backgroundWindow && (backgroundLease || (state?.phase === 'isolated' && state.isolation !== 'cleanup'));
        if ((backgroundLease && state?.phase === 'active') || keepHost || remoteViewer) {
            const autoSize = remoteViewer && !tab.emulation.viewport ? this.#remoteAutoSizeOf(tab.id) : undefined;
            if (autoSize) {
                const { workArea, scaleFactor } = screen.getDisplayMatching(this.#window.getBounds());
                const area = {
                    x: 0,
                    y: 0,
                    width: Math.max(1, Math.min(autoSize.width, workArea.width)),
                    height: Math.max(1, Math.min(autoSize.height, workArea.height)),
                };
                return {
                    area,
                    previewViewport: {
                        width: autoSize.width,
                        height: autoSize.height,
                        mobile: false,
                        deviceScaleFactor: scaleFactor,
                    },
                };
            }
            return (tab.surface ??= { area: { x: 0, y: 0, ...(this.#panelArea ?? PREVIEW_FALLBACK_AREA) } });
        }
        return undefined;
    }

    agentInBackground(id: string, space: string): boolean {
        return (
            !this.#closingAll &&
            this.hasBackgroundLease?.(id) === true &&
            this.agentState?.(id)?.phase === 'active' &&
            this.#tabs.some(
                tab =>
                    tab.id === id &&
                    tab.space === space &&
                    tab.error === null &&
                    !tab.view.webContents.isDestroyed() &&
                    !!tab.backgroundWindow &&
                    !tab.backgroundWindow.isDestroyed() &&
                    tab.backgroundWindow.isVisible()
            )
        );
    }

    /** Allow the panel, preview or background host to supply a render surface before giving up. */
    waitForAgentSurface(
        id: string,
        space: string,
        timeoutMs = 3000,
        shouldContinue: () => boolean = () => true
    ): Promise<boolean> {
        const ready = () => this.agentVisible(id, space) || this.agentInBackground(id, space);
        if (!ready() && !this.#window.isDestroyed()) this.#show();
        if (ready()) return Promise.resolve(true);
        const canWait = () => this.#agentReadyWithoutBounds(id, space) && shouldContinue();
        if (!canWait()) return Promise.resolve(false);
        return new Promise<boolean>(resolve => {
            let settled = false;
            const check = () => {
                if (ready()) finish(true);
                else if (!canWait()) finish(false);
            };
            const finish = (value: boolean) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                this.#visibilityWaiters.delete(check);
                this.#window.off('hide', check);
                this.#window.off('minimize', check);
                this.#window.off('closed', check);
                resolve(value);
            };
            const timer = setTimeout(() => finish(ready()), timeoutMs);
            this.#visibilityWaiters.add(check);
            this.#window.on('hide', check);
            this.#window.on('minimize', check);
            this.#window.on('closed', check);
            check();
        });
    }

    /** Metadata for the requesting space only; local files never disclose their paths or titles here. */
    agentTabs(space: string): Array<{ id: string; url?: string; title?: string }> {
        return this.#tabsOf(space)
            .filter(tab => !tab.view.webContents.isDestroyed())
            .map(tab => {
                const address = tab.view.webContents.getURL() || tab.savedUrl || '';
                const url = URL.parse(address);
                if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return { id: tab.id };
                const title = tab.view.webContents.getTitle() || tab.savedTitle || '';
                return { id: tab.id, url: address, ...(title && { title }) };
            });
    }

    agentTabIsBlank(space: string, id: string): boolean {
        const tab = this.#tabs.find(item => item.space === space && item.id === id);
        return !!tab && !tab.view.webContents.isDestroyed() && tab.view.webContents.getURL() === 'about:blank';
    }

    /** Resolve only after destruction or a completed beforeunload refusal. */
    closeAgentTab(space: string, id: string): Promise<boolean> {
        const tab = this.#tabs.find(item => item.space === space && item.id === id);
        if (!tab || this.#closingAll) throw new Error('Browser tab is unavailable');
        const contents = tab.view.webContents;
        this.#userClosing.delete(contents.id);
        if (this.#agentClosing.has(contents.id)) throw new Error('Browser tab is already closing');
        // A close is refused while a debugger is attached; the tab's own session is not the agent's to wait for.
        const sized = tab.emulation.viewport;
        const wasHosted = !!tab.backgroundWindow;
        tab.emulation.release();
        if (wasHosted) this.#releaseBackgroundTab(tab);
        // A page that refuses to close stays open, and keeps the size it had (a preview's or remote viewer's too).
        const keepSize = () => {
            if (
                (!sized && !wasHosted && !this.#previewFor(tab) && !this.#hasRemoteViewer(tab.id)) ||
                contents.isDestroyed() ||
                !this.#tabs.includes(tab)
            )
                return;
            this.#setViewport(tab, sized);
            this.#show();
            this.#emit();
        };
        this.#agentClosing.add(contents.id);
        try {
            return closeBrowserContents(contents, this.#closeWaiters).then(
                closed => {
                    this.#agentClosing.delete(contents.id);
                    if (!closed) keepSize();
                    return closed;
                },
                error => {
                    this.#agentClosing.delete(contents.id);
                    keepSize();
                    throw error;
                }
            );
        } catch (error) {
            this.#agentClosing.delete(contents.id);
            keepSize();
            throw error;
        }
    }

    selectAgentTab(id: string, space: string): void {
        if (this.#space !== space || !this.#tabs.some(tab => tab.id === id && tab.space === space)) return;
        this.#selected = id;
        this.#activateSelected();
        this.#show();
        this.#emit();
    }

    agentChanged(): void {
        this.#show();
        this.#emit();
    }

    /** The shared debugger session owner for a tab. */
    tabDebugger(id: string): TabDebugger | undefined {
        return this.#tabs.find(tab => tab.id === id)?.debugger;
    }

    /** Tabs of a space as served to another device; non-web pages never disclose url, title or favicon. */
    desktopTabs(space: string): DesktopTab[] {
        if (this.#routed || this.#closingAll) return [];
        const own = this.#tabsOf(space).filter(tab => !tab.view.webContents.isDestroyed());
        const selectedId = space === this.#space ? this.#selected : (this.#selection.get(space) ?? own[0]?.id ?? null);
        return own.slice(0, DESKTOP_TABS_MAX_TABS).map((tab): DesktopTab => {
            const rawUrl = tab.view.webContents.getURL() || tab.savedUrl || '';
            const url = webTabUrl(rawUrl);
            const rawTitle = url ? tab.view.webContents.getTitle() || tab.savedTitle || '' : '';
            const title = rawTitle ? rawTitle.slice(0, 512) : undefined;
            const favicon =
                url &&
                typeof tab.favicon === 'string' &&
                tab.favicon.length <= MAX_REMOTE_FAVICON_LENGTH &&
                REMOTE_FAVICON_PATTERN.test(tab.favicon)
                    ? tab.favicon
                    : undefined;
            const state = this.agentState?.(tab.id);
            const controlled = this.hasAgentLease
                ? this.hasAgentLease(tab.id)
                : state?.phase === 'active' || state?.phase === 'paused';
            return {
                tabId: tab.id,
                ...(url && { url }),
                ...(title && { title }),
                ...(favicon && { favicon }),
                selected: tab.id === selectedId,
                controlled,
            };
        });
    }

    /** Opens a new web tab in `space` without changing the selection or focusing the app window. */
    openDesktopTab(space: string, address: string): { tabId: string } {
        if (this.#routed || this.#closingAll) throw new Error('Browser is unavailable');
        const url = webTabUrl(address);
        if (!url || !browserUrl(url)) throw new Error('Invalid browser address');
        if (this.#tabsOf(space).length >= DESKTOP_TABS_MAX_TABS) throw new Error('Too many browser tabs are open');
        const tab = this.#create(undefined, false, space, undefined, false);
        tab.savedUrl = url;
        void tab.view.webContents.loadURL(url).catch(() => undefined);
        this.#show();
        this.#emit();
        return { tabId: tab.id };
    }

    /** True when this window currently shows `space`. */
    showsSpace(space: string): boolean {
        return this.#space === space;
    }

    /** True when the tab is currently displayed on screen in the app window (not hidden or in the background host). */
    isTabOnShow(id: string): boolean {
        const tab = this.#tabs.find(item => item.id === id);
        return (
            !!tab &&
            !tab.view.webContents.isDestroyed() &&
            !tab.backgroundWindow &&
            tab.container.getVisible() &&
            this.#windowVisible()
        );
    }

    /** True while an agent lease is active or paused on this tab. */
    isTabControlled(id: string): boolean {
        if (this.hasAgentLease) return this.hasAgentLease(id);
        const phase = this.agentState?.(id)?.phase;
        return phase === 'active' || phase === 'paused';
    }

    /** Closes a tab of `space`: ends any agent lease as the app does, then closes while respecting `beforeunload`. */
    async closeDesktopTab(space: string, id: string): Promise<boolean> {
        if (this.#routed || this.#closingAll) throw new Error('Browser is unavailable');
        const tab = this.#tabs.find(item => item.space === space && item.id === id);
        if (!tab) throw new Error('Browser tab is unavailable');
        const contents = tab.view.webContents;
        if (contents.isDestroyed()) return true;
        await this.endAgentForClose?.(tab.id);
        if (contents.isDestroyed() || !this.#tabs.includes(tab)) return true;
        if (this.agentState?.(tab.id)?.phase === 'isolated') {
            tab.emulation.release();
            this.#releaseBackgroundTab(tab);
            const destroyed = new Promise<boolean>(resolve => {
                if (contents.isDestroyed()) resolve(true);
                else contents.once('destroyed', () => resolve(true));
            });
            contents.close();
            return destroyed;
        }
        return this.closeAgentTab(space, id);
    }

    /** Resolves an existing local tab for a remote attachment, loading a lazy restored tab on demand. */
    desktopTab(
        space: string,
        id: string
    ): { id: string; contents: WebContents; debugger: TabDebugger; url: string } | undefined {
        if (this.#routed || this.#closingAll) return undefined;
        const tab = this.#tabs.find(
            item => item.space === space && item.id === id && !item.view.webContents.isDestroyed()
        );
        if (!tab) return undefined;
        const url = tab.view.webContents.getURL() || tab.savedUrl || '';
        if (tab.lazy) {
            tab.lazy = false;
            void tab.view.webContents.loadURL(tab.savedUrl ?? 'about:blank').catch(() => undefined);
        }
        return { id: tab.id, contents: tab.view.webContents, debugger: tab.debugger, url };
    }

    holdRemoteViewer(id: string, holderId: string, autoSize?: { width: number; height: number }): void {
        let viewers = this.#remoteViewers.get(id);
        if (!viewers) {
            viewers = new Map();
            this.#remoteViewers.set(id, viewers);
            this.#keepDrawing(id, true);
        }
        // Re-insert so the most recent viewer's autoSize takes precedence.
        viewers.delete(holderId);
        viewers.set(holderId, autoSize);
        this.#show();
    }

    releaseRemoteViewer(id: string, holderId: string): void {
        const viewers = this.#remoteViewers.get(id);
        if (!viewers) return;
        viewers.delete(holderId);
        if (viewers.size === 0 && this.#remoteViewers.delete(id)) this.#keepDrawing(id, false);
        this.#show();
    }

    /**
     * macOS counts every window as hidden while the display is off or the screen is locked, the background host too.
     * A page then draws nothing, also after a click, unless its throttling is off.
     */
    #keepDrawing(id: string, on: boolean): void {
        const contents = this.#tabs.find(item => item.id === id)?.view.webContents;
        if (contents && !contents.isDestroyed()) contents.setBackgroundThrottling(!on);
    }

    /** Applies a remote viewer's chosen device viewport (shared with the app) or hidden-tab autoSize. */
    setDesktopViewport(
        id: string,
        viewport: BrowserViewport | null,
        autoSize: { width: number; height: number },
        holderId: string
    ): DesktopTabSize {
        const tab = this.#tabs.find(item => item.id === id);
        if (!tab || tab.view.webContents.isDestroyed()) throw new Error('Browser tab is unavailable');
        let viewers = this.#remoteViewers.get(id);
        if (!viewers) {
            viewers = new Map();
            this.#remoteViewers.set(id, viewers);
            this.#keepDrawing(id, true);
        }
        viewers.delete(holderId);
        viewers.set(holderId, { width: autoSize.width, height: autoSize.height });
        const nextViewport = viewport ?? undefined;
        if (!sameViewport(tab.emulation.viewport, nextViewport)) {
            this.onAgentInput?.(tab.view.webContents);
            this.#setViewport(tab, nextViewport);
        }
        this.#show();
        this.#emit();
        return this.desktopTabSize(id);
    }

    /** The page's current size in CSS pixels and its chosen device viewport, if any. */
    desktopTabSize(id: string): DesktopTabSize {
        const tab = this.#tabs.find(item => item.id === id);
        if (!tab) throw new Error('Browser tab is unavailable');
        const viewport = tab.emulation.viewport;
        if (viewport) {
            return {
                width: viewport.width,
                height: viewport.height,
                viewport: {
                    width: viewport.width,
                    height: viewport.height,
                    deviceScaleFactor: viewport.deviceScaleFactor,
                    mobile: viewport.mobile,
                    ...(viewport.device !== undefined && { device: viewport.device }),
                },
            };
        }
        const surface = tab.backgroundWindow ? this.#backgroundSurface(tab) : this.#visibleSurface(tab);
        const layout = surface ? this.#layout(tab, undefined, surface) : undefined;
        const drawn = layout?.drawn;
        const bounds = tab.view.getBounds();
        const fallback = tab.surface?.area ?? this.#panelArea ?? PREVIEW_FALLBACK_AREA;
        const width =
            drawn?.width ??
            (layout && layout.width > 0 ? layout.width : bounds.width > 0 ? bounds.width : fallback.width);
        const height =
            drawn?.height ??
            (layout && layout.height > 0 ? layout.height : bounds.height > 0 ? bounds.height : fallback.height);
        return { width: Math.max(1, width), height: Math.max(1, height), viewport: null };
    }

    /** Reports deliberate user input on a tab through the same path as input in the app window. */
    reportUserInput(id: string): void {
        const tab = this.#tabs.find(item => item.id === id);
        if (!tab || tab.view.webContents.isDestroyed()) return;
        this.#remoteInputAt.set(id, Date.now());
        this.onAgentInput?.(tab.view.webContents);
    }

    /** A person on another device is leaving the page, or nobody can see it here. */
    #leftByRemoteViewer(id: string): boolean {
        if (!this.#hasRemoteViewer(id)) return false;
        return !this.isTabOnShow(id) || Date.now() - (this.#remoteInputAt.get(id) ?? 0) <= VIEWER_ANSWERS_MS;
    }

    onTabLayout(listener: (id: string, hostChanged: boolean) => void): () => void {
        this.#layoutListeners.add(listener);
        return () => this.#layoutListeners.delete(listener);
    }

    /** What the page is drawn at for the agent: the size it chose or the person did, or the size of the area the page fills. */
    agentViewport(id: string): {
        viewport?: BrowserViewport;
        width: number;
        height: number;
        deviceScaleFactor: number;
    } {
        const tab = this.#tabs.find(item => item.id === id);
        const viewport = tab?.emulation.viewport;
        // A preview is the page drawn small: the page itself keeps the panel's size.
        const drawn = tab && this.#layout(tab, viewport)?.drawn;
        const area = tab?.view.getBounds();
        const window = tab?.backgroundWindow ?? this.#window;
        return {
            ...(viewport && { viewport }),
            width: drawn?.width ?? area?.width ?? 0,
            height: drawn?.height ?? area?.height ?? 0,
            deviceScaleFactor: viewport?.deviceScaleFactor ?? screen.getDisplayMatching(window.getBounds()).scaleFactor,
        };
    }

    /** The agent sets the size of a page it controls, or gives it back to the panel. It does not pause itself, as a person's change does. */
    agentSetViewport(id: string, viewport: BrowserViewport | undefined): void {
        const tab = this.#tabs.find(item => item.id === id);
        if (!tab) throw new Error('Browser tab is unavailable');
        this.#setViewport(tab, viewport);
        this.#show();
        this.#emit();
    }

    /**
     * How much smaller than the page the view is drawn: a click at (x, y) in the page's own pixels is at (x, y) times this in the view, which is where input from the
     * debugger and from the system arrives. 1 for a page that fills the area, or fits it.
     */
    agentInputScale(id: string): number {
        const tab = this.#tabs.find(item => item.id === id);
        if (!tab) return 1;
        return this.#layout(tab, tab.emulation.viewport)?.scale ?? 1;
    }

    #previewFor(tab: Tab): PreviewSurface | undefined {
        const preview = this.#preview;
        if (!preview) return undefined;
        if (tab.id === this.#selected && (this.#bounds || preview.whenUnselected)) return undefined;
        if (preview.tabId ? tab.id === preview.tabId && this.agentState?.(tab.id) : tab.id === this.#selected)
            return preview;
        return undefined;
    }

    #visibleSurface(tab: Tab): TabSurface | undefined {
        const preview = this.#previewFor(tab);
        const area = preview?.bounds ?? (tab.id === this.#selected ? this.#bounds : null);
        if (!area || tab.space !== this.#space || tab.error !== null) return undefined;
        return { area, preview, previewViewport: preview && this.#previewViewport() };
    }

    #layout(
        tab: Tab,
        viewport: BrowserViewport | undefined,
        surface = tab.backgroundWindow ? this.#backgroundSurface(tab) : this.#visibleSurface(tab)
    ) {
        if (!surface) return undefined;
        const { area, preview, previewViewport } = surface;
        const drawn = viewport ?? previewViewport;
        const fit: (ReturnType<typeof fitViewport> & { viewHeight?: number }) | undefined =
            drawn && (preview?.fillWidth && !viewport ? fitPreviewWidth(drawn, area) : fitViewport(drawn, area));
        return {
            x: area.x + (fit?.x ?? 0),
            y: area.y + (fit?.y ?? 0),
            width: fit?.width ?? area.width,
            height: fit?.height ?? area.height,
            viewHeight: fit?.viewHeight ?? fit?.height ?? area.height,
            scale: fit?.scale ?? 1,
            drawn,
            preview,
        };
    }

    /** The compact preview has an area to draw the page into at the panel's size. */
    get previewShown(): boolean {
        return (
            !!this.#preview &&
            this.#tabs.some(
                tab =>
                    tab.space === this.#space &&
                    !tab.backgroundWindow &&
                    this.#previewFor(tab) &&
                    tab.container.getVisible()
            )
        );
    }

    /** The default preview keeps the panel's page size so its smaller bounds do not reflow the page. */
    #previewViewport(): BrowserViewport {
        const area = this.#panelArea ?? PREVIEW_FALLBACK_AREA;
        return {
            width: area.width,
            height: area.height,
            mobile: false,
            deviceScaleFactor: screen.getDisplayMatching(this.#window.getBounds()).scaleFactor,
        };
    }

    constructor(
        window: BrowserWindow,
        session: Session,
        notify: (state: BrowserState) => void,
        options: { routed?: RoutedViews; notifyAnnotation?: (event: BrowserAnnotationEvent) => void } = {}
    ) {
        this.#window = window;
        this.#routed = options.routed;
        this.#annotations = new BrowserAnnotationController(
            options.notifyAnnotation ??
                (event => {
                    if (!window.isDestroyed() && !window.webContents.isDestroyed())
                        window.webContents.send(IPC_CHANNELS.browserAnnotationResult, event);
                }),
            () => nativeTheme.shouldUseDarkColors
        );
        this.#session = session;
        this.#notify = notify;
        window.on('hide', this.#windowVisibilityChanged);
        window.on('show', this.#windowVisibilityChanged);
        window.on('minimize', this.#windowVisibilityChanged);
        window.on('restore', this.#windowVisibilityChanged);
        window.once('closed', this.#windowClosed);
    }

    #tabsOf(space: string | null): Tab[] {
        return this.#tabs.filter(tab => tab.space === space);
    }

    /** The shown space's tabs. */
    state(): BrowserState {
        return {
            space: this.#space,
            tabs: (this.#space === null ? [] : this.#tabsOf(this.#space)).map((tab): BrowserTabState => {
                const { id, view, error } = tab;
                const contents = view.webContents;
                return {
                    id,
                    title: contents.getTitle() || tab.savedTitle || '',
                    url: contents.getURL() || tab.savedUrl || '',
                    loading: contents.isLoading(),
                    canGoBack: contents.navigationHistory.canGoBack(),
                    canGoForward: contents.navigationHistory.canGoForward(),
                    error,
                    zoom: zoomPercent(contents.getZoomLevel()),
                    control: this.agentState?.(id),
                    ...(tab.emulation.viewport && { viewport: tab.emulation.viewport }),
                    ...(tab.favicon && { favicon: tab.favicon }),
                    ...(tab.find && {
                        find: {
                            text: tab.find.text,
                            ordinal: tab.find.ordinal,
                            matches: tab.find.matches,
                            request: tab.findRequests,
                        },
                    }),
                };
            }),
            selectedId: this.#selected,
            reopenable: this.#space !== null && this.#closedTabs.some(item => item.space === this.#space),
        };
    }

    #emit(): void {
        if (!this.#window.isDestroyed()) this.#notify(this.state());
    }

    /** Every tab of every space, and the tab each space has selected (by its index in `tabs`), for the saved session. */
    snapshot(): BrowserSnapshot {
        const tabs = this.#tabs;
        const chosen = new Map(this.#selection);
        if (this.#selected !== null) chosen.set(this.#space, this.#selected);
        const selected: Array<{ space: string | null; index: number }> = [];
        for (const [space, id] of chosen) {
            const index = tabs.findIndex(tab => tab.id === id);
            if (index >= 0) selected.push({ space, index });
        }
        return {
            tabs: tabs.map(tab => ({
                url: tab.view.webContents.getURL() || tab.savedUrl || '',
                title: tab.view.webContents.getTitle() || tab.savedTitle || '',
                space: tab.space,
            })),
            selected,
        };
    }

    /** Remembers the shown space's selected tab, before another space is shown. */
    #leave(): void {
        if (this.#selected !== null) this.#selection.set(this.#space, this.#selected);
    }

    /** Selects the tab a space had selected, or its first. With no space shown nothing is selected, and the tabs of a session that kept no space wait for the first one. */
    #enter(space: string | null): void {
        if (space === null) {
            this.#selected = null;
            return;
        }
        const own = this.#tabsOf(space);
        const remembered = this.#selection.get(space);
        this.#selected = own.find(tab => tab.id === remembered)?.id ?? own[0]?.id ?? null;
        this.#selection.delete(space);
    }

    /** Shows the tabs of this space, and hides those of the one before. Tabs of a saved session that kept no space go to the first space shown. */
    setSpace(space: string | null): void {
        if (space === this.#space) return;
        this.#leave();
        this.#space = space;
        if (space !== null) {
            const orphans = this.#tabsOf(null);
            const chosen = this.#selection.get(null);
            for (const tab of orphans) tab.space = space;
            if (orphans.length > 0) {
                this.#selection.delete(null);
                if (chosen !== undefined && !this.#selection.has(space)) this.#selection.set(space, chosen);
            }
        }
        this.#enter(space);
        this.#activateSelected();
        this.#show();
        this.#emit();
    }

    /** Restore background tabs without contacting their sites until selected. */
    restore(saved: SavedBrowserSession): void {
        if (this.#tabs.length || this.#closingAll) return;
        const created: (Tab | undefined)[] = [];
        for (const item of saved.tabs) {
            const tab = this.#create(undefined, false, item.space ?? null);
            tab.savedUrl = item.url;
            tab.savedTitle = item.title;
            tab.lazy = true;
            created.push(tab);
        }
        this.#selection.clear();
        for (const [key, index] of Object.entries(saved.selected)) {
            const tab = created[index];
            if (tab) this.#selection.set(key === '' ? null : key, tab.id);
        }
        this.#enter(this.#space);
        this.#activateSelected();
        this.#show();
        this.#emit();
    }

    #activateSelected(): void {
        const tab = this.#tabs.find(item => item.id === this.#selected);
        if (!tab?.lazy) return;
        tab.lazy = false;
        void tab.view.webContents.loadURL(tab.savedUrl ?? 'about:blank').catch(() => undefined);
    }

    #hostBackgroundTab(tab: Tab, width: number, height: number): void {
        if (tab.backgroundWindow && !tab.backgroundWindow.isDestroyed()) {
            const bounds = tab.container.getBounds();
            if (bounds.width !== width || bounds.height !== height) tab.backgroundWindow.setContentSize(width, height);
            return;
        }
        // A hidden native view does not submit frames. Keep this tab's compositor in an input-transparent window.
        const { x, y } = screen.getDisplayMatching(this.#window.getBounds()).workArea;
        const window = new BaseWindow({
            x,
            y,
            width,
            height,
            show: false,
            frame: false,
            focusable: false,
            skipTaskbar: true,
        });
        window.setOpacity(0);
        window.setIgnoreMouseEvents(true);
        window.contentView.addChildView(tab.container);
        tab.backgroundWindow = window;
        window.showInactive();
    }

    #releaseBackgroundTab(tab: Tab): void {
        const window = tab.backgroundWindow;
        if (!window) return;
        tab.backgroundWindow = undefined;
        tab.container.setVisible(false);
        if (!window.isDestroyed()) window.contentView.removeChildView(tab.container);
        if (!this.#window.isDestroyed() && !tab.view.webContents.isDestroyed())
            this.#window.contentView.addChildView(tab.container);
        if (!window.isDestroyed()) window.destroy();
    }

    readonly #windowClosed = () => this.dispose();
    #windowVisibilityChanged = (): void => this.#show();

    #show(): void {
        let pageVisible = false;
        const windowVisible = this.#windowVisible();
        const layoutUpdates: Array<{ id: string; hostChanged: boolean }> = [];
        this.#annotations.stopUnless(this.#selected, !this.#selected || !this.agentState?.(this.#selected));
        for (const tab of this.#tabs) {
            // The search belongs to the page that is selected: another tab, or another space, ends it.
            if (tab.find && (tab.id !== this.#selected || tab.space !== this.#space)) this.#endFind(tab);
            const surface = this.#visibleSurface(tab);
            const background = surface && windowVisible ? undefined : this.#backgroundSurface(tab);
            const visible = background ? undefined : surface;
            if (visible) tab.surface = visible;
            const area = visible ?? background;
            const rect = area && this.#layout(tab, tab.emulation.viewport, area);
            if (!background) this.#releaseBackgroundTab(tab);
            if (rect) {
                if (background) this.#hostBackgroundTab(tab, rect.width, rect.height);
                // Keep the emulated mask inside the viewport so it cannot cover the panel chrome.
                const emulated = !!tab.emulation.viewport && !rect.preview;
                const radius = emulated ? EMULATED_BROWSER_RADIUS : BROWSER_RADIUS;
                if (tab.maskRadius !== radius) {
                    tab.mask.setBorderRadius(radius);
                    tab.maskRadius = radius;
                }
                // The normal page meets the toolbar with square top corners.
                const top = !emulated && visible && rect.y === this.#bounds?.y && !rect.preview ? BROWSER_RADIUS : 0;
                tab.container.setBounds({
                    x: background ? 0 : rect.x,
                    y: background ? 0 : rect.y,
                    width: rect.width,
                    height: rect.height,
                });
                tab.mask.setBounds({
                    x: 0,
                    y: -top,
                    width: rect.width,
                    height: rect.height + top,
                });
                tab.view.setBounds({ x: 0, y: top, width: rect.width, height: rect.viewHeight });
                tab.emulation.set(tab.emulation.viewport, rect.scale, rect.drawn);
            } else if (!tab.emulation.viewport) {
                // A page that is no longer shown anywhere gives its preview/autoSize override and debugger back.
                tab.emulation.set(undefined, 1);
            }
            tab.container.setVisible(!!rect);
            const nextHost: 'visible' | 'background' | 'hidden' = rect
                ? background
                    ? 'background'
                    : 'visible'
                : 'hidden';
            const hostChanged = tab.hostState !== undefined && tab.hostState !== nextHost;
            tab.hostState = nextHost;
            if (this.#hasRemoteViewer(tab.id)) layoutUpdates.push({ id: tab.id, hostChanged });
            if (visible && !this.agentState?.(tab.id)) pageVisible = true;
        }
        setAnnotationSurfacePageVisible(this.#window, this, pageVisible);
        this.#notifyVisibilityWaiters();
        for (const update of layoutUpdates)
            for (const listener of [...this.#layoutListeners]) listener(update.id, update.hostChanged);
    }

    #create(
        existing: WebContents | undefined,
        activate: boolean,
        space: string | null,
        initialLocalUrl?: string,
        selectIfEmpty = true
    ): Tab {
        if (this.#routed && existing) throw new Error('A routed page cannot be adopted');
        const view = new WebContentsView(
            existing
                ? { webContents: existing }
                : {
                      webPreferences: {
                          session: this.#session,
                          sandbox: true,
                          contextIsolation: true,
                          nodeIntegration: false,
                          nodeIntegrationInSubFrames: false,
                          webSecurity: true,
                          allowRunningInsecureContent: false,
                          webviewTag: false,
                      },
                  }
        );
        if (this.#routed) {
            const { webContents: page } = view;
            page.setWebRTCIPHandlingPolicy(ROUTED_WEBRTC_POLICY);
            if (page.getWebRTCIPHandlingPolicy() !== ROUTED_WEBRTC_POLICY) {
                page.close();
                throw new Error('The page did not take the network policy of its route');
            }
        }
        const container = new View();
        const mask = new View();
        // A layer makes the rounded mask apply to the child WebContentsView.
        mask.setBackgroundBlur(0);
        mask.setBorderRadius(BROWSER_RADIUS);
        container.addChildView(mask);
        mask.addChildView(view);
        const contents = view.webContents;
        const tabDebugger = new TabDebugger(contents);
        const tab: Tab = {
            id: randomUUID(),
            view,
            container,
            mask,
            maskRadius: BROWSER_RADIUS,
            error: null,
            space,
            findRequests: 0,
            debugger: tabDebugger,
            emulation: new TabEmulation(contents, tabDebugger),
        };
        this.#tabs.push(tab);
        container.setVisible(false);
        this.#window.contentView.addChildView(container);
        if (space !== null && space === this.#space) {
            if (activate || (selectIfEmpty && this.#selected === null)) this.#selected = tab.id;
        } else if (activate || (selectIfEmpty && !this.#selection.has(space))) this.#selection.set(space, tab.id);
        this.#secure(contents, initialLocalUrl);
        contents.once('destroyed', () => {
            this.#remoteViewers.delete(tab.id);
            this.#remoteInputAt.delete(tab.id);
            const closed = this.#userClosing.get(contents.id);
            this.#userClosing.delete(contents.id);
            if (closed && !this.#closingAll) {
                this.#closedTabs.push(closed);
                if (this.#closedTabs.length > 20) this.#closedTabs.shift();
            }
            this.#annotations.resetDocument(contents);
            tab.faviconRequest?.abort();
            this.#releaseBackgroundTab(tab);
            const index = this.#tabs.indexOf(tab);
            if (index < 0) return;
            // Its neighbor in its own space takes the selection.
            const peers = this.#tabsOf(tab.space);
            const position = peers.indexOf(tab);
            this.#tabs.splice(index, 1);
            const remaining = peers.filter(peer => peer !== tab);
            const next = remaining[Math.min(position, remaining.length - 1)]?.id ?? null;
            if (tab.space !== null && tab.space === this.#space) {
                if (this.#selected === tab.id) this.#selected = next;
            } else if (this.#selection.get(tab.space) === tab.id) {
                if (next === null) this.#selection.delete(tab.space);
                else this.#selection.set(tab.space, next);
            }
            if (!this.#window.isDestroyed()) {
                this.#window.contentView.removeChildView(container);
                if (!this.#closingAll) this.#activateSelected();
                this.#show();
                this.#emit();
            }
        });
        contents.on('did-start-loading', () => {
            tab.error = null;
            this.#show();
            this.#emit();
        });
        contents.on('did-stop-loading', () => this.#emit());
        contents.on('render-process-gone', () => {
            this.#annotations.resetDocument(contents);
            tab.error = 'Page stopped';
            tab.find = undefined;
            this.#show();
            this.#emit();
        });
        contents.on('did-start-navigation', (_event, url, inPlace, mainFrame) => {
            if (mainFrame) this.#annotations.resetDocument(contents);
            // A page that crashed or a session that ended by itself leaves the size unset; a new page draws it again.
            if (mainFrame && !inPlace) tab.emulation.ensure();
            if (mainFrame && !inPlace && url !== contents.getURL()) {
                tab.faviconRequest?.abort();
                tab.faviconRequest = undefined;
                tab.favicon = undefined;
                this.#emit();
            }
        });
        contents.on('page-favicon-updated', (_event, urls) => {
            tab.faviconRequest?.abort();
            const request = new AbortController();
            tab.faviconRequest = request;
            void loadBrowserFavicon(this.#session, urls, request.signal).then(favicon => {
                if (request.signal.aborted || tab.faviconRequest !== request) return;
                if (favicon) {
                    tab.favicon = favicon;
                    this.#emit();
                }
            });
        });
        contents.on('did-navigate', () => {
            tab.savedUrl = contents.getURL();
            tab.savedTitle = undefined;
            // Chromium draws each new page in a widget of its own, which starts with throttling on.
            if (this.#hasRemoteViewer(tab.id)) this.#keepDrawing(tab.id, true);
            // A page that was left, or loaded again, has none of the matches the bar counted.
            this.#endFind(tab);
            this.#emit();
        });
        contents.on('found-in-page', (_event, result) => {
            const { find } = tab;
            // An answer to an earlier search, or one that is still counting and has found nothing yet, would flash `No matches`.
            if (!find || result.requestId !== find.requestId || (!result.finalUpdate && result.matches === 0)) return;
            find.ordinal = result.activeMatchOrdinal;
            find.matches = result.matches;
            this.#emit();
        });
        contents.on('did-navigate-in-page', () => this.#emit());
        contents.on('page-title-updated', () => this.#emit());
        contents.on('did-fail-load', (_event, code, description, _url, mainFrame) => {
            if (mainFrame && code !== -3) {
                tab.error = description;
                this.#show();
                this.#emit();
            }
        });
        setImmediate(() => {
            if (!this.#window.isDestroyed() && !contents.isDestroyed()) {
                this.#show();
                this.#emit();
            }
        });
        return tab;
    }

    #secure(contents: WebContents, initialLocalUrl?: string): void {
        // Without a chooser Electron cancels every Bluetooth request.
        if (!this.#routed) installBluetoothChooser(contents, id => this.windowFor(id));
        let externalPrompt = false;
        const offerExternal = (target: string) => {
            const parsed = URL.parse(target);
            if (
                this.#routed ||
                !parsed ||
                !['mailto:', 'tel:', 'sms:'].includes(parsed.protocol) ||
                target.length > 8192 ||
                externalPrompt
            )
                return;
            const window = this.windowFor(contents.id);
            if (!window || window.isDestroyed()) return;
            externalPrompt = true;
            void dialog
                .showMessageBox(window, {
                    type: 'question',
                    buttons: [m.main_cancel(), m.main_open()],
                    defaultId: 0,
                    cancelId: 0,
                    message: m.main_open_another_app(),
                    detail: target,
                })
                .then(async result => {
                    if (result.response === 1) await shell.openExternal(target);
                })
                .catch(() => undefined)
                .finally(() => {
                    externalPrompt = false;
                });
        };
        contents.on('will-navigate', event => {
            const targetFile = localFileUrl(event.url);
            // The window-open handler checked this exact file against the local opener before the new tab had a URL.
            const firstLocalNavigation = targetFile !== null && targetFile === initialLocalUrl;
            initialLocalUrl = undefined;
            // A page that is a file of this computer may link to another file, as a folder of pages does; a web page never may.
            if (targetFile && (firstLocalNavigation || localFileUrl(contents.getURL()))) return;
            if (!browserUrl(event.url) || this.#remoteBlocked(contents, event.url)) {
                event.preventDefault();
                offerExternal(event.url);
            }
        });
        if (initialLocalUrl)
            contents.once('did-navigate', () => {
                initialLocalUrl = undefined;
            });
        contents.on('will-redirect', event => {
            if (!browserUrl(event.url) || this.#remoteBlocked(contents, event.url)) event.preventDefault();
        });
        contents.on('will-attach-webview', event => event.preventDefault());
        contents.on('before-mouse-event', (event, input) => {
            const tab = this.#tabs.find(item => item.view.webContents === contents);
            if (tab && this.#annotations.pointer(contents, input, this.agentInputScale(tab.id))) {
                event.preventDefault();
                return;
            }
            if (['mouseDown', 'mouseUp', 'mouseWheel'].includes(input.type)) this.onAgentInput?.(contents);
            if (input.type === 'mouseDown' && !this.#window.isDestroyed())
                this.#window.webContents.send(IPC_CHANNELS.browserPagePointer);
        });
        contents.on('blur', () => {
            this.#annotations.space(contents, false);
        });
        contents.on('before-input-event', (event, input) => {
            // Comments only watch Space here: Chromium drops the release of a press handled in this event,
            // so the comment script in the page keeps the key from the site instead.
            if (
                (input.code === 'Space' || input.key === ' ') &&
                (input.type === 'keyUp' || (!input.meta && !input.control && !input.alt)) &&
                this.#annotations.space(contents, input.type === 'keyDown')
            )
                return;
            this.onAgentInput?.(contents);
            if (input.type !== 'keyDown') return;
            const modifier = process.platform === 'darwin' ? input.meta : input.control;
            const key = input.key.toLowerCase();
            // Zoom is the one shortcut that repeats while the keys are held, as in Chrome.
            const zoomStep = modifier && !input.alt ? zoomKeyStep(key, input.shift) : undefined;
            if (input.isAutoRepeat && !zoomStep) return;
            if (zoomStep) {
                event.preventDefault();
                this.#zoom(contents, zoomStep);
                this.#emit();
            } else if (modifier && !input.alt && !input.shift && key === 'f') {
                const tab = this.#tabs.find(item => item.view.webContents === contents);
                // A pop-up window has no find bar: the page keeps the key.
                if (!tab || tab.error !== null) return;
                event.preventDefault();
                this.#openFind(tab);
                if (!this.#window.isDestroyed()) this.#window.webContents.focus();
                this.#emit();
            } else if (modifier && !input.alt && !input.shift && key === 'p') {
                event.preventDefault();
                this.#print(contents);
            } else if (modifier && !input.alt && !input.shift && key === 'l') {
                event.preventDefault();
                if (!focusPopupAddress(contents.id) && !this.#window.isDestroyed()) {
                    this.#window.webContents.focus();
                    this.#window.webContents.send(IPC_CHANNELS.browserFocusAddress);
                }
            } else if (modifier && !input.alt && ((key === 'n' && !input.shift) || (key === 't' && input.shift))) {
                const tab = this.#tabs.find(item => item.view.webContents === contents);
                if (
                    !tab ||
                    tab.id !== this.#selected ||
                    tab.space !== this.#space ||
                    !tab.container.getVisible() ||
                    !contents.isFocused()
                )
                    return;
                event.preventDefault();
                this.#window.webContents.focus();
                this.#window.webContents.send(IPC_CHANNELS.browserPageShortcut, {
                    space: tab.space,
                    tabId: tab.id,
                    ...(this.#routed && { daemonId: this.#routed.daemonId }),
                    action: key === 't' ? 'reopen' : 'newChat',
                    time: Date.now(),
                });
            } else if (modifier && !input.alt && !input.shift && key === 't') {
                event.preventDefault();
                // The panel shows its new tab page; a tab opens when an address is entered there.
                if (!this.#window.isDestroyed()) {
                    this.#window.webContents.focus();
                    this.#window.webContents.send(IPC_CHANNELS.browserNewTab);
                }
            } else if (modifier && !input.alt && !input.shift && key === 'w') {
                event.preventDefault();
                const tab = this.#tabs.find(item => item.view.webContents === contents);
                if (tab) this.execute({ type: 'close', id: tab.id });
                else this.#popups.get(contents.id)?.close();
            } else if (modifier && !input.alt && !input.shift && key === 'r') {
                event.preventDefault();
                contents.reload();
            } else if (
                input.alt &&
                !modifier &&
                !input.shift &&
                key === 'arrowleft' &&
                contents.navigationHistory.canGoBack()
            ) {
                event.preventDefault();
                contents.navigationHistory.goBack();
            } else if (
                input.alt &&
                !modifier &&
                !input.shift &&
                key === 'arrowright' &&
                contents.navigationHistory.canGoForward()
            ) {
                event.preventDefault();
                contents.navigationHistory.goForward();
            }
        });
        contents.on('will-prevent-unload', event => {
            if (refuseAgentBeforeUnload(contents, this.#agentClosing, this.#closeWaiters)) {
                this.#userClosing.delete(contents.id);
                return;
            }
            const controlled = controlledPages.get(contents);
            if (controlled) {
                this.#userClosing.delete(contents.id);
                try {
                    if (controlled.beforeUnload()) event.preventDefault();
                } catch {
                    // A failed notification leaves navigation blocked without a native dialog.
                }
                return;
            }
            // The native question stops the whole app until someone at this computer answers it.
            const tab = this.#tabs.find(item => item.view.webContents === contents);
            if (tab && !this.#userClosing.has(contents.id) && this.#leftByRemoteViewer(tab.id)) {
                event.preventDefault();
                return;
            }
            const window = this.windowFor(contents.id);
            if (!window || window.isDestroyed()) {
                this.#userClosing.delete(contents.id);
                return;
            }
            const response = dialog.showMessageBoxSync(window, {
                type: 'warning',
                buttons: [m.main_stay(), m.main_leave()],
                defaultId: 0,
                cancelId: 0,
                message: m.main_leave_this_page(),
                detail: m.main_changes_you_made_may_not_be_saved(),
            });
            if (response === 1) {
                // Staying keeps the tab: a later close by the page itself is not the person's.
                this.#userClosing.delete(contents.id);
                event.preventDefault();
            } else {
                this.#userClosing.delete(contents.id);
                const id = contents.id;
                // Wait for the renderer to finish canceling before permitting another close attempt.
                if (this.#closeWaiters.has(id))
                    setImmediate(() => {
                        const finish = () => this.#closeWaiters.get(id)?.();
                        if (contents.isDestroyed()) {
                            finish();
                            return;
                        }
                        void contents.executeJavaScript('void 0').then(finish, finish);
                    });
            }
        });
        contents.on('context-menu', (_event, params) => {
            const items: Electron.MenuItemConstructorOptions[] = [];
            if (params.linkURL && browserUrl(params.linkURL)) {
                items.push(
                    { label: m.main_open_link_in_new_tab(), click: () => this.#new(params.linkURL) },
                    // The system browser would use this computer's network, and its localhost.
                    ...(!this.#routed && (params.linkURL.startsWith('http:') || params.linkURL.startsWith('https:'))
                        ? [
                              {
                                  label: m.main_open_link_in_system_browser(),
                                  click: () => void shell.openExternal(params.linkURL),
                              },
                          ]
                        : []),
                    { label: m.main_copy_link(), click: () => clipboard.writeText(params.linkURL) }
                );
            }
            if (params.mediaType === 'image' && browserUrl(params.srcURL)) {
                if (items.length) items.push({ type: 'separator' });
                items.push({ label: m.main_copy_image(), click: () => contents.copyImageAt(params.x, params.y) });
                if (!this.#routed)
                    items.push({ label: m.main_save_image(), click: () => contents.downloadURL(params.srcURL) });
            }
            if (params.isEditable || params.selectionText) {
                if (items.length) items.push({ type: 'separator' });
                if (params.isEditable)
                    items.push({ label: m.main_cut(), enabled: params.editFlags.canCut, click: () => contents.cut() });
                items.push({ label: m.main_copy(), enabled: params.editFlags.canCopy, click: () => contents.copy() });
                if (params.isEditable)
                    items.push({
                        label: m.main_paste(),
                        enabled: params.editFlags.canPaste,
                        click: () => contents.paste(),
                    });
            }
            if (items.length)
                Menu.buildFromTemplate(items).popup({
                    window: this.windowFor(contents.id),
                    frame: params.frame ?? undefined,
                });
        });

        contents.setWindowOpenHandler(({ url, disposition }) => {
            const controlled = controlledPages.get(contents);
            if (controlled) {
                try {
                    controlled.popup(url);
                } catch {
                    // Deny the popup even if its notification cannot be delivered.
                }
                return { action: 'deny' };
            }
            const sourceTab = this.#tabs.find(tab => tab.view.webContents === contents);
            if (this.#routed) {
                // A page Chromium opens can run its opener's script before its WebRTC policy is set. A tab of our own has the policy first, and no opener.
                if (sourceTab && !this.#closingAll && /^https?:/.test(browserUrl(url) ?? ''))
                    setImmediate(() => {
                        if (!this.#closingAll && this.#tabs.includes(sourceTab))
                            this.#open(url, disposition !== 'background-tab', sourceTab.space);
                    });
                return { action: 'deny' };
            }
            if (sourceTab?.remoteRestricted) return { action: 'deny' };
            if (this.#remoteBlocked(contents, url)) return { action: 'deny' };
            if (this.#closingAll) return { action: 'deny' };
            // A page that is a file may open another file in a tab (a link with `target="_blank"` in a folder of pages), though not in a window; a web page may open no file.
            const localTab = disposition !== 'new-window' && localFileUrl(contents.getURL()) ? localFileUrl(url) : null;
            if (!browserUrl(url) && !localTab) {
                offerExternal(url);
                return { action: 'deny' };
            }
            if (disposition === 'new-window') {
                if (this.#popups.size >= 8) return { action: 'deny' };
                return {
                    action: 'allow',
                    createWindow: options =>
                        createBrowserPopup(this.#window, options, this.#session, url, (child, popup) => {
                            const id = child.id;
                            this.#popups.set(id, popup);
                            this.#secure(child);
                            child.once('destroyed', () => this.#popups.delete(id));
                        }),
                };
            }
            return {
                action: 'allow',
                createWindow: options => {
                    const existing = (options as typeof options & { webContents?: WebContents }).webContents;
                    const tab = this.#create(
                        existing,
                        disposition !== 'background-tab',
                        sourceTab?.space ?? this.#space,
                        existing && localTab ? localTab : undefined
                    );
                    if (!existing) setImmediate(() => void tab.view.webContents.loadURL(url).catch(() => undefined));
                    return tab.view.webContents;
                },
            };
        });
    }

    #remoteBlocked(contents: WebContents, url: string): boolean {
        const tab = this.#tabs.find(tab => tab.view.webContents === contents);
        return !!tab?.remoteRestricted && isRemoteLoopback(url);
    }

    /** The session request guard uses the actual web contents id, never an agent-supplied id. */
    blocksRemoteRequest(contentsId: number, url: string): boolean {
        const tab = this.#tabs.find(item => item.view.webContents.id === contentsId);
        return !!tab?.remoteRestricted && isRemoteLoopback(url);
    }

    get controlVisible(): boolean {
        return (this.#bounds !== null || this.previewShown) && this.#windowVisible();
    }

    /** Zooms the page one step along Chrome's levels, or back to 100%. Chromium keeps the level for the site, so its other tabs and the next visit have it too. */
    #zoom(contents: WebContents, step: 'in' | 'out' | 'reset'): void {
        if (contents.isDestroyed()) return;
        const percent = step === 'reset' ? 100 : stepZoomPercent(zoomPercent(contents.getZoomLevel()), step);
        contents.setZoomLevel(zoomLevel(percent));
    }

    /** Opens the find bar of a tab, or asks for its field again when it is open. */
    #openFind(tab: Tab): void {
        tab.findRequests += 1;
        tab.find ??= { text: '', ordinal: 0, matches: 0, requestId: 0 };
    }

    #find(tab: Tab, text: string, forward: boolean, findNext: boolean): void {
        const contents = tab.view.webContents;
        if (contents.isDestroyed()) return;
        const find = (tab.find ??= { text: '', ordinal: 0, matches: 0, requestId: 0 });
        find.text = text;
        if (text === '') {
            // `findInPage` takes no empty text: nothing is searched, and the page is cleared.
            contents.stopFindInPage('clearSelection');
            find.ordinal = 0;
            find.matches = 0;
            find.requestId = 0;
            return;
        }
        find.requestId = contents.findInPage(text, { forward, findNext, matchCase: false });
    }

    /** Closes the search of a tab and clears its matches from the page. */
    #endFind(tab: Tab): void {
        if (!tab.find) return;
        tab.find = undefined;
        if (!tab.view.webContents.isDestroyed()) tab.view.webContents.stopFindInPage('clearSelection');
    }

    /** The system print dialog for a page. */
    #print(contents: WebContents): void {
        if (contents.isDestroyed()) return;
        contents.print({}, () => undefined);
    }

    /** Sets what a tab's page is drawn at, or (with none) gives it back to the area. The layout of the view follows in `#show`. */
    #setViewport(tab: Tab, viewport: BrowserViewport | undefined): void {
        // A size given back while the page is a preview leaves it at the panel's size: the page is not laid out for the preview's few pixels even for a moment.
        const layout = this.#layout(tab, viewport);
        tab.emulation.set(viewport, layout?.scale ?? 1, layout?.drawn ?? viewport);
    }

    #new(url = 'about:blank'): void {
        if (this.#closingAll) throw new Error('Browser is closing');
        const safe = this.#userUrl(url);
        if (!safe) throw new Error('Invalid browser address');
        if (this.#space === null) throw new Error('No space is open');
        this.#open(safe, true, this.#space);
    }

    #open(url: string, activate: boolean, space: string | null): void {
        const tab = this.#create(undefined, activate, space);
        tab.savedUrl = url;
        void tab.view.webContents.loadURL(url).catch(() => undefined);
    }

    /** What the person may open here: files belong to this computer, so a routed tab takes web addresses only. */
    #userUrl(input: string): string | null {
        return this.#routed ? browserUrl(input) : browserUserUrl(input);
    }

    annotation(command: BrowserAnnotationCommand) {
        const tab = this.#tabs.find(item => item.id === command.tabId);
        const valid = () =>
            !!tab &&
            this.#tabs.includes(tab) &&
            tab.space === this.#space &&
            this.#selected === tab.id &&
            tab.error === null &&
            !tab.lazy &&
            !tab.view.webContents.isDestroyed() &&
            !this.agentState?.(tab.id) &&
            !this.#closingAll;
        return this.#annotations.command(
            command,
            tab
                ? {
                      contents: tab.view.webContents,
                      valid,
                      visible: () => valid() && tab.container.getVisible() && this.controlVisible,
                      pointerPosition: () => {
                          if (!valid() || !tab.container.getVisible() || !this.#window.isFocused()) return;
                          const cursor = screen.getCursorScreenPoint();
                          const window = this.#window.getContentBounds();
                          const page = tab.container.getBounds();
                          const x = cursor.x - window.x - page.x;
                          const y = cursor.y - window.y - page.y;
                          if (x < 0 || y < 0 || x >= page.width || y >= page.height) return;
                          const scale = tab.view.webContents.getZoomFactor() * this.agentInputScale(tab.id);
                          if (!Number.isFinite(scale) || scale <= 0) return;
                          return { x: x / scale, y: y / scale, visualScale: 1 / scale };
                      },
                  }
                : undefined
        );
    }

    annotationSpaceFromWindow(): boolean {
        const tab = this.#tabs.find(item => item.id === this.#selected);
        const contents = tab?.view.webContents;
        if (!contents || !this.#annotations.spaceFromWindow(contents, firstKeyRepeatDelay())) return false;
        // Move keyboard focus before a page click can split the held key across two views.
        if (!contents.isFocused()) contents.focus();
        return true;
    }

    annotationSpaceReleased(): void {
        const tab = this.#tabs.find(item => item.id === this.#selected);
        if (tab) this.#annotations.space(tab.view.webContents, false);
    }

    activeAnnotationChatChanged(chatId: string | null): void {
        this.#annotations.stopUnlessOwner(chatId);
    }

    execute(command: BrowserCommand): BrowserState {
        const tab = this.#tabs.find(item => item.id === this.#selected);
        switch (command.type) {
            case 'state':
                break;
            case 'revealOrOpen': {
                if (command.space !== this.#space) throw new Error('Browser space changed');
                const existing = command.id && this.#tabsOf(this.#space).find(item => item.id === command.id);
                if (existing) {
                    this.#selected = existing.id;
                    this.#activateSelected();
                } else this.#new(command.url);
                break;
            }
            case 'new': {
                // A file that is already open is shown again, loaded afresh, rather than opened a second time: it is what the person reopens after the file changed.
                const file = command.url ? localFileUrl(command.url) : null;
                const open = file
                    ? this.#tabsOf(this.#space).find(
                          item =>
                              withoutFragment(item.view.webContents.getURL() || item.savedUrl || '') ===
                              withoutFragment(file)
                      )
                    : undefined;
                if (open) {
                    this.#selected = open.id;
                    if (open.lazy) this.#activateSelected();
                    else open.view.webContents.reload();
                } else this.#new(command.url);
                break;
            }
            case 'select':
                if (this.#tabsOf(this.#space).some(item => item.id === command.id)) {
                    this.#selected = command.id;
                    this.#activateSelected();
                }
                break;
            case 'reopen': {
                if (command.space !== this.#space) break;
                const index = this.#closedTabs.findLastIndex(item => item.space === command.space);
                if (index >= 0) {
                    const [closed] = this.#closedTabs.splice(index, 1);
                    this.#new(closed.url);
                }
                break;
            }
            case 'close': {
                const closing = this.#tabsOf(this.#space).find(item => item.id === command.id);
                if (closing && !closing.view.webContents.isDestroyed()) {
                    const phase = this.agentState?.(closing.id)?.phase;
                    if (phase === 'active') break;
                    const contents = closing.view.webContents;
                    const url = this.#userUrl(contents.getURL() || closing.savedUrl || 'about:blank');
                    if (closing.space && url) this.#userClosing.set(contents.id, { space: closing.space, url });
                    closing.emulation.release();
                    if (phase === 'isolated') contents.close();
                    else contents.close({ waitForBeforeUnload: true });
                }
                break;
            }
            case 'agentPause':
            case 'agentResume':
            case 'agentDone':
                if (tab)
                    this.onAgentCommand?.(
                        tab.id,
                        command.type === 'agentPause' ? 'pause' : command.type === 'agentResume' ? 'resume' : 'done'
                    );
                break;
            case 'agentRetry':
            case 'agentClose':
                if (this.#tabsOf(this.#space).some(item => item.id === command.id))
                    this.onAgentCommand?.(command.id, command.type === 'agentRetry' ? 'retry' : 'close');
                break;
            case 'navigate': {
                if (tab) this.onAgentInput?.(tab.view.webContents);
                const url = this.#userUrl(command.url);
                if (!url) throw new Error('Invalid browser address');
                if (tab) {
                    void tab.view.webContents.loadURL(url).catch(() => undefined);
                } else this.#new(url);
                break;
            }
            case 'back':
                if (tab) this.onAgentInput?.(tab.view.webContents);
                if (tab?.view.webContents.navigationHistory.canGoBack())
                    tab.view.webContents.navigationHistory.goBack();
                break;
            case 'forward':
                if (tab) this.onAgentInput?.(tab.view.webContents);
                if (tab?.view.webContents.navigationHistory.canGoForward())
                    tab.view.webContents.navigationHistory.goForward();
                break;
            case 'reload':
                if (tab) this.onAgentInput?.(tab.view.webContents);
                tab?.view.webContents.reload();
                break;
            case 'stop':
                if (tab) this.onAgentInput?.(tab.view.webContents);
                tab?.view.webContents.stop();
                break;
            case 'zoom':
                // A zoom changes the page's layout under an agent that is working on it, as a key in the page does.
                if (tab) this.onAgentInput?.(tab.view.webContents);
                if (tab) this.#zoom(tab.view.webContents, command.step);
                break;
            case 'viewport':
                // A new size changes the page's layout under an agent that is working on it, as a zoom does.
                if (tab) this.onAgentInput?.(tab.view.webContents);
                if (tab) this.#setViewport(tab, command.viewport ?? undefined);
                break;
            case 'openFind':
                if (tab && tab.error === null) this.#openFind(tab);
                break;
            case 'find':
                if (tab && tab.error === null) this.#find(tab, command.text, command.forward, command.findNext);
                break;
            case 'stopFind':
                if (tab?.find) {
                    this.#endFind(tab);
                    // The bar's keys were the window's; the page gets them back, as when a find bar is closed in a browser.
                    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.focus();
                }
                break;
            case 'print':
                if (tab && tab.error === null) this.#print(tab.view.webContents);
                break;
            case 'bounds':
                if (command.preview && command.bounds) {
                    this.#bounds = null;
                    this.#preview = {
                        bounds: command.bounds,
                        tabId: command.previewTabId,
                        fillWidth: command.previewFillWidth,
                        legacy: true,
                    };
                    break;
                }
                if (this.#preview?.legacy) this.#preview = undefined;
                this.#bounds = command.bounds;
                if (command.bounds) this.#panelArea = { width: command.bounds.width, height: command.bounds.height };
                break;
            case 'previewBounds':
                this.#preview = command.bounds ? command : undefined;
                break;
            case 'space':
                this.setSpace(command.space);
                break;
        }
        this.#show();
        this.#emit();
        return this.state();
    }

    hasPages(): boolean {
        return this.#tabs.length > 0 || this.#popups.size > 0;
    }

    /**
     * A picture of the page that is on screen, as a `data:` address, for the window to draw in its place while something it draws above the page (a menu, a tooltip, a dialog) covers
     * it: a native view sits above everything the window draws, so it cannot be put under them, and without a picture it can only be hidden. Nothing when no page is shown.
     */
    async freeze(): Promise<string | null> {
        const tab = this.#tabs.find(item => item.id === this.#selected);
        if (
            !tab ||
            tab.backgroundWindow ||
            tab.space !== this.#space ||
            this.#bounds === null ||
            !tab.container.getVisible()
        )
            return null;
        const contents = tab.view.webContents;
        if (contents.isDestroyed()) return null;
        try {
            const image = await contents.capturePage();
            // The page that was asked for is not the one on screen any more: its picture would be a wrong one.
            if (
                image.isEmpty() ||
                tab.backgroundWindow ||
                this.#selected !== tab.id ||
                !this.#bounds ||
                !tab.container.getVisible()
            )
                return null;
            return image.toDataURL();
        } catch {
            return null;
        }
    }

    get closingAll(): boolean {
        return this.#closingAll;
    }

    /** Close every page through its beforeunload handler; a refusal keeps the window open. */
    closeAll(): Promise<boolean> {
        if (this.#closeAllTask) return this.#closeAllTask;
        this.#closingAll = true;
        this.#closedTabs.length = 0;
        this.#userClosing.clear();
        const run = async () => {
            const pages = [
                ...[...this.#popups.keys()]
                    .map(id => webContents.fromId(id))
                    .filter((item): item is WebContents => item !== undefined),
                ...this.#tabs.map(tab => tab.view.webContents),
            ];
            for (const contents of pages) {
                if (contents.isDestroyed()) continue;
                // Do not replace the waiter for an already pending agent close.
                if (this.#closeWaiters.has(contents.id)) return false;
                const closed = await new Promise<boolean>(resolve => {
                    const id = contents.id;
                    let settled = false;
                    const finish = (value: boolean) => {
                        if (settled) return;
                        settled = true;
                        clearTimeout(timer);
                        contents.removeListener('destroyed', destroyed);
                        this.#closeWaiters.delete(id);
                        resolve(value);
                    };
                    const destroyed = () => finish(true);
                    const timer = setTimeout(() => finish(false), 15_000);
                    this.#closeWaiters.set(id, () => finish(false));
                    contents.once('destroyed', destroyed);
                    try {
                        contents.close({ waitForBeforeUnload: true });
                    } catch {
                        finish(contents.isDestroyed());
                    }
                });
                if (!closed) return false;
            }
            return true;
        };
        const task = run().then(
            result => {
                this.#closeAllTask = undefined;
                if (!result) this.resumeAfterClose();
                return result;
            },
            error => {
                this.#closeAllTask = undefined;
                this.resumeAfterClose();
                throw error;
            }
        );
        this.#closeAllTask = task;
        return task;
    }

    /** Forgets the tabs that can be reopened: what the person cleared from the browser is not kept in a list. */
    forgetClosedTabs(): void {
        this.#closedTabs.length = 0;
        this.#userClosing.clear();
        this.#emit();
    }

    resumeAfterClose(): void {
        this.#closingAll = false;
        if (!this.#window.isDestroyed()) this.#show();
    }

    windowFor(contentsId: number): BaseWindow | undefined {
        const popup = this.#popups.get(contentsId);
        if (popup) return popup;
        return this.#tabs.some(tab => tab.view.webContents.id === contentsId) ? this.#window : undefined;
    }

    hide(): void {
        this.#annotations.stop();
        this.#bounds = null;
        this.#preview = undefined;
        this.#show();
    }

    /** Closes every page at once while the window stays open, and takes their views out of it. */
    retire(): void {
        const containers = this.#tabs.map(tab => tab.container);
        this.hide();
        this.dispose();
        if (this.#window.isDestroyed()) return;
        for (const container of containers) this.#window.contentView.removeChildView(container);
    }

    dispose(): void {
        this.#window.off('hide', this.#windowVisibilityChanged);
        this.#window.off('show', this.#windowVisibilityChanged);
        this.#window.off('minimize', this.#windowVisibilityChanged);
        this.#window.off('restore', this.#windowVisibilityChanged);
        this.#window.off('closed', this.#windowClosed);
        this.#closedTabs.length = 0;
        this.#userClosing.clear();
        this.#annotations.stop();
        setAnnotationSurfacePageVisible(this.#window, this, false);
        this.#closingAll = true;
        for (const tab of this.#tabs.splice(0)) {
            this.#releaseBackgroundTab(tab);
            if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
        }
        this.#selected = null;
        this.#notifyVisibilityWaiters();
    }
}
