import path from 'node:path';
import * as m from '@clowdy/i18n/messages';
import { app, Menu, nativeImage, Tray } from 'electron';

import {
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

/** The mark and every nonzero counter, at 1x and 2x so it stays sharp on any display. With the menu bar's appearance
 * known the ink is drawn in its color and the dots keep theirs; without it the image is a template macOS tints itself. */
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
const rowStatusWords = () =>
    ({
        working: m.main_working(),
        inside: m.main_agents_work_inside(),
        unread: m.main_unread(),
        attention: m.main_waiting_for_you(),
    }) as const;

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
    constructor(
        private readonly actions: {
            open: (target?: NativeActivityTarget) => void;
            quit: () => void;
        },
        private readonly loadAddon: () => StatusAppearanceAddon | undefined = loadStatusAppearance
    ) {}
    refreshLocale(): void {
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
        this.#draw();
        tray.setToolTip(
            snapshot.status === 'ready'
                ? `Clowdy: ${nativeActivityLabel(snapshot.counts)}`
                : snapshot.status === 'loading'
                  ? m.main_clowdy_loading_activity()
                  : m.main_clowdy_activity_unavailable()
        );
        const items: MenuItemConstructorOptions[] = [];
        if (snapshot.status !== 'ready')
            items.push({
                label: snapshot.status === 'loading' ? m.main_loading_activity() : m.main_activity_unavailable(),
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
                            [status && rowStatusWords()[status], entry.draft && m.main_draft()]
                                .filter(Boolean)
                                .join(', ') || undefined,
                        click: () => this.actions.open(entry.target),
                    };
                }),
            });
        }
        if (!items.length) items.push({ label: m.main_no_activity(), enabled: false });
        items.push(
            { type: 'separator' },
            { label: m.main_open_clowdy(), click: () => this.actions.open() },
            { label: m.main_quit_clowdy(), click: () => this.actions.quit() }
        );
        tray.setContextMenu(Menu.buildFromTemplate(items));
    }
    #create(): Tray {
        const tray = new Tray(clowdyTemplate());
        this.#tray = tray;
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
        const look: BadgeLook = this.#appearance ?? 'template';
        const { working, unread, attention, drafts } = counts;
        const shown = `${working} ${unread} ${attention} ${drafts} ${look}`;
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
    }
}
