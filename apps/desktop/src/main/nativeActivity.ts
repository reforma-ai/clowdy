import path from 'node:path';
import * as m from '@clowdy/i18n/messages';
import { app, Menu, nativeImage, nativeTheme, Tray } from 'electron';

import {
    type ActivityIndicatorItem,
    encodePng,
    nativeActivityLabel,
    renderActivityBadge,
    rowStatus,
    topIslandIndicators,
} from './nativeActivityBadge';
import { NATIVE_ACTIVITY_ICON } from './nativeActivityIcon';

import type { MenuItemConstructorOptions } from 'electron';
import type {
    NativeActivityAnchor,
    NativeActivityCapabilities,
    NativeActivityNotification,
    NativeActivitySnapshot,
    NativeActivityTarget,
} from '../shared/nativeActivity';
import type { BadgeLook, MenuBarAppearance } from './nativeActivityBadge';

/** The real brand foreground is a template on macOS, so macOS chooses contrast independently of the app theme. */
function idleTrayIcon(darkInk: boolean) {
    const image = nativeImage.createFromDataURL(NATIVE_ACTIVITY_ICON);
    if (process.platform === 'darwin') {
        const template = nativeImage.createEmpty();
        template.addRepresentation({ scaleFactor: 2, buffer: image.toPNG() });
        template.setTemplateImage(true);
        return template;
    }
    if (!darkInk) return image;
    const size = image.getSize();
    const bgra = Buffer.from(image.toBitmap());
    for (let offset = 0; offset + 3 < bgra.length; offset += 4) {
        if (bgra[offset + 3] === 0) continue;
        bgra[offset] = 255;
        bgra[offset + 1] = 255;
        bgra[offset + 2] = 255;
    }
    return nativeImage.createFromBitmap(bgra, { width: size.width, height: size.height, scaleFactor: 2 });
}

/** The mark and up to two highest-priority nonzero counters, at 1x and 2x so it stays sharp on any display. */
function badgeImage(counts: NativeActivitySnapshot['counts'], look: BadgeLook) {
    const image = nativeImage.createEmpty();
    for (const scaleFactor of [1, 2] as const) {
        const badge = renderActivityBadge(counts, scaleFactor, look);
        if (!badge) return;
        image.addRepresentation({ scaleFactor, buffer: encodePng(badge.width, badge.height, badge.rgba) });
    }
    if (look === 'template') image.setTemplateImage(true);
    return image;
}

export type StatusAppearanceAddon = {
    watch: (listener: (appearance: MenuBarAppearance) => void) => (() => void) | undefined;
};

export interface NotchWingController {
    update: (payload: { visible: boolean; idle: boolean; indicators: ActivityIndicatorItem[] }) => void;
    notify?: (notification: NativeActivityNotification) => boolean;
    dispose: () => void;
}

export interface NotchActivityAddon {
    hasNotch: () => boolean;
    create: (callbacks: {
        onClick: (anchor: { x: number; y: number; width: number; height: number }) => void;
        onRightClick: (anchor: { x: number; y: number; width: number; height: number }) => void;
        onNotificationClick?: (target: { projectId: string; chatId: string }) => void;
        onAvailabilityChange: (available: boolean) => void;
    }) => NotchWingController;
}

export interface LiveActivityUpdatePayload {
    visible: boolean;
    working: number;
    unread: number;
    attention: number;
    drafts: number;
    headline: string;
    entriesJson: string;
}

export interface LiveActivityNotifyPayload {
    kind: 'completion' | 'attention' | 'failure';
    title: string;
    body: string;
    projectName?: string;
    projectHue: number;
    projectPersonal: boolean;
    projectId: string;
    chatId: string;
    working: number;
    unread: number;
    attention: number;
    drafts: number;
    headline: string;
    entriesJson: string;
}

export interface LiveActivityAddon {
    isAvailable: () => boolean;
    update: (payload: LiveActivityUpdatePayload) => void;
    notify?: (payload: LiveActivityNotifyPayload) => boolean;
    watchAvailability?: (listener: (available: boolean) => void) => (() => void) | undefined;
    dismiss?: (source: 'alert' | 'island') => void;
    end: (blocking?: boolean) => void;
}

