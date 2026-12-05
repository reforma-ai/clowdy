import { screen } from 'electron';

import { IPC_CHANNELS } from '../shared/bridge';
import { attachContextMenu } from './contextMenu';
import { APP_ORIGIN, isTrustedUrl } from './security';
import { zoomBounds } from './zoomBounds';

import type { BrowserWindow, IpcMain, WebContents } from 'electron';
import type { BrowserBounds } from '../shared/browser';

export const ASK_OVERLAY_URL = `${APP_ORIGIN}/ask-overlay.html`;
export const ASK_OVERLAY_NAME = 'clowdy-ask-overlay';

interface Entry {
    parent: BrowserWindow;
    child?: BrowserWindow;
    bounds: BrowserBounds | null;
    opening: boolean;
    sheetOpen: boolean;
}
const entries = new Map<number, Entry>();

/** Route native commands and dialogs from the overlay to its app window. */
export function askOverlayOwner(window: BrowserWindow): BrowserWindow {
    for (const entry of entries.values()) if (entry.child === window) return entry.parent;
    return window;
}

/** Only a registered app window may request the single, fixed same-origin child. */
export function allowAskOverlay(contents: WebContents, url: string, frameName: string) {
    const entry = entries.get(contents.id);
    if (!entry || entry.opening || entry.child || url !== ASK_OVERLAY_URL || frameName !== ASK_OVERLAY_NAME)
        return undefined;
    entry.opening = true;
    return {
        action: 'allow' as const,
        overrideBrowserWindowOptions: {
            parent: entry.parent,
            show: false,
            frame: false,
            transparent: true,
            hasShadow: false,
            skipTaskbar: true,
            webPreferences: {
                preload: undefined,
                sandbox: true,
                contextIsolation: true,
                nodeIntegration: false,
                nodeIntegrationInSubFrames: false,
                nodeIntegrationInWorker: false,
                webviewTag: false,
                webSecurity: true,
                allowRunningInsecureContent: false,
                navigateOnDragDrop: false,
            },
        },
    };
}

function update(entry: Entry) {
    const child = entry.child;
    if (!child || child.isDestroyed() || entry.parent.isDestroyed()) return;
    if (!entry.bounds || entry.sheetOpen || entry.parent.isMinimized() || !entry.parent.isVisible()) {
        child.hide();
        return;
    }
    const origin = entry.parent.getContentBounds();
    const zoom = entry.parent.webContents.getZoomFactor();
    const bounds = zoomBounds(entry.bounds, zoom, origin.width, origin.height);
    if (bounds.width <= 0 || bounds.height <= 0) {
        child.hide();
        return;
    }
    child.webContents.setZoomFactor(zoom);
    child.setBounds({ ...bounds, x: origin.x + bounds.x, y: origin.y + bounds.y });
    if (!child.isVisible()) child.showInactive();
}

export function attachAskOverlay(parent: BrowserWindow): void {
    const contentsId = parent.webContents.id;
    const entry: Entry = { parent, bounds: null, opening: false, sheetOpen: false };
    entries.set(contentsId, entry);
    parent.webContents.on('did-create-window', child => {
        entry.opening = false;
        entry.child = child;
        attachContextMenu(child);
        let loaded = false;
        child.webContents.on('will-navigate', event => {
            if (!loaded && event.url === ASK_OVERLAY_URL) {
                loaded = true;
                return;
            }
            event.preventDefault();
        });
        child.once('closed', () => {
            if (entry.child === child) entry.child = undefined;
        });
        update(entry);
    });
    parent.on('sheet-begin', () => {
        entry.sheetOpen = true;
        update(entry);
    });
    parent.on('sheet-end', () => {
        entry.sheetOpen = false;
        update(entry);
    });
    parent.on('move', () => update(entry));
    parent.on('resize', () => update(entry));
    parent.on('minimize', () => update(entry));
    parent.on('restore', () => update(entry));
    parent.on('show', () => update(entry));
    parent.on('hide', () => update(entry));
    parent.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
        if (mainFrame && !inPlace) entry.child?.destroy();
    });
    parent.once('closed', () => entries.delete(contentsId));
}

/** Geometry is relative to the app content and limited to that window. */
export function registerAskOverlayIpc(ipcMain: IpcMain): void {
    ipcMain.on(IPC_CHANNELS.askOverlayCursor, event => {
        const entry = entries.get(event.sender.id);
        if (
            !entry ||
            !entry.child ||
            entry.child.isDestroyed() ||
            entry.parent.isDestroyed() ||
            !entry.parent.isVisible() ||
            entry.parent.isMinimized() ||
            !entry.child.isVisible() ||
            (!entry.parent.isFocused() && !entry.child.isFocused()) ||
            event.senderFrame !== event.sender.mainFrame ||
            !isTrustedUrl(event.senderFrame?.url, APP_ORIGIN)
        ) {
            event.returnValue = null;
            return;
        }
        event.returnValue = { ...screen.getCursorScreenPoint(), zoom: entry.parent.webContents.getZoomFactor() };
    });
    ipcMain.handle(IPC_CHANNELS.askOverlayBounds, (event, input: unknown) => {
        const entry = entries.get(event.sender.id);
        if (!entry || event.senderFrame !== event.sender.mainFrame || !isTrustedUrl(event.senderFrame?.url, APP_ORIGIN))
            throw new Error('Untrusted sender');
        if (input === null) {
            entry.bounds = null;
            update(entry);
            return;
        }
        const bounds = input as BrowserBounds;
        const [width, height] = entry.parent.getContentSize();
        const zoom = entry.parent.webContents.getZoomFactor();
        if (
            !bounds ||
            !['x', 'y', 'width', 'height'].every(key => Number.isSafeInteger(bounds[key as keyof BrowserBounds])) ||
            bounds.x < 0 ||
            bounds.y < 0 ||
            bounds.width <= 0 ||
            bounds.height <= 0 ||
            bounds.x + bounds.width > Math.ceil(width / zoom) ||
            bounds.y + bounds.height > Math.ceil(height / zoom)
        )
            throw new Error('Invalid overlay bounds');
        entry.bounds = bounds;
        update(entry);
    });
}
