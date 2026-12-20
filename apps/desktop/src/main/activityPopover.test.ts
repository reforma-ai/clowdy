import { EventEmitter } from 'node:events';
import { systemPreferences } from 'electron';
import { describe, expect, it, vi } from 'vitest';

import { IPC_CHANNELS } from '../shared/bridge';
import { attachAskOverlay } from './askOverlay';

vi.mock('electron', () => ({
    screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 32, width: 1728, height: 1085 } }) },
    systemPreferences: {
        getAnimationSettings: vi.fn(() => ({
            prefersReducedMotion: true,
            scrollAnimationsEnabledBySystem: true,
            shouldRenderRichAnimation: true,
        })),
    },
}));
vi.mock('./contextMenu', () => ({ attachContextMenu: () => {} }));

const {
    ACTIVITY_POPOVER_NAME,
    ACTIVITY_POPOVER_URL,
    ActivityPopoverController,
    computePopoverBounds,
    POPOVER_SHADOW_PAD,
    WIN32_POPOVER_SHADOW_PAD,
} = await import('./activityPopover');

function fakeWindow(id = 10) {
    const win = new EventEmitter() as EventEmitter & Record<string, unknown>;
    const webContents = new EventEmitter() as EventEmitter & Record<string, unknown>;
    let visible = false;
    let bounds = { x: 0, y: 0, width: 0, height: 0 };
    webContents.id = id;
    webContents.mainFrame = { url: 'app://clowdy/index.html' };
    webContents.send = vi.fn();
    win.webContents = webContents;
    win.isDestroyed = () => false;
    win.isMinimized = () => false;
    win.isVisible = () => visible;
    win.isFocused = () => false;
    win.getContentBounds = () => ({ x: 0, y: 0, width: 800, height: 600 });
    win.getContentSize = () => [800, 600];
    win.show = vi.fn(() => {
        visible = true;
    });
    win.hide = vi.fn(() => {
        visible = false;
    });
    win.focus = vi.fn();
    win.destroy = vi.fn(() => {
        win.emit('closed');
    });
    win.setAlwaysOnTop = vi.fn();
    win.setVisibleOnAllWorkspaces = vi.fn();
    win.setOpacity = vi.fn();
    win.invalidateShadow = vi.fn();
    win.setBounds = vi.fn((next: typeof bounds) => {
        bounds = next;
    });
    win.setPosition = vi.fn((x: number, y: number) => {
        bounds = { ...bounds, x, y };
    });
    win.getBounds = () => bounds;
    return win as EventEmitter &
        Record<string, unknown> & {
            getBounds: () => typeof bounds;
            destroy: ReturnType<typeof vi.fn>;
            show: ReturnType<typeof vi.fn>;
            setOpacity: ReturnType<typeof vi.fn>;
        };
}