/** `native/statusAppearance.mm`. Missing or failing (a build without it, an AppKit that refuses) leaves the appearance
 * unknown, and the badge is then a monochrome template rather than a guess from a theme. */
function loadStatusAppearance(): StatusAppearanceAddon | undefined {
    if (process.platform !== 'darwin') return;
    try {
        return require(
            app.isPackaged
                ? path.join(process.resourcesPath, 'status-appearance.node')
                : path.join(app.getAppPath(), 'runtime', `darwin-${process.arch}`, 'status-appearance.node')
        ) as StatusAppearanceAddon;
    } catch (error) {
        console.warn('Menu bar appearance is unavailable; the badge is a monochrome template:', error);
    }
}

/** `native/notchActivity.mm`. Returns undefined on non-macOS or when the native addon was not built. */
function loadNotchActivity(): NotchActivityAddon | undefined {
    if (process.platform !== 'darwin') return;
    try {
        return require(
            app.isPackaged
                ? path.join(process.resourcesPath, 'notch-activity.node')
                : path.join(app.getAppPath(), 'runtime', `darwin-${process.arch}`, 'notch-activity.node')
        ) as NotchActivityAddon;
    } catch (error) {
        console.warn('Notch activity wing is unavailable; falling back to the menu bar tray:', error);
    }
}

/** `native/live-activity/liveActivityBridge.mm`. Available only in packaged macOS 27.3+ builds with `.appex`. */
function loadLiveActivity(): LiveActivityAddon | undefined {
    if (process.platform !== 'darwin') return;
    try {
        return require(
            app.isPackaged
                ? path.join(process.resourcesPath, 'live-activity.node')
                : path.join(app.getAppPath(), 'runtime', `darwin-${process.arch}`, 'live-activity.node')
        ) as LiveActivityAddon;
    } catch {
        return undefined;
    }
}

const ENTRY_RANK = { attention: 0, inside: 1, unread: 2, working: 3, idle: 4 } as const;

function liveActivityEntriesJson(groups: NativeActivitySnapshot['groups']): string {
    const flattened = groups.flatMap(group =>
        group.entries.flatMap(entry => {
            const status = rowStatus(entry);
            if (!status) return [];
            return [
                {
                    id: entry.id,
                    projectId: entry.target.projectId,
                    chatId: entry.target.chatId,
                    title: entry.title,
                    kind: entry.kind ?? 'chat',
                    engine: entry.engine ?? '',
                    depth: entry.depth,
                    project: group.name,
                    projectHue: group.icon?.hue ?? -1,
                    projectPersonal: group.icon?.personal ?? false,
                    status,
                    draft: false,
                    rank: ENTRY_RANK[status],
                },
            ];
        })
    );
    flattened.sort((a, b) => a.rank - b.rank);
    return JSON.stringify(
        flattened
            .slice(0, 4)
            .map(
                ({
                    id,
                    projectId,
                    chatId,
                    title,
                    kind,
                    engine,
                    depth,
                    project,
                    projectHue,
                    projectPersonal,
                    status,
                    draft,
                }) => ({
                    id,
                    projectId,
                    chatId,
                    title,
                    kind,
                    engine,
                    depth,
                    project,
                    projectHue,
                    projectPersonal,
                    status,
                    draft,
                })
            )
    );
}

/** The window retains its renderer while hidden; it remains the sole owner of unread and draft state. */
export class NativeActivity {
    #tray: Tray | undefined;
    #notch: NotchWingController | undefined;
    #notchAddonLoaded = false;
    #notchAddonCache: NotchActivityAddon | undefined;
    #liveAddonLoaded = false;
    #liveAddonCache: LiveActivityAddon | undefined;
    #islandActive = false;
    #contextMenu: Menu | undefined;
    #snapshot: NativeActivitySnapshot | undefined;
    /** What the tray image shows, so an unchanged badge is not redrawn. */
    #shown: string | undefined;
    #appearance: MenuBarAppearance | undefined;
    #stopWatching: (() => void) | undefined;
    #stopThemeWatch: (() => void) | undefined;
    #stopLiveAvailabilityWatch: (() => void) | undefined;

