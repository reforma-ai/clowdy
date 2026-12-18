import { screen, systemPreferences } from 'electron';

import { IPC_CHANNELS } from '../shared/bridge';
import { parseNativeActivityPopoverSize } from '../shared/nativeActivity';
import { attachContextMenu } from './contextMenu';
import { APP_ORIGIN, isTrustedUrl } from './security';

import type { BrowserWindow, IpcMain, Rectangle, WebContents, WindowOpenHandlerResponse } from 'electron';
import type { NativeActivityAnchor, NativeActivityPopoverSize } from '../shared/nativeActivity';

export const ACTIVITY_POPOVER_URL = `${APP_ORIGIN}/ask-overlay.html`;
export const ACTIVITY_POPOVER_NAME = 'clowdy-activity-popover';
export const WIN32_POPOVER_SHADOW_PAD = 20;
export const POPOVER_SHADOW_PAD = process.platform === 'darwin' ? 0 : WIN32_POPOVER_SHADOW_PAD;
const ANCHOR_GAP = 6;
const SCREEN_MARGIN = 8;
const BLUR_REOPEN_GUARD_MS = 200;
const OPEN_DURATION_MS = 200;
const FADE_DURATION_MS = 100;
const DEFAULT_SIZE: NativeActivityPopoverSize = { width: 288, height: 180 };

/** Positions the popover window inside `workArea` below or above `anchor`. */
export function computePopoverBounds(
    anchor: NativeActivityAnchor,
    contentSize: NativeActivityPopoverSize,
    workArea: Rectangle,
    shadowPad = POPOVER_SHADOW_PAD
): Rectangle {
    const width = contentSize.width + shadowPad * 2;
    const height = contentSize.height + shadowPad * 2;

    const rawX =
        anchor.source === 'notch'
            ? Math.round(anchor.x + anchor.width / 2 - width / 2)
            : Math.round(anchor.x + anchor.width - contentSize.width - shadowPad);

    const minX = workArea.x + SCREEN_MARGIN - shadowPad;
    const maxX = Math.max(minX, workArea.x + workArea.width - width + shadowPad - SCREEN_MARGIN);
    const x = Math.min(Math.max(rawX, minX), maxX);

    const anchorCenterY = anchor.y + anchor.height / 2;
    const workAreaCenterY = workArea.y + workArea.height / 2;
    const rawY =
        anchorCenterY <= workAreaCenterY
            ? Math.round(anchor.y + anchor.height + ANCHOR_GAP - shadowPad)
            : Math.round(anchor.y - ANCHOR_GAP - contentSize.height - shadowPad);

    const minY = workArea.y + ANCHOR_GAP - shadowPad;
    const maxY = Math.max(minY, workArea.y + workArea.height - height + shadowPad - ANCHOR_GAP);
    const y = Math.min(Math.max(rawY, minY), maxY);

    return { x, y, width, height };
}

/** Manages the single same-origin activity dropdown window shared by the tray icon and macOS notch wing. */
export class ActivityPopoverController {
    #owner: BrowserWindow | undefined;
    #child: BrowserWindow | undefined;
    #opening = false;
    #open = false;
    #openingFrame: ReturnType<typeof setTimeout> | undefined;
    #anchor: NativeActivityAnchor | undefined;
    #size: NativeActivityPopoverSize = DEFAULT_SIZE;
    #lastBlurAt = Number.NEGATIVE_INFINITY;
    #lastBlurSource: NativeActivityAnchor['source'] | undefined;

    constructor(
        private readonly actions: {
            onFallbackOpen: () => void;
            onOpenApp: (options?: { settings?: 'notifications' }) => void;
        },
        private readonly getWorkArea: (anchor: NativeActivityAnchor) => Rectangle = anchor =>
            screen.getDisplayMatching({
                x: Math.round(anchor.x),
                y: Math.round(anchor.y),
                width: Math.max(1, Math.round(anchor.width)),
                height: Math.max(1, Math.round(anchor.height)),
            }).workArea,
        private readonly now: () => number = Date.now
    ) {}

