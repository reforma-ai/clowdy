import { randomUUID } from 'node:crypto';
import { clipboard, desktopCapturer, dialog, Menu, shell, View, WebContentsView, webContents } from 'electron';

import { IPC_CHANNELS } from '../shared/bridge';
import { pickDisplaySource } from './browserCapture';
import { isRemoteLoopback } from './browserControlPolicy';
import { installBluetoothChooser, installBrowserDevices } from './browserDevices';
import { loadBrowserFavicon } from './browserFavicon';
import { createBrowserPopup, focusPopupAddress } from './browserPopup';

import type { BaseWindow, BrowserWindow, Session, WebContents } from 'electron';
import type { BrowserBounds, BrowserCommand, BrowserState, BrowserTabState } from '../shared/browser';
import type { SavedBrowserSession } from './browserSessionStore';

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
    interrupted?: boolean;
    pendingUrl?: string;
    control?: { leaseId: string; chatId: string; remote: boolean; takingOver: boolean; disconnected?: boolean };
    remoteRestricted?: boolean;
}

export type NativeBrowserAction =
    | { type: 'open' | 'navigate'; url: string }
    | { type: 'inspect' | 'screenshot' }
    | { type: 'click'; x: number; y: number }
    | { type: 'type'; text: string }
    | { type: 'key'; key: string }
    | { type: 'scroll'; x: number; y: number; deltaX: number; deltaY: number };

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
    #selected: string | null = null;
    #bounds: BrowserBounds | null = null;
    #sendingInput = false;
    onTakeover?: (leaseId: string) => void;

    constructor(window: BrowserWindow, session: Session, notify: (state: BrowserState) => void) {
        this.#window = window;
        this.#session = session;
        this.#notify = notify;
        window.once('closed', () => this.dispose());
    }

    state(): BrowserState {
        return {
            tabs: this.#tabs.map((tab): BrowserTabState => {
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
                    ...(tab.favicon && { favicon: tab.favicon }),
                    ...(tab.interrupted && { interrupted: true }),
                    ...(tab.control && {
                        control: {
                            chatId: tab.control.chatId,
                            leaseId: tab.control.leaseId,
                            takingOver: tab.control.takingOver,
                            ...(tab.control.disconnected && { disconnected: true }),
                        },
                    }),
                };
            }),
            selectedId: this.#selected,
        };
    }

    #emit(): void {
        if (!this.#window.isDestroyed()) this.#notify(this.state());
    }

    /** Restore background tabs without contacting their sites until selected. */
    restore(saved: SavedBrowserSession): void {
        if (this.#tabs.length || this.#closingAll) return;
        for (const item of saved.tabs) {
            const tab = this.#create(undefined, false);
            tab.savedUrl = item.url;
            tab.savedTitle = item.title;
            tab.interrupted = item.interrupted;
            tab.error = item.interrupted ? 'interrupted' : null;
            tab.lazy = !item.interrupted;
        }
        this.#selected = this.#tabs[saved.selected]?.id ?? this.#tabs[0]?.id ?? null;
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
            const visible = tab.id === this.#selected && this.#bounds !== null && tab.error === null;
            tab.container.setVisible(visible);
            if (visible && this.#bounds) {
                const { width, height } = this.#bounds;
                tab.container.setBounds(this.#bounds);
                tab.mask.setBounds({ x: 0, y: -BROWSER_RADIUS, width, height: height + BROWSER_RADIUS });
                tab.view.setBounds({ x: 0, y: BROWSER_RADIUS, width, height });
            }
        }
    }

    #create(existing?: WebContents, activate = true): Tab {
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
        const tab: Tab = { id: randomUUID(), view, container, mask, error: null };
        const contents = view.webContents;
        this.#tabs.push(tab);
        container.setVisible(false);
        this.#window.contentView.addChildView(container);
        if (activate || this.#selected === null) this.#selected = tab.id;
        this.#secure(contents);
        contents.once('destroyed', () => {
            tab.faviconRequest?.abort();
            const index = this.#tabs.indexOf(tab);
            if (index < 0) return;
            let unexpectedLease: string | undefined;
            if (tab.control && !tab.control.takingOver) {
                tab.interrupted = true;
                tab.control.takingOver = true;
                tab.savedUrl = tab.pendingUrl || tab.savedUrl || 'about:blank';
                unexpectedLease = tab.control.leaseId;
            }
            const selected = this.#selected === tab.id;
            this.#tabs.splice(index, 1);
            if (selected) this.#selected = this.#tabs[Math.min(index, this.#tabs.length - 1)]?.id ?? null;
            if (unexpectedLease) this.onTakeover?.(unexpectedLease);
            if (!this.#window.isDestroyed()) {
                this.#window.contentView.removeChildView(container);
                if (tab.interrupted && !this.#closingAll) {
                    const replacement = this.#create(undefined, false);
                    replacement.savedUrl = tab.savedUrl;
                    replacement.savedTitle = tab.savedTitle;
                    replacement.interrupted = true;
                    replacement.error = 'interrupted';
                    if (selected) this.#selected = replacement.id;
                }
                if (!this.#closingAll) this.#activateSelected();
                this.#show();
                this.#emit();
            }
        });
        contents.on('did-start-loading', () => {
            if (tab.control?.takingOver) return;
            tab.error = null;
            tab.interrupted = false;
            this.#show();
            this.#emit();
        });
        contents.on('did-stop-loading', () => this.#emit());
        contents.on('render-process-gone', () => {
            if (tab.control) {
                this.#takeoverContents(contents);
                return;
            }
            tab.error = 'Page stopped';
            this.#show();
            this.#emit();
        });
        contents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
            if (mainFrame && !inPlace) {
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
                tab.favicon = favicon;
                this.#emit();
            });
        });
        contents.on('did-navigate', () => {
            if (tab.control?.takingOver) return;
            tab.savedUrl = contents.getURL();
            tab.pendingUrl = undefined;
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
            if (!browserUrl(event.url) || this.#remoteBlocked(contents, event.url) || this.#takingOver(contents)) {
                event.preventDefault();
                offerExternal(event.url);
            }
        });
        contents.on('will-redirect', event => {
            if (!browserUrl(event.url) || this.#remoteBlocked(contents, event.url) || this.#takingOver(contents))
                event.preventDefault();
        });
        contents.on('will-attach-webview', event => event.preventDefault());
        contents.on('before-mouse-event', (_event, input) => {
            if (!this.#sendingInput && input.type === 'mouseDown' && !this.#window.isDestroyed())
                this.#window.webContents.send(IPC_CHANNELS.browserPagePointer);
        });
        contents.on('before-input-event', (event, input) => {
            if (this.#sendingInput) return;
            // A modifier held before this tab gained focus can be released into it without a keydown.
            // Suppress that orphaned release so it cannot act on the page or interrupt the lease.
            if (
                input.type === 'keyUp' &&
                ['Meta', 'Control', 'Alt', 'Shift'].includes(input.key) &&
                this.#tabs.find(tab => tab.view.webContents === contents)?.control
            ) {
                event.preventDefault();
                return;
            }
            if (this.#takeoverContents(contents)) {
                event.preventDefault();
                return;
            }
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
        contents.on('before-mouse-event', (event, input) => {
            if (
                !this.#sendingInput &&
                (input.type === 'mouseDown' || input.type === 'mouseUp' || input.type === 'mouseWheel') &&
                this.#takeoverContents(contents)
            ) {
                event.preventDefault();
            }
        });
        contents.on('will-prevent-unload', event => {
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
            if (this.#tabs.find(tab => tab.view.webContents === contents)?.control) return { action: 'deny' };
            if (this.#tabs.find(tab => tab.view.webContents === contents)?.remoteRestricted) return { action: 'deny' };
            if (this.#remoteBlocked(contents, url)) return { action: 'deny' };
            if (this.#closingAll) return { action: 'deny' };
            if (!browserUrl(url)) {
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
                    const tab = this.#create(existing, disposition !== 'background-tab');
                    if (!existing) setImmediate(() => void tab.view.webContents.loadURL(url).catch(() => undefined));
                    return tab.view.webContents;
                },
            };
        });
    }

    #remoteBlocked(contents: WebContents, url: string): boolean {
        return !!this.#tabs.find(tab => tab.view.webContents === contents)?.remoteRestricted && isRemoteLoopback(url);
    }

    #takingOver(contents: WebContents): boolean {
        return !!this.#tabs.find(tab => tab.view.webContents === contents)?.control?.takingOver;
    }

    #takeoverContents(contents: WebContents): boolean {
        const control = this.#tabs.find(tab => tab.view.webContents === contents)?.control;
        if (!control) return false;
        if (!control.takingOver) {
            this.revokeControl(control.leaseId);
            this.onTakeover?.(control.leaseId);
        }
        return true;
    }

    /** CDP acknowledgement does not prove the page has finished handling input. */
    async #dispatchInput(
        contents: WebContents,
        method: 'Input.dispatchMouseEvent' | 'Input.dispatchKeyEvent',
        first: Record<string, unknown>,
        check: () => void,
        release?: Record<string, unknown>
    ): Promise<void> {
        const debug = contents.debugger;
        if (debug.isAttached()) throw new Error('Browser input is unavailable while DevTools is attached');
        debug.attach('1.3');
        const send = (params: Record<string, unknown>) => {
            // Electron emits before-input/mouse synchronously during sendCommand; keep the guard
            // only around that call, so real user input while its acknowledgement is pending revokes control.
            this.#sendingInput = true;
            try {
                return debug.sendCommand(method, params);
            } finally {
                this.#sendingInput = false;
            }
        };
        try {
            await send(first);
            check();
            if (release) await send(release);
        } catch (error) {
            // An interrupted dispatch cannot be fenced. Destroy the page before allowing takeover.
            this.#takeoverContents(contents);
            if (!contents.isDestroyed())
                await new Promise<void>(resolve => {
                    contents.once('destroyed', resolve);
                    contents.close();
                });
            throw error;
        } finally {
            if (!contents.isDestroyed() && debug.isAttached()) debug.detach();
        }
    }

    /** The session request guard uses the actual web contents id, never an agent-supplied id. */
    blocksRemoteRequest(contentsId: number, url: string): boolean {
        const tab = this.#tabs.find(item => item.view.webContents.id === contentsId);
        return !!tab?.control?.takingOver || (!!tab?.remoteRestricted && isRemoteLoopback(url));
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

    revokeControl(leaseId: string, disconnected = false): void {
        const tab = this.#tabs.find(item => item.control?.leaseId === leaseId);
        if (!tab?.control) return;
        tab.control.takingOver = true;
        if (disconnected) tab.control.disconnected = true;
        const contents = tab.view.webContents;
        if (!contents.isDestroyed()) {
            tab.savedUrl = tab.pendingUrl || contents.getURL() || tab.savedUrl || 'about:blank';
            tab.savedTitle = contents.getTitle() || tab.savedTitle;
            tab.interrupted = true;
            contents.close();
        }
        this.#emit();
    }

    releaseControl(leaseId: string): void {
        const tab = this.#tabs.find(item => item.control?.leaseId === leaseId);
        if (!tab?.control?.takingOver) return;
        // A daemon acknowledgement cannot release a live page. Destruction creates the replacement.
    }

    revokeOtherChats(chatId: string | null): void {
        for (const tab of this.#tabs) {
            if (tab.control && tab.control.chatId !== chatId) {
                const leaseId = tab.control.leaseId;
                this.revokeControl(leaseId);
                this.onTakeover?.(leaseId);
            }
        }
    }

    /** Actions always name a leased tab; selection never grants authority over another tab. */
    async controlAction(
        leaseId: string,
        chatId: string,
        action: NativeBrowserAction,
        remote: boolean,
        valid: () => boolean
    ): Promise<{ url: string; text?: string; image?: { mimeType: 'image/png'; data: string } }> {
        if (!valid()) throw new Error('Browser control was revoked');
        let tab = this.#tabs.find(item => item.control?.leaseId === leaseId);
        if (action.type === 'open') {
            if (!this.controlVisible) throw new Error('Browser tab is not visible');
            if (tab || this.#closingAll) throw new Error('Browser tab is unavailable');
            if (!browserUrl(action.url) || (remote && isRemoteLoopback(action.url)))
                throw new Error('Browser address is unavailable');
            tab = this.#create();
            tab.control = { leaseId, chatId, remote, takingOver: false };
            tab.remoteRestricted = remote;
            this.#show();
            this.#emit();
        }
        if (!tab || tab.control?.chatId !== chatId || tab.control.remote !== remote)
            throw new Error('Browser lease is unavailable');
        const target = tab;
        const contents = target.view.webContents;
        const check = () => {
            if (!valid() || target.control?.leaseId !== leaseId || target.control.takingOver || contents.isDestroyed())
                throw new Error('Browser control was revoked');
            if (this.#selected !== target.id || !this.controlVisible) throw new Error('Browser tab is not visible');
        };
        // macOS can occlude a shown window: isVisible() and the view bounds still look valid while Chromium has no surface.
        const checkVisible = () => {
            check();
            if (contents.mainFrame.visibilityState !== 'visible') throw new Error('Browser tab is not visible');
        };
        const waitForInitialVisibility = async () => {
            for (let attempt = 0; attempt < 20; attempt++) {
                check();
                if (contents.mainFrame.visibilityState === 'visible') return;
                if (attempt < 19) await new Promise(resolve => setTimeout(resolve, 50));
            }
            throw new Error('Browser tab is hidden or covered; bring the window to the front');
        };
        check();
        // A new view's initial blank document can report hidden until its first navigation has begun.
        if (action.type !== 'open') checkVisible();
        if (action.type === 'click' || action.type === 'scroll') {
            const { width, height } = target.view.getBounds();
            if (
                !Number.isInteger(action.x) ||
                !Number.isInteger(action.y) ||
                action.x < 0 ||
                action.y < 0 ||
                action.x >= width ||
                action.y >= height
            )
                throw new Error('Browser coordinates are outside the viewport');
        }
        if (action.type === 'open' || action.type === 'navigate') {
            const url = browserUrl(action.url);
            if (!url || (remote && isRemoteLoopback(url))) throw new Error('Browser address is unavailable');
            target.pendingUrl = url;
            await contents.loadURL(url);
            if (action.type === 'open') await waitForInitialVisibility();
            else checkVisible();
        } else if (action.type === 'click') {
            const point = { x: action.x, y: action.y, button: 'left', clickCount: 1 };
            await this.#dispatchInput(
                contents,
                'Input.dispatchMouseEvent',
                { ...point, type: 'mousePressed' },
                checkVisible,
                { ...point, type: 'mouseReleased' }
            );
            checkVisible();
        } else if (action.type === 'type') {
            await contents.insertText(action.text);
            checkVisible();
        } else if (action.type === 'key') {
            const parts = action.key.split('+');
            const key = parts.pop() ?? '';
            if (
                !/^[a-z0-9]$/i.test(key) &&
                ![
                    'Enter',
                    'Tab',
                    'Escape',
                    'Backspace',
                    'Delete',
                    'Home',
                    'End',
                    'PageUp',
                    'PageDown',
                    'ArrowLeft',
                    'ArrowRight',
                    'ArrowUp',
                    'ArrowDown',
                    'Space',
                ].includes(key)
            )
                throw new Error('Unsupported browser key');
            const modifiers: ('control' | 'meta' | 'alt' | 'shift')[] = [];
            const supported: Record<string, 'control' | 'meta' | 'alt' | 'shift'> = {
                Control: 'control',
                Ctrl: 'control',
                Meta: 'meta',
                Command: 'meta',
                Alt: 'alt',
                Shift: 'shift',
            };
            for (const part of parts) {
                const modifier = supported[part];
                if (!modifier || modifiers.includes(modifier)) throw new Error('Unsupported browser key modifier');
                modifiers.push(modifier);
            }
            const virtual: Record<string, number> = {
                Enter: 13,
                Tab: 9,
                Escape: 27,
                Backspace: 8,
                Delete: 46,
                Home: 36,
                End: 35,
                PageUp: 33,
                PageDown: 34,
                ArrowLeft: 37,
                ArrowUp: 38,
                ArrowRight: 39,
                ArrowDown: 40,
                Space: 32,
            };
            const keyCode = virtual[key] ?? key.toUpperCase().charCodeAt(0);
            const mask = modifiers.reduce((bits, part) => bits | { alt: 1, control: 2, meta: 4, shift: 8 }[part], 0);
            const text =
                !(mask & 7) && (key === 'Space' || /^[a-z0-9]$/i.test(key))
                    ? key === 'Space'
                        ? ' '
                        : mask & 8
                          ? key.toUpperCase()
                          : key
                    : undefined;
            const params = { key: key === 'Space' ? ' ' : key, windowsVirtualKeyCode: keyCode, modifiers: mask };
            await this.#dispatchInput(
                contents,
                'Input.dispatchKeyEvent',
                { ...params, type: 'keyDown', ...(text && { text }) },
                checkVisible,
                { ...params, type: 'keyUp' }
            );
            checkVisible();
        } else if (action.type === 'scroll') {
            await this.#dispatchInput(
                contents,
                'Input.dispatchMouseEvent',
                {
                    type: 'mouseWheel',
                    x: action.x,
                    y: action.y,
                    deltaX: action.deltaX,
                    deltaY: action.deltaY,
                },
                checkVisible
            );
            checkVisible();
        } else if (action.type === 'inspect') {
            const text: unknown = await contents.executeJavaScript(
                'document.body ? document.body.innerText.slice(0, 50000) : ""'
            );
            checkVisible();
            return { url: contents.getURL(), text: typeof text === 'string' ? text.slice(0, 50000) : '' };
        }
        if (action.type === 'open' || action.type === 'navigate' || action.type === 'screenshot') {
            if (this.#selected !== target.id || !this.#bounds) throw new Error('Browser tab is not visible');
            let image: Electron.NativeImage | undefined;
            for (let attempt = 0; attempt < 10; attempt++) {
                check();
                try {
                    image = await contents.capturePage();
                    break;
                } catch (error) {
                    if (
                        attempt === 9 ||
                        !(error instanceof Error) ||
                        !['UnknownVizError', 'Current display surface not available for capture'].includes(
                            error.message
                        )
                    )
                        throw error;
                    checkVisible();
                    await new Promise(resolve => setTimeout(resolve, 50));
                }
            }
            checkVisible();
            if (!image) throw new Error('Browser capture is unavailable');
            const size = image.getSize();
            if (!size.width || !size.height || size.width > 8000 || size.height > 8000)
                throw new Error('Browser capture is unavailable');
            const bytes = image.toPNG();
            if (!bytes.length || bytes.length > 3 * 1024 * 1024) throw new Error('Browser capture is too large');
            return { url: contents.getURL(), image: { mimeType: 'image/png', data: bytes.toString('base64') } };
        }
        return { url: contents.getURL() };
    }

    #new(url = 'about:blank'): void {
        if (this.#closingAll) throw new Error('Browser is closing');
        const safe = browserUrl(url);
        if (!safe) throw new Error('Invalid browser address');
        const tab = this.#create();
        tab.savedUrl = safe;
        void tab.view.webContents.loadURL(safe).catch(() => undefined);
    }

    execute(command: BrowserCommand): BrowserState {
        const tab = this.#tabs.find(item => item.id === this.#selected);
        if (tab?.control && ['navigate', 'back', 'forward', 'reload', 'stop'].includes(command.type)) {
            const leaseId = tab.control.leaseId;
            if (!tab.control.takingOver) {
                this.revokeControl(leaseId);
                this.onTakeover?.(leaseId);
            }
            throw new Error('Waiting for browser control to be released');
        }
        switch (command.type) {
            case 'state':
                break;
            case 'new':
                this.#new(command.url);
                break;
            case 'select':
                if (this.#tabs.some(item => item.id === command.id)) {
                    this.#selected = command.id;
                    this.#activateSelected();
                }
                break;
            case 'close': {
                const closing = this.#tabs.find(item => item.id === command.id);
                if (closing?.control) {
                    const leaseId = closing.control.leaseId;
                    if (!closing.control.takingOver) {
                        this.revokeControl(leaseId);
                        this.onTakeover?.(leaseId);
                    }
                    throw new Error('Waiting for browser control to be released');
                }
                if (closing && !closing.view.webContents.isDestroyed())
                    closing.view.webContents.close({ waitForBeforeUnload: true });
                break;
            }
            case 'takeover': {
                const controlled = this.#tabs.find(item => item.id === command.id && item.control);
                if (controlled?.control) {
                    const leaseId = controlled.control.leaseId;
                    this.revokeControl(leaseId);
                    this.onTakeover?.(leaseId);
                }
                break;
            }
            case 'navigate': {
                const url = browserUrl(command.url);
                if (!url) throw new Error('Invalid browser address');
                if (tab) {
                    void tab.view.webContents.loadURL(url).catch(() => undefined);
                } else this.#new(url);
                break;
            }
            case 'back':
                if (tab?.view.webContents.navigationHistory.canGoBack())
                    tab.view.webContents.navigationHistory.goBack();
                break;
            case 'forward':
                if (tab?.view.webContents.navigationHistory.canGoForward())
                    tab.view.webContents.navigationHistory.goForward();
                break;
            case 'reload':
                tab?.view.webContents.reload();
                break;
            case 'stop':
                tab?.view.webContents.stop();
                break;
            case 'bounds':
                this.#bounds = command.bounds;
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
        for (const tab of [...this.#tabs]) {
            if (tab.control && !tab.control.takingOver) {
                const leaseId = tab.control.leaseId;
                this.revokeControl(leaseId);
                this.onTakeover?.(leaseId);
            }
        }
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
            if (typeof input.url === 'string' && input.url.length <= 8192 && browserUrl(input.url))
                return { type: 'new', url: input.url };
            break;
        case 'navigate':
            if (typeof input.url === 'string' && input.url.length <= 8192 && browserUrl(input.url))
                return { type: 'navigate', url: input.url };
            break;
        case 'select':
        case 'close':
        case 'takeover':
            if (typeof input.id === 'string' && input.id.length <= 128) return { type: input.type, id: input.id };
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