    constructor(
        private readonly actions: {
            open: (target?: NativeActivityTarget) => void;
            openNotification?: (target: { projectId: string; chatId: string }) => void;
            openSettings?: () => void;
            togglePopover?: (anchor: NativeActivityAnchor) => void;
            hidePopover?: () => void;
            onCapabilitiesChange?: (capabilities: NativeActivityCapabilities) => void;
            quit: () => void;
        },
        private readonly loadAddon: () => StatusAppearanceAddon | undefined = loadStatusAppearance,
        private readonly loadNotchAddon: () => NotchActivityAddon | undefined = loadNotchActivity,
        private readonly loadLiveActivityAddon: () => LiveActivityAddon | undefined = loadLiveActivity
    ) {}

    capabilities(): NativeActivityCapabilities {
        this.#ensureLiveAvailabilityWatch();
        return {
            tray: true,
            notch: this.#hasNotch(),
            dynamicIsland: this.#hasDynamicIsland(),
        };
    }

    notify(notification: NativeActivityNotification): boolean {
        const snapshot = this.#snapshot;
        if (!snapshot?.enabled) return false;
        const desired = snapshot.placement ?? 'menu-bar';
        if (desired === 'dynamic-island') {
            const liveAddon = this.#resolveLiveActivityAddon();
            let islandAvailable = false;
            if (liveAddon) {
                try {
                    islandAvailable = liveAddon.isAvailable();
                } catch {
                    islandAvailable = false;
                }
            }
            if (islandAvailable && liveAddon?.notify) {
                const headline =
                    snapshot.status === 'ready'
                        ? nativeActivityLabel(snapshot.counts)
                        : snapshot.status === 'loading'
                          ? m.main_clowdy_loading_activity()
                          : m.main_clowdy_activity_unavailable();
                try {
                    return liveAddon.notify({
                        kind: notification.kind ?? 'completion',
                        title: notification.title,
                        body: notification.body,
                        ...(notification.projectName && { projectName: notification.projectName }),
                        projectHue: notification.projectIcon?.hue ?? -1,
                        projectPersonal: notification.projectIcon?.personal ?? false,
                        projectId: notification.projectId,
                        chatId: notification.chatId,
                        working: snapshot.counts.working,
                        unread: snapshot.counts.unread,
                        attention: snapshot.counts.attention,
                        drafts: snapshot.counts.drafts,
                        headline,
                        entriesJson: liveActivityEntriesJson(snapshot.groups),
                    });
                } catch (error) {
                    console.warn('Could not notify macOS Live Activity:', error);
                    return false;
                }
            }
        }

        const wantsNotch = desired === 'notch' || desired === 'dynamic-island';
        if (!wantsNotch || !this.#hasNotch()) return false;
        const notch = this.#ensureNotch();
        if (!notch?.notify) return false;
        try {
            return notch.notify(notification);
        } catch (error) {
            console.warn('Could not notify macOS notch island:', error);
            return false;
        }
    }

    refreshLocale(): void {
        if (this.#snapshot) this.update(this.#snapshot);
    }

    dismissLiveActivity(source: 'alert' | 'island'): void {
        const liveAddon = this.#resolveLiveActivityAddon();
        if (!liveAddon?.dismiss) return;
        try {
            liveAddon.dismiss(source);
        } catch (error) {
            console.warn('Could not dismiss macOS Live Activity:', error);
        }
    }

    get enabled(): boolean {
        return !!(this.#snapshot?.enabled && (this.#tray || this.#notch || this.#islandActive));
    }

    update(snapshot: NativeActivitySnapshot): void {
        this.#snapshot = snapshot;
        if (!snapshot.enabled) {
            this.#disposeAll(false);
            return;
        }
        this.#contextMenu = this.#buildContextMenu();

        const desired = snapshot.placement ?? 'menu-bar';
        if (desired === 'dynamic-island') this.#ensureLiveAvailabilityWatch();
        const liveAddon = desired === 'dynamic-island' ? this.#resolveLiveActivityAddon() : undefined;
        let islandAvailable = false;
        if (liveAddon) {
            try {
                islandAvailable = liveAddon.isAvailable();
            } catch {
                islandAvailable = false;
            }
        }

        if (desired === 'dynamic-island' && liveAddon && islandAvailable) {
            if (this.#tray) {
                this.actions.hidePopover?.();
                this.#disposeTray();
            }
            if (this.#notch) {
                this.actions.hidePopover?.();
                this.#disposeNotch();
            }
            this.#islandActive = true;
            const indicators = topIslandIndicators(snapshot.counts, 2);
            const idle = indicators.length === 0;
            const headline =
                snapshot.status === 'ready'
                    ? nativeActivityLabel(snapshot.counts)
                    : snapshot.status === 'loading'
                      ? m.main_clowdy_loading_activity()
                      : m.main_clowdy_activity_unavailable();
            try {
                liveAddon.update({
                    visible: !(snapshot.hideWhenIdle && idle),
                    working: snapshot.counts.working,
                    unread: snapshot.counts.unread,
                    attention: snapshot.counts.attention,
                    drafts: snapshot.counts.drafts,
                    headline,
                    entriesJson: liveActivityEntriesJson(snapshot.groups),
                });
            } catch (error) {
                console.warn('Could not update macOS Live Activity:', error);
            }
            return;
        }

        this.#endIsland(false);

        const wantsNotch = desired === 'notch' || (desired === 'dynamic-island' && !islandAvailable);
        const notchAvailable = wantsNotch && this.#hasNotch();

        if (notchAvailable) {
            const notch = this.#ensureNotch();
            if (notch) {
                if (this.#tray) {
                    this.actions.hidePopover?.();
                    this.#disposeTray();
                }
                const indicators = topIslandIndicators(snapshot.counts, 2);
                const idle = indicators.length === 0;
                notch.update({
                    visible: !(snapshot.hideWhenIdle && idle),
                    idle,
                    indicators,
                });
                return;
            }
        }

        // Keep the notch screen observer alive when `'notch'` is selected while clamshelled / external-only,
        // so opening the laptop lid switches automatically from the tray back to the notch wing.
        if (wantsNotch) {
            if (!this.#tray && this.#notch) this.actions.hidePopover?.();
            this.#ensureNotch()?.update({ visible: false, idle: true, indicators: [] });
        } else {
            if (this.#notch) this.actions.hidePopover?.();
            this.#disposeNotch();
        }

        const tray = this.#tray ?? this.#createTray();
        this.#drawTray();
        tray.setToolTip(
            snapshot.status === 'ready'
                ? `Clowdy: ${nativeActivityLabel(snapshot.counts)}`
                : snapshot.status === 'loading'
                  ? m.main_clowdy_loading_activity()
                  : m.main_clowdy_activity_unavailable()
        );
    }

    #resolveNotchAddon(): NotchActivityAddon | undefined {
        if (!this.#notchAddonLoaded) {
            this.#notchAddonLoaded = true;
            this.#notchAddonCache = this.loadNotchAddon();
        }
        return this.#notchAddonCache;
    }

    #hasNotch(): boolean {
        try {
            return !!this.#resolveNotchAddon()?.hasNotch();
        } catch {
            return false;
        }
    }

    #resolveLiveActivityAddon(): LiveActivityAddon | undefined {
        if (!this.#liveAddonLoaded) {
            this.#liveAddonLoaded = true;
            this.#liveAddonCache = this.loadLiveActivityAddon();
        }
        return this.#liveAddonCache;
    }

    #ensureLiveAvailabilityWatch(): void {
        if (this.#stopLiveAvailabilityWatch) return;
        const liveAddon = this.#resolveLiveActivityAddon();
        if (!liveAddon?.watchAvailability) return;
        try {
            this.#stopLiveAvailabilityWatch = liveAddon.watchAvailability(() => {
                this.actions.onCapabilitiesChange?.(this.capabilities());
                if (this.#snapshot) this.update(this.#snapshot);
            });
        } catch {
            // Ignore watcher errors on unsupported runtimes.
        }
    }

    #hasDynamicIsland(): boolean {
        try {
            return !!this.#resolveLiveActivityAddon()?.isAvailable();
        } catch {
            return false;
        }
    }

