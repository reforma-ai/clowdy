import path from 'node:path';
import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { app, BaseWindow, WebContentsView, webContents } from 'electron';

import type { BrowserWindow, BrowserWindowConstructorOptions, Session, WebContents } from 'electron';
import type { BrowserPopupLocale } from '../../shared/browser';

type PopupOptions = BrowserWindowConstructorOptions & { webContents?: WebContents };
const toolbars = new Map<number, { page: WebContents; refreshLocale: () => void }>();
const HEIGHT = 44;

const toolbarPage = `<!doctype html><html><head><meta name="color-scheme" content="light dark"><style>
*{box-sizing:border-box}body{margin:0;font:13px system-ui;background:Canvas;color:CanvasText}form{height:44px;display:flex;align-items:center;gap:4px;padding:6px 8px}button{border:0;background:transparent;color:inherit;border-radius:6px;width:30px;height:30px;font-size:17px}button:hover{background:color-mix(in srgb,CanvasText 10%,transparent)}input{flex:1;min-width:0;height:30px;padding:0 9px;border:1px solid color-mix(in srgb,CanvasText 20%,transparent);border-radius:6px;background:Canvas;color:CanvasText}button:disabled{opacity:.4}
</style></head><body><form><button type="button" data-action="back">←</button><button type="button" data-action="forward">→</button><button type="button" data-action="reload">↻</button><input></form></body></html>`;

/** The toolbar is a separate WebContents and does not receive the renderer locale event. */
export function refreshBrowserPopupLocales(): void {
    for (const toolbar of toolbars.values()) toolbar.refreshLocale();
}

/** Commands from the popup toolbar apply only to its own page. */
export function popupAction(
    senderId: number,
    action: unknown,
    value: unknown,
    toUrl: (value: string) => string | null
): void {
    const contents = toolbars.get(senderId)?.page;
    if (!contents || contents.isDestroyed()) return;
    if (action === 'back' && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
    if (action === 'forward' && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
    if (action === 'reload') contents.reload();
    if (action === 'navigate' && typeof value === 'string' && value.length <= 8192) {
        const url = toUrl(value);
        if (url) void contents.loadURL(url).catch(() => undefined);
        else webContents.fromId(senderId)?.send('browser-popup-invalid', m.main_popup_invalid_address());
    }
}

/** Focus the address field of a popup that owns this page. */
export function focusPopupAddress(contentsId: number): boolean {
    for (const [toolbarId, { page }] of toolbars) {
        if (!page.isDestroyed() && page.id === contentsId) {
            const toolbar = webContents.fromId(toolbarId);
            if (toolbar && !toolbar.isDestroyed()) {
                toolbar.focus();
                toolbar.send('browser-popup-focus');
                return true;
            }
        }
    }
    return false;
}

/** A Chromium popup and a separate trusted toolbar share a native window, preserving window.opener. */
export function createBrowserPopup(
    parent: BrowserWindow,
    options: PopupOptions,
    session: Session,
    initialUrl: string,
    onContents: (contents: WebContents, window: BaseWindow) => void
): WebContents {
    const popup = new BaseWindow({
        parent,
        width: Math.max(320, Math.min(options.width ?? 520, 1200)),
        height: Math.max(240, Math.min(options.height ?? 700, 1000)),
        show: true,
    });
    const page = new WebContentsView(
        options.webContents
            ? { webContents: options.webContents }
            : {
                  webPreferences: {
                      session,
                      sandbox: true,
                      contextIsolation: true,
                      nodeIntegration: false,
                      webSecurity: true,
                  },
              }
    );
    const toolbar = new WebContentsView({
        webPreferences: {
            preload: path.join(app.getAppPath(), 'dist/preload/browserPopup.cjs'),
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
        },
    });
    popup.contentView.addChildView(page);
    popup.contentView.addChildView(toolbar);
    const updateTitle = () => popup.setTitle(page.webContents.getTitle() || m.main_popup_browser());
    const refreshLocale = () => {
        if (toolbar.webContents.isDestroyed() || page.webContents.isDestroyed()) return;
        toolbar.webContents.send('browser-popup-locale', {
            language: getLocale(),
            back: m.main_popup_back(),
            forward: m.main_popup_forward(),
            reload: m.main_reload(),
            address: m.main_popup_address(),
            placeholder: m.main_popup_address_placeholder(),
            invalidAddress: m.main_popup_invalid_address(),
        } satisfies BrowserPopupLocale);
        updateTitle();
    };
    toolbars.set(toolbar.webContents.id, { page: page.webContents, refreshLocale });
    onContents(page.webContents, popup);
    const resize = () => {
        const [width, height] = popup.getContentSize();
        toolbar.setBounds({ x: 0, y: 0, width, height: HEIGHT });
        page.setBounds({ x: 0, y: HEIGHT, width, height: Math.max(0, height - HEIGHT) });
    };
    popup.on('resize', resize);
    resize();
    const update = () => {
        if (!toolbar.webContents.isDestroyed() && !page.webContents.isDestroyed()) {
            toolbar.webContents.send('browser-popup-state', {
                url: page.webContents.getURL(),
                back: page.webContents.navigationHistory.canGoBack(),
                forward: page.webContents.navigationHistory.canGoForward(),
            });
            updateTitle();
        }
    };
    page.webContents.on('did-navigate', update);
    page.webContents.on('did-navigate-in-page', update);
    page.webContents.on('page-title-updated', update);
    toolbar.webContents.on('did-finish-load', () => {
        refreshLocale();
        update();
    });
    popup.on('close', event => {
        if (page.webContents.isDestroyed()) return;
        event.preventDefault();
        page.webContents.close({ waitForBeforeUnload: true });
    });
    const toolbarId = toolbar.webContents.id;
    popup.once('closed', () => {
        toolbars.delete(toolbarId);
        if (!toolbar.webContents.isDestroyed()) toolbar.webContents.close();
        if (!page.webContents.isDestroyed()) page.webContents.close();
    });
    page.webContents.once('destroyed', () => {
        if (!popup.isDestroyed()) popup.close();
    });
    void toolbar.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(toolbarPage)}`);
    if (!options.webContents)
        setImmediate(() => {
            if (!page.webContents.isDestroyed()) void page.webContents.loadURL(initialUrl).catch(() => undefined);
        });
    return page.webContents;
}
