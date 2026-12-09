import path from 'node:path';
import { app, Menu, nativeImage, Tray } from 'electron';

import {
    badgeHeight,
    encodePng,
    nativeActivityLabel,
    renderActivityBadge,
    renderActivityRowIcon,
    rowStatus,
} from './nativeActivityBadge';
import { NATIVE_ACTIVITY_ICON } from './nativeActivityIcon';

import type { MenuItemConstructorOptions, NativeImage } from 'electron';
import type { NativeActivitySnapshot, NativeActivityTarget } from '../shared/nativeActivity';
import type { BadgeLook, MenuBarAppearance, RowStatus } from './nativeActivityBadge';

/** The real brand foreground is a template, so macOS chooses contrast independently of the app theme. */
function clowdyTemplate() {
    const image = nativeImage.createFromDataURL(NATIVE_ACTIVITY_ICON);
    const template = nativeImage.createEmpty();
    template.addRepresentation({ scaleFactor: 2, buffer: image.toPNG() });
    template.setTemplateImage(true);
    return template;
}

/** The mark and every nonzero counter, at 1x and 2x so it stays sharp on any display. Colored, so not a template: the
 * look follows the menu bar's own appearance, which the addon reads. */
function badgeImage(counts: NativeActivitySnapshot['counts'], look: BadgeLook) {
    const image = nativeImage.createEmpty();
    for (const scaleFactor of [1, 2] as const) {
        const badge = renderActivityBadge(counts, scaleFactor, look);
        if (!badge) return;
        image.addRepresentation({ scaleFactor, buffer: encodePng(badge.width, badge.height, badge.rgba) });
    }
    return image;
}

export type StatusAppearanceAddon = {
    watch: (listener: (appearance: MenuBarAppearance) => void) => (() => void) | undefined;
};

/** `native/statusAppearance.mm`. Missing or failing (a build without it, an AppKit that refuses) leaves the appearance
 * unknown, and the badge then draws a capsule with its own contrast rather than guess from a theme. */
function loadStatusAppearance(): StatusAppearanceAddon | undefined {
    if (process.platform !== 'darwin') return;
    try {
        return require(
            app.isPackaged
                ? path.join(process.resourcesPath, 'status-appearance.node')
                : path.join(app.getAppPath(), 'runtime', `darwin-${process.arch}`, 'status-appearance.node')
        ) as StatusAppearanceAddon;
    } catch (error) {
        console.warn('Menu bar appearance is unavailable; the badge carries its own contrast:', error);
    }
}

/** A handful of combinations, drawn once each. */
const rowIcons = new Map<string, NativeImage>();
function rowIcon(status: RowStatus, draft: boolean, withPen: boolean) {
    const key = `${status} ${draft} ${withPen}`;
    let image = rowIcons.get(key);
    if (!image) {
        image = nativeImage.createEmpty();
        for (const scaleFactor of [1, 2] as const) {
            const icon = renderActivityRowIcon(status, draft, withPen, scaleFactor);
            image.addRepresentation({ scaleFactor, buffer: encodePng(icon.width, icon.height, icon.rgba) });
        }
        rowIcons.set(key, image);
    }
    return image;
}
const ROW_STATUS_WORDS = {
    working: 'Working',
    inside: 'Agents work inside',
    unread: 'Unread',
    attention: 'Waiting for you',
} as const;

// biome-ignore lint/suspicious/noControlCharactersInRegex: Native menu labels must not contain control characters
const clean = (value: string) => value.replace(/[\r\n\t\u0000-\u001f]/g, ' ').slice(0, 200);

