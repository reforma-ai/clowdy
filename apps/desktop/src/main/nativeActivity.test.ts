import { EventEmitter } from 'node:events';
import { inflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NativeActivitySnapshot, NativeIslandGroup } from '../shared/nativeActivity';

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
    popUpContextMenu = vi.fn((menu: EventEmitter) => {
        this.menu = menu;
    });
    getBounds() {
        return { x: 1400, y: 0, width: 40, height: 33 };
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
    image.getSize = () => ({ width: 36, height: 36 });
    image.toBitmap = () => Buffer.alloc(0);
    return image;
};
const theme = Object.assign(new EventEmitter(), { shouldUseDarkColors: true });
let lastMenuTemplate: Array<{ label?: string; click?: () => void }> = [];
let lastMenu: (EventEmitter & { popup: ReturnType<typeof vi.fn> }) | undefined;
vi.mock('electron', () => ({
    app: { isPackaged: false, getAppPath: () => '/nowhere' },
    nativeImage: {
        createEmpty: fakeImage,
        createFromDataURL: fakeImage,
        createFromBitmap: fakeImage,
    },
    nativeTheme: theme,
    Menu: {
        buildFromTemplate: (template: Array<{ label?: string; click?: () => void }>) => {
            lastMenuTemplate = template;
            lastMenu = Object.assign(new EventEmitter(), { popup: vi.fn() });
            return lastMenu;
        },
    },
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
/** Every distinct opaque color of the 1x image. Our encoder writes one IDAT with filter 0 rows, as the badge tests
 * check. */
const opaqueColors = (tray: FakeTray) => {
    const png = tray.image.representations.find(representation => representation.scaleFactor === 1)!.buffer;
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    const rows = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
    const colors = new Set<string>();
    for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
            const at = y * (width * 4 + 1) + 1 + x * 4;
            if (rows[at + 3] === 255) colors.add(rows.subarray(at, at + 3).join());
        }
    return colors;
};

describe('native activity tray', () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const setPlatform = (platform: NodeJS.Platform) =>
        Object.defineProperty(process, 'platform', { configurable: true, value: platform });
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
        // Default to macOS so menu-bar tray tests pass on Windows/Linux CI unless a test overrides the platform.
        setPlatform('darwin');
        trays.length = 0;
        report = undefined;
        stopped = 0;
        theme.shouldUseDarkColors = true;
        theme.removeAllListeners();
        lastMenuTemplate = [];
    });

    afterEach(() => {
        Object.defineProperty(process, 'platform', originalPlatform);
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

    it('draws white ink and colored dots on a dark menu bar, with nothing behind them', () => {
        const native = activity();
        native.update(snapshot({ working: 1 }));
        // Only the ink and the green dot are opaque: no capsule, no orange diamond.
        expect(opaqueColors(trays[0])).toEqual(new Set(['255,255,255', '92,155,108']));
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

    it('falls back to a monochrome template when the addon is missing, fails or never reports', () => {
        const missing = new NativeActivity({ open: () => {}, quit: () => {} }, () => undefined);
        missing.update(snapshot({ drafts: 1, working: 2 }));
        expect(trays.at(-1)!.image.template).toBe(true);
        expect(opaqueColors(trays.at(-1)!)).toEqual(new Set(['0,0,0']));
        const throwing = new NativeActivity({ open: () => {}, quit: () => {} }, () => ({
            watch: () => {
                throw new Error('no status item');
            },
        }));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        throwing.update(snapshot({ drafts: 1 }));
        expect(trays.at(-1)!.image.template).toBe(true);
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
        // An addon that loads but finds no status button returns no stop function and never reports.
        const silent = new NativeActivity({ open: () => {}, quit: () => {} }, () => ({ watch: () => undefined }));
        silent.update(snapshot({ unread: 1 }));
        expect(trays.at(-1)!.image.template).toBe(true);
    });

    it('drops the template flag once the menu bar reports, and takes it again never', () => {
        let later: ((appearance: 'dark' | 'light') => void) | undefined;
        const native = new NativeActivity({ open: () => {}, quit: () => {} }, () => ({
            watch: listener => {
                later = listener;
                return () => {};
            },
        }));
        native.update(snapshot({ unread: 1 }));
        expect(trays.at(-1)!.image.template).toBe(true);
        later!('light');
        expect(trays.at(-1)!.image.template).toBe(false);
        later!('dark');
        expect(trays.at(-1)!.image.template).toBe(false);
    });

    it('toggles the unified popover on left click and opens the context menu on right click', () => {
        const togglePopover = vi.fn();
        const hidePopover = vi.fn();
        const openSettings = vi.fn();
        const native = new NativeActivity(
            { open: () => {}, openSettings, togglePopover, hidePopover, quit: () => {} },
            () => undefined
        );
        native.update(snapshot({ working: 1 }));
        const tray = trays[0];
        tray.emit('click', {}, { x: 1400, y: 0, width: 40, height: 33 });
        expect(togglePopover).toHaveBeenCalledWith({ x: 1400, y: 0, width: 40, height: 33, source: 'tray' });

        tray.emit('right-click');
        expect(hidePopover).toHaveBeenCalledOnce();
        expect(tray.popUpContextMenu).toHaveBeenCalledOnce();
        lastMenuTemplate.find(item => item.label === 'Notification settings')?.click?.();
        expect(openSettings).toHaveBeenCalledOnce();
        native.dispose();
    });

    it('renders taskbar-themed tray icons on Windows and redraws on system theme changes', () => {
        setPlatform('win32');
        const native = new NativeActivity({ open: () => {}, quit: () => {} });
        native.update(snapshot({ working: 1 }));
        const tray = trays[0];
        expect(tray.image.template).toBe(false);
        expect(opaqueColors(tray)).toEqual(new Set(['255,255,255', '92,155,108']));

        const darkImage = tray.image;
        theme.shouldUseDarkColors = false;
        theme.emit('updated');
        expect(tray.image).not.toBe(darkImage);
        expect(opaqueColors(tray)).toEqual(new Set(['92,155,108']));
        native.dispose();
    });

    it('adds and clears a notch countdown while its attention notification is visible', () => {
        const update = vi.fn();
        const notify = vi.fn(() => true);
        const native = new NativeActivity(
            { open: () => {}, quit: () => {} },
            () => undefined,
            () => ({ hasNotch: () => true, create: () => ({ update, notify, dispose: () => {} }) })
        );
        const base = { ...snapshot({ attention: 1 }), placement: 'notch' as const };
        const target = { projectId: 'space', chatId: 'chat' };
        const question = { ...target, kind: 'attention' as const, title: 'Question', body: 'Waiting', runId: 'run' };
        const entry = {
            id: 'run',
            title: 'Question',
            target,
            depth: 0,
            working: false,
            unread: false,
            attention: true,
            draft: false,
            context: false,
        };
        const group = { projectId: 'space', name: 'Space' };

        native.update({ ...base, groups: [{ ...group, entries: [entry] }] });
        expect(native.notify(question)).toBe(true);
        expect(notify).toHaveBeenCalledWith(question);

        const now = Date.now();
        const autoAnswer = { from: now, at: now + 60_000 };
        native.update({ ...base, groups: [{ ...group, entries: [{ ...entry, autoAnswer }] }] });
        expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ autoAnswer, alertAutoAnswer: autoAnswer }));

        native.update({ ...base, groups: [{ ...group, entries: [entry] }] });
        expect(update.mock.calls.at(-1)?.[0]).not.toHaveProperty('autoAnswer');
        expect(update).toHaveBeenLastCalledWith(
            expect.objectContaining({
                indicators: [{ kind: 'attention', count: 1 }],
                alertAutoAnswer: null,
            })
        );
        native.dispose();
    });

    it('uses the notch wing when available, hides when idle if configured, and falls back to tray when unavailable', () => {
        let notchAvailable = true;
        const updates: Array<{ visible: boolean; idle: boolean; indicators: Array<{ kind: string; count: number }> }> =
            [];
        let callbacks:
            | {
                  onClick: (anchor: { x: number; y: number; width: number; height: number }) => void;
                  onRightClick: (anchor: { x: number; y: number; width: number; height: number }) => void;
                  onNotificationClick?: (target: { projectId: string; chatId: string }) => void;
                  onAvailabilityChange: (available: boolean) => void;
              }
            | undefined;
        const notchNotifies: Array<{ title: string; body: string; projectId: string; chatId: string }> = [];
        let disposed = 0;
        const togglePopover = vi.fn();
        const hidePopover = vi.fn();
        const openNotification = vi.fn();
        const onCapabilitiesChange = vi.fn();

        const native = new NativeActivity(
            { open: () => {}, openNotification, togglePopover, hidePopover, onCapabilitiesChange, quit: () => {} },
            () => undefined,
            () => ({
                hasNotch: () => notchAvailable,
                create: cbs => {
                    callbacks = cbs;
                    return {
                        update: payload => updates.push(payload),
                        notify: note => {
                            notchNotifies.push(note);
                            return true;
                        },
                        dispose: () => {
                            disposed++;
                        },
                    };
                },
            })
        );

        expect(native.capabilities()).toEqual({ tray: true, notch: true, dynamicIsland: false, islandDisplay: false });

        native.update({
            ...snapshot({ working: 2, unread: 1, attention: 1, drafts: 3 }),
            placement: 'notch',
            hideWhenIdle: true,
        });
        expect(trays).toHaveLength(0);
        expect(updates.at(-1)).toEqual({
            visible: true,
            idle: false,
            indicators: [
                { kind: 'attention', count: 1 },
                { kind: 'working', count: 2 },
            ],
        });

        callbacks!.onClick({ x: 956, y: 0, width: 62, height: 32 });
        expect(togglePopover).toHaveBeenCalledWith({ x: 956, y: 0, width: 62, height: 32, source: 'notch' });

        callbacks!.onRightClick({ x: 956, y: 0, width: 62, height: 32 });
        expect(hidePopover).toHaveBeenCalledOnce();
        expect(lastMenu!.popup).toHaveBeenCalledOnce();

        expect(
            native.notify({
                kind: 'completion',
                title: 'Build',
                body: 'Chat finished',
                projectName: 'Clowdy',
                projectIcon: { hue: 145 },
                projectIconDataUrl: 'data:image/png;base64,AAAA',
                projectId: 'p1',
                chatId: 'c1',
            })
        ).toBe(true);
        expect(notchNotifies).toHaveLength(1);
        expect(notchNotifies[0]).toMatchObject({
            projectName: 'Clowdy',
            projectIcon: { hue: 145 },
            projectIconDataUrl: 'data:image/png;base64,AAAA',
        });
        callbacks!.onNotificationClick?.({ projectId: 'p1', chatId: 'c1' });
        expect(openNotification).toHaveBeenCalledWith({ projectId: 'p1', chatId: 'c1' });

        // Idle (or drafts only) hides the wing when hideWhenIdle is true, keeps it visible when false.
        native.update({ ...snapshot({ drafts: 3 }), placement: 'notch', hideWhenIdle: true });
        expect(updates.at(-1)).toEqual({ visible: false, idle: true, indicators: [] });

        native.update({ ...snapshot({}), placement: 'notch', hideWhenIdle: false });
        expect(updates.at(-1)).toEqual({ visible: true, idle: true, indicators: [] });

        // Clamshell / external-only display: falls back to the tray automatically and restores when reopened.
        notchAvailable = false;
        callbacks!.onAvailabilityChange(false);
        expect(onCapabilitiesChange).toHaveBeenCalledWith({
            tray: true,
            notch: false,
            dynamicIsland: false,
            islandDisplay: false,
        });
        expect(trays).toHaveLength(1);
        expect(updates.at(-1)).toEqual({ visible: false, idle: true, indicators: [] });

        notchAvailable = true;
        callbacks!.onAvailabilityChange(true);
        expect(trays[0].destroyed).toBe(true);
        expect(updates.at(-1)).toEqual({ visible: true, idle: true, indicators: [] });

        native.dispose();
        expect(disposed).toBe(1);
    });

    it('drives Live Activity when Dynamic Island is available and falls back cleanly when unavailable', () => {
        let islandAvailable = true;
        const updates: Array<{
            visible: boolean;
            working: number;
            unread: number;
            attention: number;
            drafts: number;
            headline: string;
            groupsJson: string;
        }> = [];
        const ends: boolean[] = [];
        const dismisses: string[] = [];
        const liveNotifies: Array<{ title: string; body: string; projectName?: string }> = [];

        const native = new NativeActivity(
            { open: () => {}, quit: () => {} },
            () => undefined,
            () => ({
                hasNotch: () => true,
                create: () => ({ update: () => {}, dispose: () => {} }),
            }),
            () => ({
                isAvailable: () => islandAvailable,
                update: payload => updates.push(payload),
                notify: payload => {
                    liveNotifies.push(payload);
                    return true;
                },
                dismiss: source => dismisses.push(source),
                end: (blocking = false) => ends.push(blocking),
            })
        );

        expect(native.capabilities()).toEqual({ tray: true, notch: true, dynamicIsland: true, islandDisplay: false });

        const waiting: NativeIslandGroup = {
            title: 'Need your attention',
            waiting: true,
            entries: [
                {
                    id: 'c2',
                    title: 'Approve deploy',
                    kind: 'chat',
                    depth: 0,
                    space: 'Clowdy',
                    tone: 'accent',
                    ring: false,
                    live: false,
                    projectId: 'p1',
                    chatId: 'c2',
                },
            ],
        };
        native.update({
            ...snapshot({ working: 2, unread: 1, attention: 1, drafts: 3 }),
            placement: 'dynamic-island',
            hideWhenIdle: true,
            island: [waiting],
        });

        expect(native.enabled).toBe(true);
        expect(trays).toHaveLength(0);
        expect(updates).toHaveLength(1);
        expect(updates[0]).toMatchObject({
            visible: true,
            working: 2,
            unread: 1,
            attention: 1,
            drafts: 3,
        });
        expect(JSON.parse(updates[0].groupsJson)).toEqual([waiting]);

        expect(
            native.notify({
                kind: 'attention',
                title: 'Approve deploy',
                body: 'Chat needs your attention',
                projectName: 'Clowdy',
                projectIcon: { hue: 145, personal: false },
                projectId: 'p1',
                chatId: 'c2',
            })
        ).toBe(true);
        expect(liveNotifies).toHaveLength(1);
        expect(liveNotifies[0]).toMatchObject({
            kind: 'attention',
            title: 'Approve deploy',
            body: 'Chat needs your attention',
            projectName: 'Clowdy',
            projectHue: 145,
            projectPersonal: false,
            projectId: 'p1',
            chatId: 'c2',
        });

        native.dismissLiveActivity('alert');
        native.dismissLiveActivity('island');
        expect(dismisses).toEqual(['alert', 'island']);

        // Idle or drafts-only with hideWhenIdle stops displaying the Live Activity while keeping native mode enabled.
        native.update({ ...snapshot({ drafts: 2 }), placement: 'dynamic-island', hideWhenIdle: true });
        expect(updates.at(-1)?.visible).toBe(false);
        expect(native.enabled).toBe(true);

        // Unavailable Dynamic Island (for example dev build) falls back to the notch wing instead of losing output.
        islandAvailable = false;
        native.update({ ...snapshot({ working: 1 }), placement: 'dynamic-island', hideWhenIdle: true });
        expect(ends).toContain(false);

        native.dispose();
    });

    it('tells once when a display with an island comes or goes', () => {
        let island = false;
        const onCapabilitiesChange = vi.fn();
        const native = new NativeActivity(
            { open: () => {}, onCapabilitiesChange, quit: () => {} },
            () => undefined,
            () => ({
                hasNotch: () => false,
                hasIsland: () => island,
                create: () => ({ update: () => {}, dispose: () => {} }),
            }),
            () => undefined
        );
        native.displaysChanged();
        onCapabilitiesChange.mockClear();
        native.displaysChanged();
        expect(onCapabilitiesChange).not.toHaveBeenCalled();
        island = true;
        native.displaysChanged();
        native.displaysChanged();
        expect(onCapabilitiesChange.mock.calls).toEqual([
            [{ tray: true, notch: false, dynamicIsland: false, islandDisplay: true }],
        ]);
    });

    it('waits without a tray icon when the automatic place loses its notch, and tells when the notch is back', () => {
        let notch = true;
        let onAvailabilityChange: ((available: boolean) => void) | undefined;
        const onCapabilitiesChange = vi.fn();
        const native = new NativeActivity(
            { open: () => {}, onCapabilitiesChange, quit: () => {} },
            () => undefined,
            () => ({
                hasNotch: () => notch,
                create: callbacks => {
                    onAvailabilityChange = callbacks.onAvailabilityChange;
                    return { update: () => {}, dispose: () => {} };
                },
            }),
            () => undefined
        );
        const automatic = { ...snapshot({ working: 1 }), automatic: true, placement: 'notch' as const };
        native.displaysChanged();
        native.update(automatic);
        notch = false;
        onAvailabilityChange!(false);
        expect(trays).toHaveLength(0);
        native.update({ ...automatic, enabled: false, placement: 'menu-bar' });
        // The lid opened again before the check that follows a display change.
        notch = true;
        native.displaysChanged();
        expect(onCapabilitiesChange).toHaveBeenLastCalledWith(expect.objectContaining({ notch: true }));
        expect(onCapabilitiesChange).toHaveBeenCalledTimes(3);
    });

    it('ends Live Activity synchronously when disposed', () => {
        const ends: boolean[] = [];
        const native = new NativeActivity(
            { open: () => {}, quit: () => {} },
            () => undefined,
            () => undefined,
            () => ({
                isAvailable: () => true,
                update: () => {},
                end: (blocking = false) => ends.push(blocking),
            })
        );

        native.update({ ...snapshot({ working: 1 }), placement: 'dynamic-island', hideWhenIdle: true });
        native.dispose();
        expect(ends).toEqual([true]);
    });
});
