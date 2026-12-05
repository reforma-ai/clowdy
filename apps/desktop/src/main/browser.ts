import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { clipboard, desktopCapturer, dialog, Menu, shell, View, WebContentsView, webContents } from 'electron';

import { IPC_CHANNELS } from '../shared/bridge';
import { externalBrowserUrl, externalFileUrl, isWebPage, localFileUrl } from '../shared/browser';
import { pickDisplaySource } from './browserCapture';
import { isRemoteLoopback } from './browserControlPolicy';
import { installBluetoothChooser, installBrowserDevices } from './browserDevices';
import { loadBrowserFavicon } from './browserFavicon';
import { createBrowserPopup, focusPopupAddress } from './browserPopup';

import type { BaseWindow, BrowserWindow, Session, WebContents } from 'electron';
import type { BrowserBounds, BrowserCommand, BrowserState, BrowserTabState } from '../shared/browser';
import type { SavedBrowserSession } from './browserSessionStore';

interface ControlledPageCallbacks {
    popup: (url: string) => void;
    download: (filename: string) => void;
    beforeUnload: () => boolean;
}

const controlledPages = new WeakMap<WebContents, ControlledPageCallbacks>();

/** Route native page events to the current agent lease, if one exists. */
export function registerControlledPage(contents: WebContents, callbacks: ControlledPageCallbacks): () => void {
    controlledPages.set(contents, callbacks);
    return () => {
        if (controlledPages.get(contents) === callbacks) controlledPages.delete(contents);
    };
}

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
}

/** Websites should see Chromium rather than an app-specific product identifier. */
export function browserUserAgent(value: string, applicationName: string): string {
    const product = `${applicationName.replace(/\s+/g, '')}/`;
    return value
        .split(' ')
        .filter(token => !token.startsWith('Electron/') && !token.startsWith(product))
        .join(' ');
}

/** Only web URLs and the empty starting page may be loaded into browser views. */
export function browserUrl(input: string): string | null {
    const value = input.trim();
    if (value === 'about:blank') return value;
    try {
        const url = new URL(value);
        if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname && !url.username && !url.password)
            return url.href;
        // Blob URLs inherit their creator's web origin and are used for client-side previews and downloads.
        if (url.protocol === 'blob:') {
            const origin = URL.parse(url.origin);
            if (origin && (origin.protocol === 'http:' || origin.protocol === 'https:')) return url.href;
        }
        return null;
    } catch {
        return null;
    }
}

/**
 * What the person chose to open: a web address, or a file of this computer. Only a command of the app's own window, its address bar and its Files tab, goes through
 * here; a page, a link and a redirect are held to `browserUrl`, so no web page opens a file.
 */
export function browserUserUrl(input: string): string | null {
    return browserUrl(input) ?? localFileUrl(input);
}

/** What the system is asked to do to open a tab outside the app, so the choice can be tried without it. */
export interface ExternalOpener {
    openExternal: (url: string) => Promise<void>;
    openPath: (path: string) => Promise<string>;
    /** The real path of a regular file (a link followed to what it points at), or null when it is not one, or is gone. */
    realFile: (path: string) => Promise<string | null>;
}

/**
 * Opens the address of a tab outside the app: a web address in the system's browser, or a web page that is a file of this computer in the program the system has for
 * `.html`, which is its browser. Anything else is refused, and so is a file whose real path (a link may point anywhere) is not a web page: the system opens what it
 * finds, and would run a program.
 */
export async function openTabExternally(address: string, system: ExternalOpener): Promise<void> {
    const web = externalBrowserUrl(address);

    if (web) {
        await system.openExternal(web);

        return;
    }

    const file = externalFileUrl(address);

    if (!file) throw new Error('Invalid external browser address');

    const real = await system.realFile(fileURLToPath(file));

    if (!real || !isWebPage(real)) throw new Error('This file is gone, or is not a web page');

    const failure = await system.openPath(real);

    if (failure) throw new Error(failure);
}

/** An address without its fragment, to tell whether two tabs show the same file. */
function withoutFragment(url: string): string {
    const hash = url.indexOf('#');
    return hash === -1 ? url : url.slice(0, hash);
}

const BROWSER_RADIUS = 12;