describe('activity popover', () => {
    it('places notch popovers centered below the notch and clamps to workArea', () => {
        const workArea = { x: 0, y: 32, width: 1728, height: 1085 };
        const notchBounds = computePopoverBounds(
            { x: 956, y: 0, width: 62, height: 32, source: 'notch' },
            { width: 288, height: 240 },
            workArea,
            0
        );
        expect(notchBounds).toEqual({
            x: 956 + 31 - 144,
            y: 32 + 6,
            width: 288,
            height: 240,
        });

        // Tray anchors center beneath the icon when space allows, and clamp near the right screen edge.
        const centeredTrayBounds = computePopoverBounds(
            { x: 1300, y: 0, width: 40, height: 32, source: 'tray' },
            { width: 288, height: 240 },
            workArea,
            0
        );
        expect(centeredTrayBounds).toEqual({
            x: 1300 + 20 - 144,
            y: 32 + 6,
            width: 288,
            height: 240,
        });

        const trayBounds = computePopoverBounds(
            { x: 1690, y: 0, width: 34, height: 32, source: 'tray' },
            { width: 288, height: 240 },
            workArea,
            WIN32_POPOVER_SHADOW_PAD
        );
        expect(trayBounds.x + trayBounds.width - WIN32_POPOVER_SHADOW_PAD).toBeLessThanOrEqual(1720);

        // Windows bottom taskbar places the popover above the anchor.
        const winBounds = computePopoverBounds(
            { x: 1500, y: 1040, width: 32, height: 40, source: 'tray' },
            { width: 288, height: 240 },
            { x: 0, y: 0, width: 1920, height: 1040 },
            WIN32_POPOVER_SHADOW_PAD
        );
        expect(winBounds.y + winBounds.height - WIN32_POPOVER_SHADOW_PAD).toBe(1040 - 6);
        expect(POPOVER_SHADOW_PAD).toBe(process.platform === 'darwin' ? 0 : WIN32_POPOVER_SHADOW_PAD);
    });

    it('authorizes only the fixed same-origin popup for the owner and guards blur-then-click toggles', () => {
        let clock = 1000;
        const onFallbackOpen = vi.fn();
        const controller = new ActivityPopoverController(
            { onFallbackOpen, onOpenApp: () => {} },
            () => ({ x: 0, y: 32, width: 1728, height: 1085 }),
            () => clock
        );
        const owner = fakeWindow(1);
        const child = fakeWindow(2);
        controller.attachOwner(owner as never);

        expect(
            controller.allowWindowOpen(
                owner.webContents as never,
                'https://evil.test/ask-overlay.html',
                ACTIVITY_POPOVER_NAME
            )
        ).toBeUndefined();
        expect(
            controller.allowWindowOpen(owner.webContents as never, ACTIVITY_POPOVER_URL, 'other-name')
        ).toBeUndefined();
        expect(
            controller.allowWindowOpen(owner.webContents as never, ACTIVITY_POPOVER_URL, ACTIVITY_POPOVER_NAME)?.action
        ).toBe('allow');

        (owner.webContents as EventEmitter).emit('did-create-window', child, { frameName: ACTIVITY_POPOVER_NAME });

        const trayAnchor = { x: 1400, y: 0, width: 40, height: 32, source: 'tray' as const };
        controller.setContentSize({ width: 288, height: 180 });
        controller.toggle(trayAnchor);
        expect(controller.isOpen).toBe(true);
        expect(child.show).toHaveBeenCalledOnce();

        // Simulate clicking the tray icon while the popover has focus: blur hides first, then click arrives 50 ms later.
        child.emit('blur');
        expect(controller.isOpen).toBe(false);
        clock += 50;
        controller.toggle(trayAnchor);
        expect(controller.isOpen).toBe(false);

        // Next click past the guard opens it again.
        clock += 300;
        controller.toggle(trayAnchor);
        expect(controller.isOpen).toBe(true);
        controller.dispose();
    });

    it.runIf(process.platform === 'darwin')('opens from the notch without resizing and stops on dismiss', () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        const animationSettings = vi.mocked(systemPreferences.getAnimationSettings);
        animationSettings.mockReturnValueOnce({ ...animationSettings(), prefersReducedMotion: false });
        const workArea = { x: 0, y: 32, width: 1728, height: 1085 };
        const controller = new ActivityPopoverController(
            { onFallbackOpen: () => {}, onOpenApp: () => {} },
            () => workArea
        );
        const owner = fakeWindow(1);
        const child = fakeWindow(2);
        const anchor = { x: 956, y: 0, width: 62, height: 32, source: 'notch' as const };
        try {
            controller.attachOwner(owner as never);
            const popup = controller.allowWindowOpen(
                owner.webContents as never,
                ACTIVITY_POPOVER_URL,
                ACTIVITY_POPOVER_NAME
            );
            expect(popup).toMatchObject({ overrideBrowserWindowOptions: { vibrancy: 'menu', hasShadow: true } });
            (owner.webContents as EventEmitter).emit('did-create-window', child, { frameName: ACTIVITY_POPOVER_NAME });

            controller.setContentSize({ width: 288, height: 180 });
            controller.show(anchor);
            const opening = child.getBounds();
            expect(opening).toEqual({ x: 843, y: 33, width: 288, height: 180 });
            expect(child.setOpacity).toHaveBeenLastCalledWith(0);

            vi.advanceTimersByTime(64);
            const partial = child.getBounds();
            expect(partial).toMatchObject({ x: 843, width: 288, height: 180 });
            expect(partial.y).toBeGreaterThan(opening.y);
            expect(partial.y).toBeLessThan(38);
            controller.hide();
            vi.advanceTimersByTime(200);
            expect(child.getBounds()).toEqual(partial);

            // A second open with Reduce Motion uses its full bounds from the first frame.
            controller.show(anchor);
            expect(child.getBounds()).toEqual({ x: 843, y: 38, width: 288, height: 180 });
            expect(child.setOpacity).toHaveBeenLastCalledWith(0);
            vi.advanceTimersByTime(112);
            expect(child.setOpacity).toHaveBeenLastCalledWith(1);
        } finally {
            controller.dispose();
            vi.useRealTimers();
        }
    });

    it('coexists with attachAskOverlay without destroying the popover window and resets on navigation', () => {
        const onFallbackOpen = vi.fn();
        const controller = new ActivityPopoverController({ onFallbackOpen, onOpenApp: () => {} }, () => ({
            x: 0,
            y: 32,
            width: 1728,
            height: 1085,
        }));
        const owner = fakeWindow(10);
        const child = fakeWindow(11);
        attachAskOverlay(owner as never);
        controller.attachOwner(owner as never);

        expect(
            controller.allowWindowOpen(owner.webContents as never, ACTIVITY_POPOVER_URL, ACTIVITY_POPOVER_NAME)?.action
        ).toBe('allow');
        (owner.webContents as EventEmitter).emit('did-create-window', child, { frameName: ACTIVITY_POPOVER_NAME });
        expect(child.destroy).not.toHaveBeenCalled();
        expect(controller.isChild(child as never)).toBe(true);
        expect(controller.ownerOf(child as never)).toBe(owner);

        const anchor = { x: 1400, y: 0, width: 40, height: 32, source: 'tray' as const };
        controller.setContentSize({ width: 288, height: 180 });
        controller.toggle(anchor);
        expect(controller.isOpen).toBe(true);
        // Second click from same anchor closes it.
        controller.toggle(anchor);
        expect(controller.isOpen).toBe(false);

        controller.toggle(anchor);
        expect(controller.isOpen).toBe(true);
        (owner.webContents as EventEmitter).emit('did-start-navigation', {}, 'app://clowdy/', false, true);
        expect(child.destroy).toHaveBeenCalledOnce();
        expect(controller.isOpen).toBe(false);

        // Missing child falls back to opening the main window.
        controller.toggle(anchor);
        expect(onFallbackOpen).toHaveBeenCalledOnce();
        controller.dispose();
    });

    it('validates IPC senders/sizes and handles resize, hide, and openApp actions', () => {
        const onOpenApp = vi.fn();
        const onFallbackOpen = vi.fn();
        const controller = new ActivityPopoverController({ onFallbackOpen, onOpenApp }, () => ({
            x: 0,
            y: 32,
            width: 1728,
            height: 1085,
        }));
        const owner = fakeWindow(20);
        const child = fakeWindow(21);
        controller.attachOwner(owner as never);
        controller.allowWindowOpen(owner.webContents as never, ACTIVITY_POPOVER_URL, ACTIVITY_POPOVER_NAME);
        (owner.webContents as EventEmitter).emit('did-create-window', child, { frameName: ACTIVITY_POPOVER_NAME });

        const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
        controller.registerIpc(
            {
                handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
                    handlers.set(channel, handler);
                },
            } as never,
            'app://clowdy'
        );

        const trustedEvent = {
            sender: owner.webContents,
            senderFrame: (owner.webContents as Record<string, unknown>).mainFrame,
        };
        const untrustedEvent = {
            sender: { ...(owner.webContents as object), id: 999 },
            senderFrame: { url: 'https://evil.test' },
        };

        expect(() => handlers.get(IPC_CHANNELS.activityPopoverHide)!(untrustedEvent)).toThrow();
        expect(() =>
            handlers.get(IPC_CHANNELS.activityPopoverSize)!(trustedEvent, { width: 50, height: 50 })
        ).toThrow();

        const anchor = { x: 1400, y: 0, width: 40, height: 32, source: 'tray' as const };
        controller.toggle(anchor);
        expect(child.show).not.toHaveBeenCalled();
        expect(onFallbackOpen).toHaveBeenCalledOnce();
        expect(controller.isOpen).toBe(false);

        handlers.get(IPC_CHANNELS.activityPopoverSize)!(trustedEvent, { width: 288, height: 48 });
        controller.toggle(anchor);
        expect(child.show).toHaveBeenCalledOnce();
        expect(child.getBounds()).toMatchObject({
            width: 288 + POPOVER_SHADOW_PAD * 2,
            height: 48 + POPOVER_SHADOW_PAD * 2,
        });
        handlers.get(IPC_CHANNELS.activityPopoverSize)!(trustedEvent, { width: 360, height: 300 });
        expect(child.getBounds()).toMatchObject({
            width: 360 + POPOVER_SHADOW_PAD * 2,
            height: 300 + POPOVER_SHADOW_PAD * 2,
        });

        handlers.get(IPC_CHANNELS.activityPopoverOpenApp)!(trustedEvent, { settings: 'notifications' });
        expect(controller.isOpen).toBe(false);
        expect(onOpenApp).toHaveBeenCalledWith({ settings: 'notifications' });

        controller.toggle(anchor);
        handlers.get(IPC_CHANNELS.activityPopoverSize)!(trustedEvent, null);
        expect(controller.isOpen).toBe(false);
        child.show.mockClear();
        controller.toggle(anchor);
        expect(child.show).not.toHaveBeenCalled();
        controller.dispose();
    });
});
