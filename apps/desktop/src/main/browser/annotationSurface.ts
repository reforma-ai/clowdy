import path from 'node:path';
import { app, BrowserWindow, WebContentsView } from 'electron';

import { ANNOTATION_SURFACE } from '../../shared/annotationSurface';
import { APP_ORIGIN, isTrustedUrl } from '../security';
import { zoomBounds } from '../zoomBounds';

import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import type { AnnotationSurfaceAction, AnnotationSurfaceModel } from '../../shared/annotationSurface';
import type { BrowserBounds } from '../../shared/browser';

const URL = APP_ORIGIN + '/annotation-overlay.html';
type Entry = {
    parent: BrowserWindow;
    view?: WebContentsView;
    viewId?: number;
    pageVisible?: boolean;
    sheetOpen?: boolean;
    model?: AnnotationSurfaceModel;
    bounds?: BrowserBounds | null;
    ready: boolean;
    focused: boolean;
    offscreen?: boolean;
    modifiers?: (shift: boolean, forceElement: boolean) => void;
    releaseSpace?: () => void;
};
const entries = new Map<number, Entry>();
const children = new Map<number, Entry>();

function dispose(entry: Entry) {
    const view = entry.view;
    const viewId = entry.viewId;
    entry.view = undefined;
    entry.viewId = undefined;
    entry.model = undefined;
    entry.bounds = null;
    entry.ready = false;
    entry.focused = false;
    if (!view) return;
    if (viewId !== undefined) children.delete(viewId);
    if (!entry.parent.isDestroyed()) entry.parent.contentView.removeChildView(view);
    if (!view.webContents.isDestroyed()) view.webContents.close();
}

function update(entry: Entry) {
    const { parent, view, bounds, model } = entry;
    if (!view || parent.isDestroyed() || view.webContents.isDestroyed()) return;
    if (
        !bounds ||
        !model ||
        !entry.ready ||
        entry.pageVisible === false ||
        entry.sheetOpen ||
        parent.isMinimized() ||
        (!parent.isVisible() && !entry.offscreen)
    ) {
        if (view.getVisible()) view.setVisible(false);
        return;
    }
    const [width, height] = parent.getContentSize();
    const zoom = parent.webContents.getZoomFactor();
    const native = zoomBounds(bounds, zoom, width, height);
    if (view.webContents.getZoomFactor() !== zoom) view.webContents.setZoomFactor(zoom);
    const prior = view.getBounds();
    if (prior.x !== native.x || prior.y !== native.y || prior.width !== native.width || prior.height !== native.height)
        view.setBounds(native);
    if (parent.contentView.children.at(-1) !== view) parent.contentView.addChildView(view);
    const visible = native.width > 0 && native.height > 0;
    if (view.getVisible() !== visible) view.setVisible(visible);
    if (visible && !entry.focused && parent.isFocused()) {
        entry.focused = true;
        view.webContents.focus();
    }
}

export function attachAnnotationSurface(
    parent: BrowserWindow,
    modifiers?: Entry['modifiers'],
    releaseSpace?: Entry['releaseSpace']
) {
    const entry: Entry = { parent, ready: false, focused: false, modifiers, releaseSpace, pageVisible: true };
    const contentsId = parent.webContents.id;
    entries.set(contentsId, entry);
    const refresh = () => update(entry);
    parent.on('resize', refresh);
    parent.on('show', refresh);
    parent.on('hide', refresh);
    parent.on('restore', refresh);
    parent.on('minimize', refresh);
    parent.on('sheet-begin', () => {
        entry.sheetOpen = true;
        refresh();
    });
    parent.on('sheet-end', () => {
        entry.sheetOpen = false;
        refresh();
    });
    parent.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
        if (mainFrame && !inPlace) dispose(entry);
    });
    parent.once('closed', () => {
        entries.delete(contentsId);
        dispose(entry);
    });
}

export function setAnnotationSurfacePageVisible(parent: BrowserWindow, visible: boolean) {
    if (parent.isDestroyed() || !parent.webContents) return;
    const entry = entries.get(parent.webContents.id);
    if (entry && entry.pageVisible !== visible) {
        entry.pageVisible = visible;
        update(entry);
    }
}