/** Native browser views belong to one app window and never receive its preload. */
export class BrowserViews {
    readonly #window: BrowserWindow;
    readonly #session: Session;
    readonly #notify: (state: BrowserState) => void;
    readonly #tabs: Tab[] = [];
    readonly #popups = new Map<number, BaseWindow>();
    readonly #closeWaiters = new Map<number, () => void>();
    #closingAll = false;
    #closeAllTask: Promise<boolean> | undefined;
    /** The space the window shows: its tabs are on show, the tabs of the other spaces are kept, hidden. */
    #space: string | null = null;
    /** The selected tab of the shown space. */
    #selected: string | null = null;
    /** The selected tab of each space that is not shown. */
    readonly #selection = new Map<string | null, string>();
    #bounds: BrowserBounds | null = null;
    onAgentInput?: (contents: WebContents) => void;
    onAgentCommand?: (id: string, command: 'pause' | 'resume' | 'done' | 'retry' | 'close') => void;
    agentState?: (id: string) => BrowserTabState['control'];

    registerControlledPage(contents: WebContents, callbacks: ControlledPageCallbacks): () => void {
        return registerControlledPage(contents, callbacks);
    }

    agentTab(
        space: string,
        existing?: string,
        attachSelected = false,
        activate = true
    ): { id: string; contents: WebContents } {
        if (this.#closingAll) throw new Error('Browser is closing');
        let tab = attachSelected
            ? this.#tabs.find(
                  item =>
                      item.id === this.#selected &&
                      item.space === space &&
                      localFileUrl(item.view.webContents.getURL()) !== null
              )
            : existing
              ? this.#tabs.find(item => item.id === existing && item.space === space)
              : undefined;
        if (attachSelected && !tab) throw new Error('No local page is selected');
        if (!tab) tab = this.#create(undefined, this.#space !== space || activate, space);
        else if (activate && this.#space === space) this.#selected = tab.id;
        if (this.#space === space && this.#selected === tab.id) this.#activateSelected();
        this.#show();
        this.#emit();
        return { id: tab.id, contents: tab.view.webContents };
    }

    agentVisible(id: string, space: string): boolean {
        return (
            this.#space === space &&
            this.#selected === id &&
            this.controlVisible &&
            this.#tabs.some(tab => tab.id === id && !tab.view.webContents.isDestroyed() && tab.error === null)
        );
    }

    selectAgentTab(id: string, space: string): void {
        if (this.#space !== space || !this.#tabs.some(tab => tab.id === id && tab.space === space)) return;
        this.#selected = id;
        this.#activateSelected();
        this.#show();
        this.#emit();
    }

    agentChanged(): void {
        this.#emit();
    }

    constructor(window: BrowserWindow, session: Session, notify: (state: BrowserState) => void) {
        this.#window = window;
        this.#session = session;
        this.#notify = notify;
        window.once('closed', () => this.dispose());
    }

    #tabsOf(space: string | null): Tab[] {
        return this.#tabs.filter(tab => tab.space === space);
    }

    /** The shown space's tabs. */
    state(): BrowserState {
        return {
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
                    control: this.agentState?.(id),
                    ...(tab.favicon && { favicon: tab.favicon }),
                };
            }),
            selectedId: this.#selected,
        };
    }

    #emit(): void {
        if (!this.#window.isDestroyed()) this.#notify(this.state());
    }

    /** Every tab of every space, and the tab each space has selected (by its index in `tabs`), for the saved session. */
    snapshot(): BrowserSnapshot {
        const chosen = new Map(this.#selection);
        if (this.#selected !== null) chosen.set(this.#space, this.#selected);
        const selected: Array<{ space: string | null; index: number }> = [];
        for (const [space, id] of chosen) {
            const index = this.#tabs.findIndex(tab => tab.id === id);
            if (index >= 0) selected.push({ space, index });
        }
        return {
            tabs: this.#tabs.map(tab => ({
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
        const created: Tab[] = [];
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

    #show(): void {
        for (const tab of this.#tabs) {
            const visible =
                tab.id === this.#selected && tab.space === this.#space && this.#bounds !== null && tab.error === null;
            tab.container.setVisible(visible);
            if (visible && this.#bounds) {
                const { width, height } = this.#bounds;
                tab.container.setBounds(this.#bounds);
                tab.mask.setBounds({ x: 0, y: -BROWSER_RADIUS, width, height: height + BROWSER_RADIUS });
                tab.view.setBounds({ x: 0, y: BROWSER_RADIUS, width, height });
            }
        }
    }

    #create(existing: WebContents | undefined, activate: boolean, space: string | null): Tab {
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
        const container = new View();
        const mask = new View();
        // A layer makes the rounded mask apply to the child WebContentsView. Its top
        // extends above the page, leaving the page's top corners square.
        mask.setBackgroundBlur(0);
        mask.setBorderRadius(BROWSER_RADIUS);
        container.addChildView(mask);
        mask.addChildView(view);
        const tab: Tab = { id: randomUUID(), view, container, mask, error: null, space };
        const contents = view.webContents;
        this.#tabs.push(tab);
        container.setVisible(false);
        this.#window.contentView.addChildView(container);
        if (space !== null && space === this.#space) {
            if (activate || this.#selected === null) this.#selected = tab.id;
        } else if (activate || !this.#selection.has(space)) this.#selection.set(space, tab.id);
        this.#secure(contents);
        contents.once('destroyed', () => {
            tab.faviconRequest?.abort();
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
            tab.error = 'Page stopped';
            this.#show();
            this.#emit();
        });
        contents.on('did-start-navigation', (_event, url, inPlace, mainFrame) => {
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

    #secure(contents: WebContents): void {
        installBluetoothChooser(contents, id => this.windowFor(id));
        let externalPrompt = false;
        const offerExternal = (target: string) => {
            const parsed = URL.parse(target);
            if (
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
                    buttons: ['Cancel', 'Open'],
                    defaultId: 0,
                    cancelId: 0,
                    message: 'Open another app?',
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
            // A page that is a file of this computer may link to another file, as a folder of pages does; a web page never may.
            if (localFileUrl(contents.getURL()) && localFileUrl(event.url)) return;
            if (!browserUrl(event.url) || this.#remoteBlocked(contents, event.url)) {
                event.preventDefault();
                offerExternal(event.url);
            }
        });
        contents.on('will-redirect', event => {
            if (!browserUrl(event.url) || this.#remoteBlocked(contents, event.url)) event.preventDefault();
        });
        contents.on('will-attach-webview', event => event.preventDefault());
        contents.on('before-mouse-event', (_event, input) => {
            if (['mouseDown', 'mouseUp', 'mouseWheel'].includes(input.type)) this.onAgentInput?.(contents);
            if (input.type === 'mouseDown' && !this.#window.isDestroyed())
                this.#window.webContents.send(IPC_CHANNELS.browserPagePointer);
        });
        contents.on('before-input-event', (event, input) => {
            this.onAgentInput?.(contents);
            if (input.type !== 'keyDown' || input.isAutoRepeat) return;
            const modifier = process.platform === 'darwin' ? input.meta : input.control;
            const key = input.key.toLowerCase();
            if (modifier && !input.alt && !input.shift && key === 'l') {
                event.preventDefault();
                if (!focusPopupAddress(contents.id) && !this.#window.isDestroyed()) {
                    this.#window.webContents.focus();
                    this.#window.webContents.send(IPC_CHANNELS.browserFocusAddress);
                }
            } else if (modifier && !input.alt && !input.shift && key === 't') {
                event.preventDefault();
                this.#new();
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
            const controlled = controlledPages.get(contents);
            if (controlled) {
                try {
                    if (controlled.beforeUnload()) event.preventDefault();
                } catch {
                    // A failed notification leaves navigation blocked without a native dialog.
                }
                return;
            }
            const window = this.windowFor(contents.id);
            if (!window || window.isDestroyed()) return;
            const response = dialog.showMessageBoxSync(window, {
                type: 'warning',
                buttons: ['Stay', 'Leave'],
                defaultId: 0,
                cancelId: 0,
                message: 'Leave this page?',
                detail: 'Changes you made may not be saved',
            });
            if (response === 1) event.preventDefault();
            else {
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
                    { label: 'Open link in new tab', click: () => this.#new(params.linkURL) },
                    ...(params.linkURL.startsWith('http:') || params.linkURL.startsWith('https:')
                        ? [
                              {
                                  label: 'Open link in system browser',
                                  click: () => void shell.openExternal(params.linkURL),
                              },
                          ]
                        : []),
                    { label: 'Copy link', click: () => clipboard.writeText(params.linkURL) }
                );
            }
            if (params.mediaType === 'image' && browserUrl(params.srcURL)) {
                if (items.length) items.push({ type: 'separator' });
                items.push(
                    { label: 'Copy image', click: () => contents.copyImageAt(params.x, params.y) },
                    { label: 'Save image', click: () => contents.downloadURL(params.srcURL) }
                );
            }
            if (params.isEditable || params.selectionText) {
                if (items.length) items.push({ type: 'separator' });
                if (params.isEditable)
                    items.push({ label: 'Cut', enabled: params.editFlags.canCut, click: () => contents.cut() });
                items.push({ label: 'Copy', enabled: params.editFlags.canCopy, click: () => contents.copy() });
                if (params.isEditable)
                    items.push({ label: 'Paste', enabled: params.editFlags.canPaste, click: () => contents.paste() });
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
            if (this.#tabs.find(tab => tab.view.webContents === contents)?.remoteRestricted) return { action: 'deny' };
            if (this.#remoteBlocked(contents, url)) return { action: 'deny' };
            if (this.#closingAll) return { action: 'deny' };
            // A page that is a file may open another file in a tab (a link with `target="_blank"` in a folder of pages), though not in a window; a web page may open no file.
            const localTab = disposition !== 'new-window' && localFileUrl(contents.getURL()) && localFileUrl(url);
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
                    const opener = this.#tabs.find(item => item.view.webContents === contents);
                    const tab = this.#create(existing, disposition !== 'background-tab', opener?.space ?? this.#space);
                    if (!existing) setImmediate(() => void tab.view.webContents.loadURL(url).catch(() => undefined));
                    return tab.view.webContents;
                },
            };
        });
    }

    #remoteBlocked(contents: WebContents, url: string): boolean {
        return !!this.#tabs.find(tab => tab.view.webContents === contents)?.remoteRestricted && isRemoteLoopback(url);
    }

    /** The session request guard uses the actual web contents id, never an agent-supplied id. */
    blocksRemoteRequest(contentsId: number, url: string): boolean {
        const tab = this.#tabs.find(item => item.view.webContents.id === contentsId);
        return !!tab?.remoteRestricted && isRemoteLoopback(url);
    }

    get controlVisible(): boolean {
        return (
            this.#bounds !== null &&
            !this.#window.isDestroyed() &&
            this.#window.isVisible() &&
            !this.#window.isMinimized() &&
            this.#window.webContents.mainFrame.visibilityState === 'visible'
        );
    }

    #new(url = 'about:blank'): void {
        if (this.#closingAll) throw new Error('Browser is closing');
        const safe = browserUserUrl(url);
        if (!safe) throw new Error('Invalid browser address');
        if (this.#space === null) throw new Error('No space is open');
        const tab = this.#create(undefined, true, this.#space);
        tab.savedUrl = safe;
        void tab.view.webContents.loadURL(safe).catch(() => undefined);
    }

    execute(command: BrowserCommand): BrowserState {
        const tab = this.#tabs.find(item => item.id === this.#selected);
        switch (command.type) {
            case 'state':
                break;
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
            case 'close': {
                const closing = this.#tabsOf(this.#space).find(item => item.id === command.id);
                if (closing && !closing.view.webContents.isDestroyed())
                    closing.view.webContents.close({ waitForBeforeUnload: true });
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
                const url = browserUserUrl(command.url);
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
                tab?.view.webContents.stop();
                break;
            case 'bounds':
                this.#bounds = command.bounds;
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

    get closingAll(): boolean {
        return this.#closingAll;
    }

    /** Close every page through its beforeunload handler; a refusal keeps the window open. */
    closeAll(): Promise<boolean> {
        if (this.#closeAllTask) return this.#closeAllTask;
        this.#closingAll = true;
        const run = async () => {
            const pages = [
                ...[...this.#popups.keys()]
                    .map(id => webContents.fromId(id))
                    .filter((item): item is WebContents => item !== undefined),
                ...this.#tabs.map(tab => tab.view.webContents),
            ];
            for (const contents of pages) {
                if (contents.isDestroyed()) continue;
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
                if (!result) this.#closingAll = false;
                return result;
            },
            error => {
                this.#closeAllTask = undefined;
                this.#closingAll = false;
                throw error;
            }
        );
        this.#closeAllTask = task;
        return task;
    }

    resumeAfterClose(): void {
        this.#closingAll = false;
    }

    windowFor(contentsId: number): BaseWindow | undefined {
        const popup = this.#popups.get(contentsId);
        if (popup) return popup;
        return this.#tabs.some(tab => tab.view.webContents.id === contentsId) ? this.#window : undefined;
    }

    hide(): void {
        this.#bounds = null;
        this.#show();
    }

    dispose(): void {
        this.#closingAll = true;
        for (const tab of this.#tabs.splice(0)) if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
        this.#selected = null;
    }
}

/** Ask before exposing capabilities to a site. Grants stay scoped to what the user allowed. */
export function installBrowserPermissions(
    session: Session,
    windowFor: (contentsId: number) => BaseWindow | undefined
): void {
    const granted = new Set<string>();
    const originOf = (url: string | undefined) => {
        const parsed = url && URL.parse(url);
        return parsed && (parsed.protocol === 'https:' || parsed.protocol === 'http:') ? parsed.origin : undefined;
    };
    const key = (origin: string, permission: string, scope = '') => `${origin}\0${permission}\0${scope}`;
    session.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
        if (permission === 'clipboard-sanitized-write') return true;
        if (permission === 'openExternal' || permission === 'display-capture' || permission === 'unknown') return false;
        const origin = originOf(details.securityOrigin ?? details.requestingUrl ?? requestingOrigin);
        if (!origin) return false;
        if (permission === 'hid' || permission === 'serial' || permission === 'usb') {
            const window = contents && windowFor(contents.id);
            return !!window && !window.isDestroyed();
        }
        if (permission === 'media') {
            const type = details.mediaType;
            return (type === 'audio' || type === 'video') && granted.has(key(origin, permission, type));
        }
        if (permission === 'fileSystem') {
            if (!details.filePath || !details.fileAccessType) return false;
            return granted.has(key(origin, permission, `${details.fileAccessType}\0${details.filePath}`));
        }
        return granted.has(key(origin, permission));
    });
    session.setPermissionRequestHandler((contents, permission, callback, details) => {
        if (permission === 'clipboard-sanitized-write') {
            callback(true);
            return;
        }
        const window = windowFor(contents.id);
        const origin = originOf(
            'securityOrigin' in details ? (details.securityOrigin ?? details.requestingUrl) : details.requestingUrl
        );
        if (!window || window.isDestroyed() || !origin || permission === 'unknown') {
            callback(false);
            return;
        }
        let message = `Allow ${permission}?`;
        let detail = origin;
        let keys = [key(origin, permission)];
        if (permission === 'media') {
            const types =
                'mediaTypes' in details
                    ? (details.mediaTypes?.filter(type => type === 'audio' || type === 'video') ?? [])
                    : [];
            keys = types.map(type => key(origin, permission, type));
            const labels = types.map(type => (type === 'audio' ? 'microphone' : 'camera'));
            message = `Allow access to ${labels.length ? labels.join(' and ') : 'camera or microphone'}?`;
        } else if (permission === 'fileSystem') {
            const path = 'filePath' in details ? details.filePath : undefined;
            const access = 'fileAccessType' in details ? details.fileAccessType : undefined;
            if (!path || (access !== 'readable' && access !== 'writable')) {
                callback(false);
                return;
            }
            keys = [key(origin, permission, `${access}\0${path}`)];
            message =
                access === 'writable'
                    ? 'Allow this site to change a file or folder?'
                    : 'Allow this site to read a file or folder?';
            detail = `${origin}\n${path}`;
        } else if (permission === 'openExternal') {
            const target = 'externalURL' in details ? details.externalURL : undefined;
            const parsed = target && target.length <= 8192 ? URL.parse(target) : undefined;
            if (!parsed || ['app:', 'file:', 'javascript:', 'data:'].includes(parsed.protocol)) {
                callback(false);
                return;
            }
            keys = [];
            message = 'Allow this site to open another app?';
            detail = `${origin}\n${target}`;
        } else if (permission === 'display-capture') {
            keys = [];
            message = 'Allow this site to capture your screen?';
        }
        if (keys.length > 0 && keys.every(value => granted.has(value))) {
            callback(true);
            return;
        }
        void dialog
            .showMessageBox(window, {
                type: 'question',
                buttons: ['Deny', 'Allow'],
                defaultId: 0,
                cancelId: 0,
                message,
                detail,
            })
            .then(
                result => {
                    if (result.response === 1) for (const value of keys) granted.add(value);
                    callback(result.response === 1);
                },
                () => callback(false)
            );
    });
    session.setDisplayMediaRequestHandler((request, callback) => {
        const frame = request.frame;
        const origin = originOf(request.securityOrigin);
        const contents = frame && webContents.fromFrame(frame);
        const window = contents && windowFor(contents.id);
        if (
            !frame ||
            frame.isDestroyed() ||
            !contents ||
            !window ||
            window.isDestroyed() ||
            !request.userGesture ||
            !request.videoRequested ||
            !origin ||
            originOf(frame.url) !== origin
        ) {
            callback(null);
            return;
        }
        const abort = new AbortController();
        const onNavigation = (event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
            if (event.frame === frame && !event.isSameDocument) abort.abort();
        };
        const onDestroyed = () => abort.abort();
        contents.on('did-start-navigation', onNavigation);
        contents.once('destroyed', onDestroyed);
        void desktopCapturer
            .getSources({ types: ['screen', 'window'], thumbnailSize: { width: 240, height: 150 } })
            .then(sources =>
                pickDisplaySource(
                    window,
                    origin,
                    sources,
                    process.platform === 'win32' && request.audioRequested,
                    abort.signal
                )
            )
            .then(
                choice => {
                    if (
                        !choice ||
                        frame.isDestroyed() ||
                        contents.isDestroyed() ||
                        window.isDestroyed() ||
                        originOf(frame.url) !== origin
                    ) {
                        callback(null);
                        return;
                    }
                    callback({ video: choice.source, ...(choice.shareAudio ? { audio: 'loopback' as const } : {}) });
                },
                () => callback(null)
            )
            .finally(() => {
                contents.off('did-start-navigation', onNavigation);
                contents.off('destroyed', onDestroyed);
            });
    });
    installBrowserDevices(session, windowFor);
    session.on('will-download', (event, item, contents) => {
        const controlled = controlledPages.get(contents);
        if (controlled) {
            event.preventDefault();
            try {
                controlled.download(item.getFilename());
            } catch {
                // The download remains cancelled if its notification fails.
            }
            return;
        }
        const window = windowFor(contents.id);
        if (!window || window.isDestroyed()) {
            event.preventDefault();
            return;
        }
        const path = dialog.showSaveDialogSync(window, { defaultPath: item.getFilename() });
        if (path) item.setSavePath(path);
        else event.preventDefault();
    });
}

/** Validate the renderer's commands before they reach native views. */
export function parseBrowserCommand(value: unknown, width: number, height: number): BrowserCommand {
    if (!value || typeof value !== 'object') throw new Error('Invalid browser command');
    const input = value as Record<string, unknown>;
    switch (input.type) {
        case 'state':
        case 'back':
        case 'forward':
        case 'reload':
        case 'stop':
            return { type: input.type };
        case 'new':
            if (input.url === undefined) return { type: 'new' };
            if (typeof input.url === 'string' && input.url.length <= 8192 && browserUserUrl(input.url))
                return { type: 'new', url: input.url };
            break;
        case 'navigate':
            if (typeof input.url === 'string' && input.url.length <= 8192 && browserUserUrl(input.url))
                return { type: 'navigate', url: input.url };
            break;
        case 'select':
        case 'close':
        case 'openExternal':
        case 'agentRetry':
        case 'agentClose':
            if (typeof input.id === 'string' && input.id.length <= 128) return { type: input.type, id: input.id };
            break;
        case 'agentPause':
        case 'agentResume':
        case 'agentDone':
            return { type: input.type };
        case 'space':
            if (input.space === null) return { type: 'space', space: null };
            if (typeof input.space === 'string' && input.space.length > 0 && input.space.length <= 128)
                return { type: 'space', space: input.space };
            break;
        case 'bounds': {
            if (input.bounds === null) return { type: 'bounds', bounds: null };
            if (!input.bounds || typeof input.bounds !== 'object') break;
            const bounds = input.bounds as Record<string, unknown>;
            const { x, y, width: w, height: h } = bounds;
            if (
                [x, y, w, h].every(n => typeof n === 'number' && Number.isSafeInteger(n)) &&
                (x as number) >= 0 &&
                (y as number) >= 0 &&
                (w as number) > 0 &&
                (h as number) > 0 &&
                (x as number) + (w as number) <= width &&
                (y as number) + (h as number) <= height
            )
                return {
                    type: 'bounds',
                    bounds: { x: x as number, y: y as number, width: w as number, height: h as number },
                };
            break;
        }
    }
    throw new Error('Invalid browser command');
}
