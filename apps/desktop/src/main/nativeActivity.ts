import { Menu, nativeImage, Tray } from 'electron';

import { NATIVE_ACTIVITY_ICON } from './nativeActivityIcon';

import type { MenuItemConstructorOptions } from 'electron';
import type { NativeActivitySnapshot, NativeActivityTarget } from '../shared/nativeActivity';

/** The real brand foreground is a template, so macOS chooses contrast independently of the app theme. */
function clowdyTemplate() {
    const image = nativeImage.createFromDataURL(NATIVE_ACTIVITY_ICON);
    const template = nativeImage.createEmpty();
    template.addRepresentation({ scaleFactor: 2, buffer: image.toPNG() });
    template.setTemplateImage(true);
    return template;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: Native menu labels must not contain control characters
const clean = (value: string) => value.replace(/[\r\n\t\u0000-\u001f]/g, ' ').slice(0, 200);
export function nativeActivityTitle(snapshot: NativeActivitySnapshot): string {
    return [
        snapshot.counts.working && `⚙︎${snapshot.counts.working}`,
        snapshot.counts.unread && `✉︎${snapshot.counts.unread}`,
        snapshot.counts.attention && `!${snapshot.counts.attention}`,
        snapshot.counts.drafts && `✎${snapshot.counts.drafts}`,
    ]
        .filter(Boolean)
        .join(' ');
}

/** The window retains its renderer while hidden; it remains the sole owner of unread and draft state. */
export class NativeActivity {
    #tray: Tray | undefined;
    #snapshot: NativeActivitySnapshot | undefined;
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
        this.#tray.setTitle(nativeActivityTitle(snapshot), { fontType: 'monospacedDigit' });
        this.#tray.setToolTip(snapshot.status === 'ready' ? 'Clowdy activity' : 'Clowdy activity unavailable');
        const items: MenuItemConstructorOptions[] = [];
        if (snapshot.status !== 'ready')
            items.push({
                label: snapshot.status === 'loading' ? 'Loading activity' : 'Activity unavailable',
                enabled: false,
            });
        for (const group of snapshot.groups) {
            items.push({
                label: clean(group.name),
                submenu: group.entries.map(entry => ({
                    label: `${'  '.repeat(Math.min(entry.depth, 10))}${[
                        entry.working && '⚙︎',
                        entry.unread && '✉︎',
                        entry.attention && '!',
                        entry.draft && '✎',
                    ]
                        .filter(Boolean)
                        .join(' ')} ${clean(entry.title)}`.trimEnd(),
                    click: () => this.actions.open(entry.target),
                })),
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
    }
}