    #endIsland(blocking: boolean): void {
        if (!this.#islandActive) return;
        this.#islandActive = false;
        try {
            this.#resolveLiveActivityAddon()?.end(blocking);
        } catch {
            // Ignore cleanup errors during teardown.
        }
    }

    #ensureNotch(): NotchWingController | undefined {
        if (this.#notch) return this.#notch;
        const addon = this.#resolveNotchAddon();
        if (!addon) return;
        try {
            this.#notch = addon.create({
                onClick: anchor => {
                    if (this.actions.togglePopover) {
                        this.actions.togglePopover({ ...anchor, source: 'notch' });
                    } else {
                        this.actions.open();
                    }
                },
                onRightClick: () => {
                    this.actions.hidePopover?.();
                    this.#contextMenu?.popup();
                },
                onNotificationClick: target => {
                    this.actions.hidePopover?.();
                    if (this.actions.openNotification) {
                        this.actions.openNotification(target);
                    } else {
                        this.actions.open(target);
                    }
                },
                onAvailabilityChange: () => {
                    this.actions.onCapabilitiesChange?.(this.capabilities());
                    if (this.#snapshot) this.update(this.#snapshot);
                },
            });
        } catch (error) {
            console.warn('Could not initialize notch activity wing:', error);
            this.#notch = undefined;
        }
        return this.#notch;
    }

    #buildContextMenu(): Menu {
        const items: MenuItemConstructorOptions[] = [{ label: m.main_open_clowdy(), click: () => this.actions.open() }];
        if (this.actions.openSettings) {
            items.push({ label: m.main_notification_settings(), click: () => this.actions.openSettings?.() });
        }
        items.push({ type: 'separator' }, { label: m.main_quit_clowdy(), click: () => this.actions.quit() });
        return Menu.buildFromTemplate(items);
    }

    #createTray(): Tray {
        const tray = new Tray(idleTrayIcon(nativeTheme.shouldUseDarkColors));
        this.#tray = tray;
        tray.on('click', (_event, bounds) => {
            if (this.actions.togglePopover) {
                this.actions.togglePopover({ ...bounds, source: 'tray' });
            } else {
                this.actions.open();
            }
        });
        tray.on('right-click', () => {
            this.actions.hidePopover?.();
            if (this.#contextMenu) tray.popUpContextMenu(this.#contextMenu);
        });
        if (process.platform === 'darwin') {
            // The status item exists now, so the addon can find its button.
            try {
                this.#stopWatching = this.loadAddon()?.watch(appearance => {
                    this.#appearance = appearance;
                    this.#drawTray();
                });
            } catch (error) {
                console.warn('Menu bar appearance is unavailable; the badge is a monochrome template:', error);
            }
        } else {
            const onThemeUpdated = () => this.#drawTray();
            nativeTheme.on('updated', onThemeUpdated);
            this.#stopThemeWatch = () => nativeTheme.off('updated', onThemeUpdated);
        }
        return tray;
    }

    #drawTray(): void {
        const tray = this.#tray;
        const counts = this.#snapshot?.counts;
        if (!tray || !counts) return;
        const darkTaskbar = nativeTheme.shouldUseDarkColors;
        const look: BadgeLook =
            process.platform === 'darwin' ? (this.#appearance ?? 'template') : darkTaskbar ? 'dark' : 'light';
        const { working, unread, attention, drafts } = counts;
        const shown = `${working} ${unread} ${attention} ${drafts} ${look}`;
        if (shown === this.#shown) return;
        this.#shown = shown;
        tray.setImage(badgeImage(counts, look) ?? idleTrayIcon(darkTaskbar));
    }

    unavailable(): void {
        if (!this.#snapshot?.enabled) return;
        this.update({
            ...this.#snapshot,
            status: 'unavailable',
            counts: { working: 0, unread: 0, attention: 0, drafts: 0 },
            groups: [],
        });
    }

    #disposeTray(): void {
        this.#stopWatching?.();
        this.#stopWatching = undefined;
        this.#stopThemeWatch?.();
        this.#stopThemeWatch = undefined;
        this.#tray?.destroy();
        this.#tray = undefined;
        this.#shown = undefined;
        this.#appearance = undefined;
    }

    #disposeNotch(): void {
        this.#notch?.dispose();
        this.#notch = undefined;
    }

    dispose(): void {
        this.#stopLiveAvailabilityWatch?.();
        this.#stopLiveAvailabilityWatch = undefined;
        this.#disposeAll(true);
    }

    #disposeAll(blocking: boolean): void {
        this.actions.hidePopover?.();
        this.#disposeTray();
        this.#disposeNotch();
        this.#endIsland(blocking);
        this.#contextMenu = undefined;
        this.#snapshot = undefined;
    }
}
