import { Menu, nativeImage, Tray } from 'electron';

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
import type { RowStatus } from './nativeActivityBadge';

/** The real brand foreground is a template, so macOS chooses contrast independently of the app theme. */
function clowdyTemplate() {
    const image = nativeImage.createFromDataURL(NATIVE_ACTIVITY_ICON);
    const template = nativeImage.createEmpty();
    template.addRepresentation({ scaleFactor: 2, buffer: image.toPNG() });
    template.setTemplateImage(true);
    return template;
}

/** The capsule with the mark and every nonzero counter, at 1x and 2x so it stays sharp on any display. Colored, so it
 * is not a template: the capsule's own dark fill gives the contrast on light and dark menu bars alike. */
function badgeImage(counts: NativeActivitySnapshot['counts']) {
    const image = nativeImage.createEmpty();
    for (const scaleFactor of [1, 2] as const) {
        const badge = renderActivityBadge(counts, scaleFactor);
        if (!badge) return;
        image.addRepresentation({ scaleFactor, buffer: encodePng(badge.width, badge.height, badge.rgba) });
    }
    return image;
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
    /** The counts the tray image shows, so an unchanged badge is not redrawn. */
    #shown: string | undefined;
    constructor(
        private readonly actions: {
            open: (target?: NativeActivityTarget) => void;
            quit: () => void;
        }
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
        this.#tray ??= new Tray(clowdyTemplate());
        const { working, unread, attention, drafts } = snapshot.counts;
        const shown = `${working} ${unread} ${attention} ${drafts}`;
        if (shown !== this.#shown) {
            this.#shown = shown;
            this.#tray.setImage(badgeImage(snapshot.counts) ?? clowdyTemplate());
        }
        this.#tray.setToolTip(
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
        this.#tray.setContextMenu(Menu.buildFromTemplate(items));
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
        this.#tray?.destroy();
        this.#tray = undefined;
        this.#shown = undefined;
    }
}
