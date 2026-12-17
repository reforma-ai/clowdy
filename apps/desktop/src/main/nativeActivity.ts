import path from 'node:path';
import * as m from '@clowdy/i18n/messages';
import { app, Menu, nativeImage, nativeTheme, Tray } from 'electron';

import { encodePng, nativeActivityLabel, renderActivityBadge } from './nativeActivityBadge';
import { NATIVE_ACTIVITY_ICON } from './nativeActivityIcon';

import type { MenuItemConstructorOptions } from 'electron';
import type { NativeActivityAnchor, NativeActivitySnapshot, NativeActivityTarget } from '../shared/nativeActivity';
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

/** The window retains its renderer while hidden; it remains the sole owner of unread and draft state. */
export class NativeActivity {
    #tray: Tray | undefined;
    #contextMenu: Menu | undefined;
    #snapshot: NativeActivitySnapshot | undefined;
    /** What the tray image shows, so an unchanged badge is not redrawn. */
    #shown: string | undefined;
    #appearance: MenuBarAppearance | undefined;
    #stopWatching: (() => void) | undefined;
    #themeListener: (() => void) | undefined;

    constructor(
        private readonly actions: {
            open: (target?: NativeActivityTarget) => void;
            openSettings?: () => void;
            togglePopover?: (anchor: NativeActivityAnchor) => void;
            hidePopover?: () => void;
            quit: () => void;
        },
        private readonly loadAddon: () => StatusAppearanceAddon | undefined = loadStatusAppearance
    ) {}

    refreshLocale(): void {
        if (this.#tray) this.#contextMenu = this.#buildContextMenu();
        if (this.#snapshot) this.update(this.#snapshot);
    }

    get enabled(): boolean {
        return !!this.#tray;
    }

    update(snapshot: NativeActivitySnapshot): void {
        this.#snapshot = snapshot;
        if (!snapshot.enabled) {
            this.dispose();
            return;
        }
        const tray = this.#tray ?? this.#create();
        this.#contextMenu ??= this.#buildContextMenu();
        this.#draw();
        tray.setToolTip(
            snapshot.status === 'ready'
                ? `Clowdy: ${nativeActivityLabel(snapshot.counts)}`
                : snapshot.status === 'loading'
                  ? m.main_clowdy_loading_activity()
                  : m.main_clowdy_activity_unavailable()
        );
    }

    #buildContextMenu(): Menu {
        const items: MenuItemConstructorOptions[] = [{ label: m.main_open_clowdy(), click: () => this.actions.open() }];
        if (this.actions.openSettings) {
            items.push({ label: 'Notification settings', click: () => this.actions.openSettings?.() });
        }
        items.push({ type: 'separator' }, { label: m.main_quit_clowdy(), click: () => this.actions.quit() });
        return Menu.buildFromTemplate(items);
    }

    #create(): Tray {
        const tray = new Tray(idleTrayIcon(nativeTheme.shouldUseDarkColors));
        this.#tray = tray;
        this.#contextMenu = this.#buildContextMenu();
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
        if (process.platform !== 'darwin' && typeof nativeTheme.on === 'function') {
            this.#themeListener = () => this.#draw();
            nativeTheme.on('updated', this.#themeListener);
        }
        // The status item exists now, so the addon can find its button.
        try {
            this.#stopWatching = this.loadAddon()?.watch(appearance => {
                this.#appearance = appearance;
                this.#draw();
            });
        } catch (error) {
            console.warn('Menu bar appearance is unavailable; the badge is a monochrome template:', error);
        }
        return tray;
    }

    #draw(): void {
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

    dispose(): void {
        this.actions.hidePopover?.();
        this.#stopWatching?.();
        this.#stopWatching = undefined;
        if (this.#themeListener) {
            nativeTheme.off?.('updated', this.#themeListener);
            this.#themeListener = undefined;
        }
        this.#tray?.destroy();
        this.#tray = undefined;
        this.#contextMenu = undefined;
        this.#shown = undefined;
        this.#appearance = undefined;
    }
}