/** The window retains its renderer while hidden; it remains the sole owner of unread and draft state. */
export class NativeActivity {
    #tray: Tray | undefined;
    #snapshot: NativeActivitySnapshot | undefined;
    /** What the tray image shows, so an unchanged badge is not redrawn. */
    #shown: string | undefined;
    #appearance: MenuBarAppearance | undefined;
    #stopWatching: (() => void) | undefined;
    /** The system draws its own capsule behind a hovered item and one whose menu is open. */
    #hovered = false;
    #menuOpen = false;
    constructor(
        private readonly actions: {
            open: (target?: NativeActivityTarget) => void;
            quit: () => void;
        },
        private readonly loadAddon: () => StatusAppearanceAddon | undefined = loadStatusAppearance
    ) {}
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
        this.#draw();
        tray.setToolTip(
            snapshot.status === 'ready'
                ? `Clowdy: ${nativeActivityLabel(snapshot.counts)}`
                : snapshot.status === 'loading'
                  ? 'Clowdy: loading activity'
                  : 'Clowdy: activity unavailable'
        );
        const items: MenuItemConstructorOptions[] = [];
        if (snapshot.status !== 'ready')
            items.push({
                label: snapshot.status === 'loading' ? 'Loading activity' : 'Activity unavailable',
                enabled: false,
            });
        const withPen = snapshot.groups.some(group => group.entries.some(entry => entry.draft));
        for (const group of snapshot.groups) {
            items.push({
                label: clean(group.name),
                submenu: group.entries.map(entry => {
                    const status = rowStatus(entry);
                    return {
                        label: `${'   '.repeat(Math.min(entry.depth, 10))}${clean(entry.title)}`,
                        icon: rowIcon(status, entry.draft, withPen),
                        toolTip:
                            [status && ROW_STATUS_WORDS[status], entry.draft && 'Draft'].filter(Boolean).join(', ') ||
                            undefined,
                        click: () => this.actions.open(entry.target),
                    };
                }),
            });
        }
        if (!items.length) items.push({ label: 'No activity', enabled: false });
        items.push(
            { type: 'separator' },
            { label: 'Open Clowdy', click: () => this.actions.open() },
            { label: 'Quit Clowdy', click: () => this.actions.quit() }
        );
        const menu = Menu.buildFromTemplate(items);
        menu.on('menu-will-show', () => this.#setState({ menuOpen: true }));
        // The pointer usually leaves during the menu without a mouse-leave; the next hover sets it again.
        menu.on('menu-will-close', () => this.#setState({ menuOpen: false, hovered: false }));
        tray.setContextMenu(menu);
    }
    #create(): Tray {
        const tray = new Tray(clowdyTemplate());
        this.#tray = tray;
        tray.on('mouse-enter', () => this.#setState({ hovered: true }));
        tray.on('mouse-leave', () => this.#setState({ hovered: false }));
        // The status item exists now, so the addon can find its button.
        try {
            this.#stopWatching = this.loadAddon()?.watch(appearance => {
                this.#appearance = appearance;
                this.#draw();
            });
        } catch (error) {
            console.warn('Menu bar appearance is unavailable; the badge carries its own contrast:', error);
        }
        // The bar's height can read 0 until the item is laid out; look again once it has been.
        setTimeout(() => this.#draw(), 300).unref();
        return tray;
    }
    #setState(state: { hovered?: boolean; menuOpen?: boolean }): void {
        this.#hovered = state.hovered ?? this.#hovered;
        this.#menuOpen = state.menuOpen ?? this.#menuOpen;
        this.#draw();
    }
    #draw(): void {
        const tray = this.#tray;
        const counts = this.#snapshot?.counts;
        if (!tray || !counts) return;
        const look: BadgeLook = {
            appearance: this.#appearance ?? 'unknown',
            height: badgeHeight(tray.getBounds().height),
            capsule: !this.#hovered && !this.#menuOpen,
        };
        const { working, unread, attention, drafts } = counts;
        const shown = `${working} ${unread} ${attention} ${drafts} ${look.appearance} ${look.height} ${look.capsule}`;
        if (shown === this.#shown) return;
        this.#shown = shown;
        tray.setImage(badgeImage(counts, look) ?? clowdyTemplate());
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
        this.#stopWatching?.();
        this.#stopWatching = undefined;
        this.#tray?.destroy();
        this.#tray = undefined;
        this.#shown = undefined;
        this.#appearance = undefined;
        this.#hovered = false;
        this.#menuOpen = false;
    }
}
