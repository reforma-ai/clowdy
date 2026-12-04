import { IPC_CHANNELS } from '../shared/bridge';
import { APP_ORIGIN, isTrustedUrl } from './security';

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
    if (entry.bounds.x + entry.bounds.width > origin.width || entry.bounds.y + entry.bounds.height > origin.height) {
        child.hide();
        return;
    }
    child.setBounds({ ...entry.bounds, x: origin.x + entry.bounds.x, y: origin.y + entry.bounds.y });
    if (!child.isVisible()) child.showInactive();
}

export function attachAskOverlay(parent: BrowserWindow): void {
    const contentsId = parent.webContents.id;
    const entry: Entry = { parent, bounds: null, opening: false, sheetOpen: false };
    entries.set(contentsId, entry);
    parent.webContents.on('did-create-window', child => {
        entry.opening = false;
        entry.child = child;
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
        if (
            !bounds ||
            !['x', 'y', 'width', 'height'].every(key => Number.isSafeInteger(bounds[key as keyof BrowserBounds])) ||
            bounds.x < 0 ||
            bounds.y < 0 ||
            bounds.width <= 0 ||
            bounds.height <= 0 ||
            bounds.x + bounds.width > width ||
            bounds.y + bounds.height > height
        )
            throw new Error('Invalid overlay bounds');
        entry.bounds = bounds;
        update(entry);
    });
}
