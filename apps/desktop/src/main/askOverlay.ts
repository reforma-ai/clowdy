import { screen } from 'electron';

import { IPC_CHANNELS } from '../shared/bridge';
import { attachContextMenu } from './contextMenu';
import { APP_ORIGIN, isTrustedUrl } from './security';
import { zoomBounds } from './zoomBounds';

import type { BrowserWindow, IpcMain, WebContents } from 'electron';
import type { BrowserBounds } from '../shared/browser';

export const ASK_OVERLAY_URL = `${APP_ORIGIN}/ask-overlay.html`;
export const ASK_OVERLAY_NAME = 'clowdy-ask-overlay';

interface Surface {
    child?: BrowserWindow;
    bounds: BrowserBounds | null;
    ignoreMouseEvents: boolean;
    focusHandled?: boolean;
    forwardModifiers?: boolean;
    timer?: ReturnType<typeof setTimeout>;
}

const SURFACE_PREFIX = 'clowdy-surface-';
const SURFACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface Entry {
    parent: BrowserWindow;
    child?: BrowserWindow;
    bounds: BrowserBounds | null;
    opening: boolean;
    sheetOpen: boolean;
    surfaces: Map<string, Surface>;
}
const entries = new Map<number, Entry>();

/** Route native commands and dialogs from the overlay to its app window. */
export function askOverlayOwner(window: BrowserWindow): BrowserWindow {
    for (const entry of entries.values()) {
        if (entry.child === window || [...entry.surfaces.values()].some(surface => surface.child === window))
            return entry.parent;
    }
    return window;
}

/** Only a registered app window may request a fixed same-origin child. */
export function allowAskOverlay(contents: WebContents, url: string, frameName: string) {
    const entry = entries.get(contents.id);
    if (!entry || url !== ASK_OVERLAY_URL) return undefined;
    const surfaceId = frameName.startsWith(SURFACE_PREFIX) ? frameName.slice(SURFACE_PREFIX.length) : undefined;
    if (surfaceId !== undefined) {
        if (!SURFACE_ID.test(surfaceId) || entry.surfaces.has(surfaceId) || entry.surfaces.size >= 50) return undefined;
        const surface: Surface = { bounds: null, ignoreMouseEvents: false };
        surface.timer = setTimeout(() => {
            if (!surface.child && entry.surfaces.get(surfaceId) === surface) entry.surfaces.delete(surfaceId);
        }, 10_000);
        entry.surfaces.set(surfaceId, surface);
    } else {
        if (frameName !== ASK_OVERLAY_NAME || entry.opening || entry.child) return undefined;
        entry.opening = true;
    }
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

function updateSurface(entry: Entry, child: BrowserWindow | undefined, targetBounds: BrowserBounds | null) {
    if (!child || child.isDestroyed() || entry.parent.isDestroyed()) return;
    if (!targetBounds || entry.sheetOpen || entry.parent.isMinimized() || !entry.parent.isVisible()) {
        child.hide();
        return;
    }
    const origin = entry.parent.getContentBounds();
    const zoom = entry.parent.webContents.getZoomFactor();
    const bounds = zoomBounds(targetBounds, zoom, origin.width, origin.height);
    if (bounds.width <= 0 || bounds.height <= 0) {
        child.hide();
        return;
    }
    child.webContents.setZoomFactor(zoom);
    child.setBounds({ ...bounds, x: origin.x + bounds.x, y: origin.y + bounds.y });
    if (!child.isVisible()) child.showInactive();
}

function update(entry: Entry) {
    updateSurface(entry, entry.child, entry.bounds);
    for (const surface of entry.surfaces.values()) updateSurface(entry, surface.child, surface.bounds);
}

export function attachAskOverlay(
    parent: BrowserWindow,
    annotationModifiers?: (shift: boolean, forceElement: boolean) => void
): void {
    const contentsId = parent.webContents.id;
    const entry: Entry = { parent, bounds: null, opening: false, sheetOpen: false, surfaces: new Map() };
    entries.set(contentsId, entry);
    parent.webContents.on('did-create-window', (child, details) => {
        const name = details?.frameName ?? (entry.opening ? ASK_OVERLAY_NAME : '');
        const id = name.startsWith(SURFACE_PREFIX) ? name.slice(SURFACE_PREFIX.length) : undefined;
        const surface = id === undefined ? undefined : entry.surfaces.get(id);
        if (surface) {
            clearTimeout(surface.timer);
            surface.timer = undefined;
            surface.child = child;
            child.setIgnoreMouseEvents(surface.ignoreMouseEvents, { forward: true });
            child.webContents.on('before-input-event', (_event, input) => {
                if (surface.forwardModifiers)
                    annotationModifiers?.(input.shift, process.platform === 'darwin' ? input.meta : input.control);
            });
        } else if (name === ASK_OVERLAY_NAME && entry.opening) {
            entry.opening = false;
            entry.child = child;
        } else {
            child.destroy();
            return;
        }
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
            if (surface && id && entry.surfaces.get(id) === surface) entry.surfaces.delete(id);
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
        if (mainFrame && !inPlace) {
            entry.child?.destroy();
            for (const surface of entry.surfaces.values()) {
                clearTimeout(surface.timer);
                surface.child?.destroy();
            }
            entry.surfaces.clear();
            entry.opening = false;
        }
    });
    parent.once('closed', () => {
        for (const surface of entry.surfaces.values()) {
            clearTimeout(surface.timer);
            surface.child?.destroy();
        }
        entry.surfaces.clear();
        entries.delete(contentsId);
    });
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
        entry.bounds = validateBounds(entry, input);
        update(entry);
    });
    ipcMain.handle(IPC_CHANNELS.surfaceOverlayBounds, (event, id: unknown, input: unknown, options: unknown) => {
        const entry = entries.get(event.sender.id);
        if (!entry || event.senderFrame !== event.sender.mainFrame || !isTrustedUrl(event.senderFrame?.url, APP_ORIGIN))
            throw new Error('Untrusted sender');
        if (typeof id !== 'string' || !SURFACE_ID.test(id)) throw new Error('Invalid overlay id');
        const surface = entry.surfaces.get(id);
        if (!surface) throw new Error('Unknown overlay');
        if (
            options !== undefined &&
            (typeof options !== 'object' ||
                options === null ||
                ['ignoreMouseEvents', 'focusOnShow'].some(key => {
                    const value = (options as Record<string, unknown>)[key];
                    return value !== undefined && typeof value !== 'boolean';
                }))
        )
            throw new Error('Invalid overlay options');
        surface.bounds = validateBounds(entry, input);
        if ((options as { focusOnShow?: boolean } | undefined)?.focusOnShow) surface.forwardModifiers = true;
        surface.ignoreMouseEvents =
            (options as { ignoreMouseEvents?: boolean } | undefined)?.ignoreMouseEvents ?? false;
        surface.child?.setIgnoreMouseEvents(surface.ignoreMouseEvents, { forward: true });
        updateSurface(entry, surface.child, surface.bounds);
        // An interactive comment composer opens in direct response to a selection.
        // Never activate an inactive app or refocus the child on later geometry updates.
        if (
            (options as { focusOnShow?: boolean } | undefined)?.focusOnShow &&
            !surface.focusHandled &&
            surface.bounds &&
            surface.child?.isVisible()
        ) {
            surface.focusHandled = true;
            if (entry.parent.isFocused() && !surface.ignoreMouseEvents) surface.child.focus();
        }
    });
}

function validateBounds(entry: Entry, input: unknown): BrowserBounds | null {
    if (input === null) return null;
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
    return bounds;
}
