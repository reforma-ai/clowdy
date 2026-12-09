import { EventEmitter } from 'node:events';
import { inflateSync } from 'node:zlib';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { NativeActivitySnapshot } from '../shared/nativeActivity';

/** Each image remembers how it was made, so a test reads the look the tray shows. */
interface FakeImage {
    template: boolean;
    representations: { scaleFactor: number; buffer: Buffer }[];
}
const trays: FakeTray[] = [];
class FakeTray extends EventEmitter {
    image: FakeImage;
    menu: EventEmitter | undefined;
    destroyed = false;
    constructor(image: FakeImage) {
        super();
        this.image = image;
        trays.push(this);
    }
    setImage(image: FakeImage) {
        this.image = image;
    }
    setToolTip() {}
    setContextMenu(menu: EventEmitter) {
        this.menu = menu;
    }
    getBounds() {
        return { x: 0, y: 0, width: 100, height: 33 };
    }
    destroy() {
        this.destroyed = true;
    }
}
const fakeImage = (): FakeImage & Record<string, unknown> => {
    const image: FakeImage & Record<string, unknown> = { template: false, representations: [] };
    image.addRepresentation = (representation: FakeImage['representations'][number]) =>
        image.representations.push(representation);
    image.setTemplateImage = (template: boolean) => {
        image.template = template;
    };
    image.toPNG = () => Buffer.alloc(0);
    return image;
};
vi.mock('electron', () => ({
    app: { isPackaged: false, getAppPath: () => '/nowhere' },
    nativeImage: { createEmpty: fakeImage, createFromDataURL: fakeImage },
    Menu: { buildFromTemplate: () => new EventEmitter() },
    Tray: FakeTray,
}));

const { NativeActivity } = await import('./nativeActivity');

const snapshot = (counts: Partial<NativeActivitySnapshot['counts']>): NativeActivitySnapshot => ({
    version: 1,
    enabled: true,
    status: 'ready',
    counts: { working: 0, unread: 0, attention: 0, drafts: 0, ...counts },
    groups: [],
});
/** Alpha of the 1x image beside the mark, inside the capsule's end: nonzero only while the capsule is drawn. Our encoder
 * writes one IDAT with filter 0 rows, as the badge tests check. */
const capsuleAlpha = (tray: FakeTray) => {
    const png = tray.image.representations.find(representation => representation.scaleFactor === 1)!.buffer;
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    const rows = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
    return rows[(height / 2) * (width * 4 + 1) + 1 + 2 * 4 + 3];
};

describe('native activity tray', () => {
    let report: ((appearance: 'dark' | 'light') => void) | undefined;
    let stopped = 0;
    const activity = () =>
        new NativeActivity({ open: () => {}, quit: () => {} }, () => ({
            watch: listener => {
                report = listener;
                listener('dark');
                return () => {
                    stopped++;
                };
            },
        }));

    beforeEach(() => {
        trays.length = 0;
        report = undefined;
        stopped = 0;
    });

    it('shows the template logo with no counts and a colored badge with some', () => {
        const native = activity();
        native.update(snapshot({}));
        expect(trays[0].image.template).toBe(true);
        native.update(snapshot({ working: 2 }));
        expect(trays[0].image.template).toBe(false);
        expect(trays[0].image.representations.map(representation => representation.scaleFactor)).toEqual([1, 2]);
        native.update(snapshot({}));
        expect(trays[0].image.template).toBe(true);
    });

    it('drops its own capsule while the system draws one, on hover and while the menu is open', () => {
        const native = activity();
        native.update(snapshot({ working: 1 }));
        const tray = trays[0];
        expect(capsuleAlpha(tray)).toBeGreaterThan(0);
        tray.emit('mouse-enter');
        expect(capsuleAlpha(tray)).toBe(0);
        tray.emit('mouse-leave');
        expect(capsuleAlpha(tray)).toBeGreaterThan(0);
        tray.menu!.emit('menu-will-show');
        expect(capsuleAlpha(tray)).toBe(0);
        tray.emit('mouse-enter');
        tray.menu!.emit('menu-will-close');
        // Closing the menu also forgets the hover: the pointer leaves for the menu without a mouse-leave.
        expect(capsuleAlpha(tray)).toBeGreaterThan(0);
    });

    it('redraws when the menu bar changes appearance and does not redraw an unchanged badge', () => {
        const native = activity();
        native.update(snapshot({ unread: 1 }));
        const tray = trays[0];
        const onDark = tray.image;
        native.update(snapshot({ unread: 1 }));
        expect(tray.image).toBe(onDark);
        report!('light');
        expect(tray.image).not.toBe(onDark);
        expect(tray.image.template).toBe(false);
    });

    it('stops watching when the tray goes away and watches the new one', () => {
        const native = activity();
        native.update(snapshot({ working: 1 }));
        native.update({ ...snapshot({}), enabled: false });
        expect(trays[0].destroyed).toBe(true);
        expect(stopped).toBe(1);
        native.update(snapshot({ working: 1 }));
        expect(trays).toHaveLength(2);
        expect(trays[1].image.template).toBe(false);
    });

    it('forgets hover and menu state with the tray, so a new one starts with its own capsule', () => {
        const native = activity();
        native.update(snapshot({ working: 1 }));
        trays[0].emit('mouse-enter');
        trays[0].menu!.emit('menu-will-show');
        native.update({ ...snapshot({}), enabled: false });
        // A late event from the destroyed tray must not draw or throw.
        expect(() => trays[0].emit('mouse-leave')).not.toThrow();
        native.update(snapshot({ working: 1 }));
        expect(capsuleAlpha(trays[1])).toBeGreaterThan(0);
        expect(stopped).toBe(1);
        // The old tray's listener is gone for good: appearance reports go to the new watch only.
        native.update({ ...snapshot({}), enabled: false });
        expect(stopped).toBe(2);
    });

    it('still draws a badge when the addon is missing or fails', () => {
        const missing = new NativeActivity({ open: () => {}, quit: () => {} }, () => undefined);
        missing.update(snapshot({ drafts: 1 }));
        expect(trays.at(-1)!.image.template).toBe(false);
        const throwing = new NativeActivity({ open: () => {}, quit: () => {} }, () => ({
            watch: () => {
                throw new Error('no status item');
            },
        }));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        throwing.update(snapshot({ drafts: 1 }));
        expect(trays.at(-1)!.image.template).toBe(false);
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
    });

    it('keeps a self-contrasting capsule when the appearance is unknown, also on hover and with the menu open', () => {
        // An addon that loads but finds no status button returns no stop function and never reports.
        const silent = new NativeActivity({ open: () => {}, quit: () => {} }, () => ({ watch: () => undefined }));
        silent.update(snapshot({ working: 1 }));
        const tray = trays.at(-1)!;
        const dense = capsuleAlpha(tray);
        expect(dense).toBeGreaterThan(Math.round(0.5 * 255));
        tray.emit('mouse-enter');
        tray.menu!.emit('menu-will-show');
        expect(capsuleAlpha(tray)).toBe(dense);
    });
});