async function create(entry: Entry, preload: string, offscreen = false) {
    const view = new WebContentsView({
        webPreferences: {
            preload,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            webviewTag: false,
            webSecurity: true,
            navigateOnDragDrop: false,
            backgroundThrottling: false,
            offscreen,
        },
    });
    entry.view = view;
    entry.viewId = view.webContents.id;
    entry.offscreen = offscreen;
    view.setBackgroundColor('#00000000');
    view.setVisible(false);
    entry.parent.contentView.addChildView(view);
    children.set(view.webContents.id, entry);
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    view.webContents.on('will-navigate', event => event.preventDefault());
    view.webContents.on('before-input-event', (_event, input) => {
        entry.modifiers?.(input.shift, process.platform === 'darwin' ? input.meta : input.control);
        if ((input.code === 'Space' || input.key === ' ') && input.type === 'keyUp') entry.releaseSpace?.();
    });
    try {
        await view.webContents.loadURL(URL);
    } catch (error) {
        // A deliberate cancel can close the local document before loadURL settles.
        if (entry.view !== view) return;
        dispose(entry);
        throw error;
    }
}

function trusted(event: IpcMainEvent | IpcMainInvokeEvent) {
    return event.senderFrame === event.sender.mainFrame && isTrustedUrl(event.senderFrame?.url, APP_ORIGIN);
}
function validModel(id: string, model: AnnotationSurfaceModel) {
    return (
        model &&
        model.id === id &&
        typeof model.text === 'string' &&
        model.text.length <= 4000 &&
        ['editing', 'pending', 'canSave', 'dark'].every(
            key => typeof model[key as keyof AnnotationSurfaceModel] === 'boolean'
        ) &&
        Number.isFinite(model.maxHeight) &&
        model.maxHeight >= 0 &&
        model.maxHeight <= 512 &&
        [model.status, model.error].every(
            value => value === undefined || (typeof value === 'string' && value.length <= 400)
        )
    );
}
function validBounds(bounds: BrowserBounds | null, parent: BrowserWindow) {
    if (bounds === null) return true;
    const [width, height] = parent.getContentSize();
    const zoom = parent.webContents.getZoomFactor();
    return (
        !!bounds &&
        [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isSafeInteger) &&
        bounds.x >= 0 &&
        bounds.y >= 0 &&
        bounds.width > 0 &&
        bounds.height > 0 &&
        bounds.x + bounds.width <= Math.ceil(width / zoom) &&
        bounds.y + bounds.height <= Math.ceil(height / zoom)
    );
}

export function registerAnnotationSurfaceIpc(
    ipc: IpcMain,
    preload = path.join(app.getAppPath(), 'dist/preload/annotationSurface.cjs'),
    offscreen = false
) {
    ipc.handle(
        ANNOTATION_SURFACE.set,
        async (event, id: string, model: AnnotationSurfaceModel | null, bounds: BrowserBounds | null) => {
            const entry = entries.get(event.sender.id);
            if (!entry || !trusted(event) || typeof id !== 'string' || id.length > 100)
                throw new Error('Untrusted sender');
            if (model === null) {
                if (entry.model?.id === id) dispose(entry);
                return;
            }
            if (!validModel(id, model) || !validBounds(bounds, entry.parent))
                throw new Error('Invalid annotation surface');
            if (entry.model && entry.model.id !== id) dispose(entry);
            const modelChanged = JSON.stringify(entry.model) !== JSON.stringify(model);
            entry.model = model;
            entry.bounds = bounds;
            if (!entry.view) await create(entry, preload, offscreen);
            if (entry.model?.id !== id) return;
            if (entry.ready && modelChanged) entry.view?.webContents.send(ANNOTATION_SURFACE.state, entry.model);
            update(entry);
        }
    );
    ipc.handle(ANNOTATION_SURFACE.ready, event => {
        const entry = children.get(event.sender.id);
        if (!entry || !trusted(event) || event.senderFrame?.url !== URL) throw new Error('Untrusted sender');
        entry.ready = true;
        update(entry);
        return entry.model ?? null;
    });
    ipc.on(ANNOTATION_SURFACE.action, (event, id: string, action: AnnotationSurfaceAction) => {
        const entry = children.get(event.sender.id);
        if (!entry || !trusted(event) || event.senderFrame?.url !== URL || entry.model?.id !== id || !action) return;
        if (
            action.type === 'text'
                ? typeof action.text === 'string' && action.text.length <= 4000
                : action.type === 'size'
                  ? Number.isFinite(action.height) && action.height > 0 && action.height <= 512
                  : ['save', 'cancel', 'delete'].includes(action.type)
        ) {
            if (!entry.parent.isDestroyed()) entry.parent.webContents.send(ANNOTATION_SURFACE.action, id, action);
        }
    });
}