    get isOpen(): boolean {
        return this.#open;
    }

    isChild(window: BrowserWindow): boolean {
        return this.#child === window;
    }

    /** Route native menu and window lookups from the unparented popover back to its owning app window. */
    ownerOf(window: BrowserWindow): BrowserWindow {
        return this.#child === window && this.#owner && !this.#owner.isDestroyed() ? this.#owner : window;
    }

    attachOwner(window: BrowserWindow): void {
        if (this.#owner === window) return;
        this.dispose();
        this.#owner = window;
        window.webContents.on('did-create-window', (child, details) => {
            if (details?.frameName !== ACTIVITY_POPOVER_NAME) return;
            if (!this.#opening) {
                child.destroy();
                return;
            }
            this.#opening = false;
            this.#attachChild(child);
        });
        window.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
            if (mainFrame && !inPlace) this.dispose();
        });
        window.once('closed', () => {
            if (this.#owner === window) {
                this.dispose();
                this.#owner = undefined;
            }
        });
    }

    allowWindowOpen(contents: WebContents, url: string, frameName: string): WindowOpenHandlerResponse | undefined {
        if (!this.#owner || this.#owner.isDestroyed() || contents.id !== this.#owner.webContents.id) return undefined;
        if (url !== ACTIVITY_POPOVER_URL || frameName !== ACTIVITY_POPOVER_NAME) return undefined;
        if (this.#opening || (this.#child && !this.#child.isDestroyed())) return undefined;
        this.#opening = true;
        return {
            action: 'allow',
            overrideBrowserWindowOptions: {
                show: false,
                frame: false,
                transparent: true,
                hasShadow: process.platform === 'darwin',
                ...(process.platform === 'darwin' && { vibrancy: 'popover', visualEffectState: 'active' }),
                skipTaskbar: true,
                resizable: false,
                movable: false,
                minimizable: false,
                maximizable: false,
                fullscreenable: false,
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

    setContentSize(size: NativeActivityPopoverSize | null): void {
        if (size === null) {
            this.hide();
            return;
        }
        this.#size = size;
        if (this.#open && this.#anchor && this.#child && !this.#child.isDestroyed()) {
            this.#stopOpeningAnimation();
            this.#child.setBounds(computePopoverBounds(this.#anchor, this.#size, this.getWorkArea(this.#anchor)));
            if (process.platform === 'darwin') this.#child.invalidateShadow?.();
        }
    }

    toggle(anchor: NativeActivityAnchor): void {
        if (this.#open && this.#anchor?.source === anchor.source) {
            this.hide();
            return;
        }
        if (
            !this.#open &&
            this.#lastBlurSource === anchor.source &&
            this.now() - this.#lastBlurAt < BLUR_REOPEN_GUARD_MS
        ) {
            this.#lastBlurSource = undefined;
            return;
        }
        this.show(anchor);
    }

    show(anchor: NativeActivityAnchor): void {
        const child = this.#child;
        if (!child || child.isDestroyed()) {
            this.actions.onFallbackOpen();
            return;
        }
        this.#anchor = anchor;
        this.#open = true;
        this.#lastBlurSource = undefined;
        child.setAlwaysOnTop(true, 'pop-up-menu');
        child.setVisibleOnAllWorkspaces(true, {
            visibleOnFullScreen: true,
            ...(process.platform === 'darwin' && { skipTransformProcessType: true }),
        });
        const bounds = computePopoverBounds(anchor, this.#size, this.getWorkArea(anchor));
        this.#stopOpeningAnimation();
        if (process.platform === 'darwin' && !child.isVisible()) {
            this.#animateOpen(child, anchor, bounds);
        } else {
            child.setBounds(bounds);
            if (process.platform === 'darwin') child.invalidateShadow();
        }
        child.show();
        child.focus();
    }

    hide(): void {
        this.#open = false;
        this.#anchor = undefined;
        if (this.#child && !this.#child.isDestroyed() && this.#child.isVisible()) this.#child.hide();
        this.#stopOpeningAnimation();
    }

    #animateOpen(child: BrowserWindow, anchor: NativeActivityAnchor, bounds: Rectangle): void {
        // Resize the native window so the backdrop and WindowServer shadow follow the reveal.
        const { prefersReducedMotion } = systemPreferences.getAnimationSettings();
        const duration = prefersReducedMotion ? FADE_DURATION_MS : OPEN_DURATION_MS;
        const anchorX = anchor.x + anchor.width / 2;
        const originX = Math.max(0, Math.min(bounds.width, anchorX - bounds.x));
        const opensAbove = bounds.y < anchor.y;
        const start = performance.now();
        if (prefersReducedMotion) {
            child.setBounds(bounds);
            child.invalidateShadow();
        }

        const tick = () => {
            const progress = Math.min(1, (performance.now() - start) / duration);
            const remaining = (1 - progress) ** 3;
            if (!prefersReducedMotion) {
                const shrinkX = 0.1 * remaining;
                const shrinkHeight = Math.round(bounds.height * 0.24 * remaining);
                child.setBounds({
                    x: bounds.x + Math.round(originX * shrinkX),
                    y: bounds.y + (opensAbove ? shrinkHeight : 0),
                    width: bounds.width - Math.round(bounds.width * shrinkX),
                    height: bounds.height - shrinkHeight,
                });
                child.invalidateShadow();
            }
            child.setOpacity(1 - remaining);
            this.#openingFrame = progress < 1 ? setTimeout(tick, 16) : undefined;
        };
        tick();
    }

    #stopOpeningAnimation(): void {
        if (this.#openingFrame === undefined) return;
        clearTimeout(this.#openingFrame);
        this.#openingFrame = undefined;
        if (this.#child && !this.#child.isDestroyed()) this.#child.setOpacity(1);
    }

    registerIpc(ipcMain: IpcMain, trustedOrigin: string): void {
        const assertTrusted = (event: Electron.IpcMainInvokeEvent) => {
            if (
                !this.#owner ||
                this.#owner.isDestroyed() ||
                event.sender.id !== this.#owner.webContents.id ||
                event.senderFrame !== event.sender.mainFrame ||
                !isTrustedUrl(event.senderFrame?.url, trustedOrigin)
            )
                throw new Error('Untrusted activity popover sender');
        };
        ipcMain.handle(IPC_CHANNELS.activityPopoverSize, (event, value: unknown) => {
            assertTrusted(event);
            const parsed = parseNativeActivityPopoverSize(value);
            if (parsed === undefined) throw new Error('Invalid activity popover size');
            this.setContentSize(parsed);
        });
        ipcMain.handle(IPC_CHANNELS.activityPopoverHide, event => {
            assertTrusted(event);
            this.hide();
        });
        ipcMain.handle(IPC_CHANNELS.activityPopoverOpenApp, (event, value: unknown) => {
            assertTrusted(event);
            const settings =
                typeof value === 'object' &&
                value !== null &&
                (value as { settings?: unknown }).settings === 'notifications'
                    ? 'notifications'
                    : undefined;
            this.hide();
            this.actions.onOpenApp(settings ? { settings } : undefined);
        });
    }

    dispose(): void {
        this.#open = false;
        this.#anchor = undefined;
        this.#opening = false;
        this.#destroyChild();
    }

    #attachChild(child: BrowserWindow): void {
        this.#destroyChild();
        this.#child = child;
        attachContextMenu(child);
        let loaded = false;
        child.webContents.on('will-navigate', event => {
            if (!loaded && event.url === ACTIVITY_POPOVER_URL) {
                loaded = true;
                return;
            }
            event.preventDefault();
        });
        child.on('blur', () => {
            if (!this.#open) return;
            this.#lastBlurAt = this.now();
            this.#lastBlurSource = this.#anchor?.source;
            this.hide();
        });
        child.once('closed', () => {
            if (this.#child === child) {
                this.#child = undefined;
                this.hide();
            }
        });
    }

    #destroyChild(): void {
        this.#stopOpeningAnimation();
        if (this.#child && !this.#child.isDestroyed()) this.#child.destroy();
        this.#child = undefined;
    }
}
