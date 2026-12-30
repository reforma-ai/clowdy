import {
    dispatchNativeBack,
    getMobilePlatformHooks,
    registerNativeBackHandler,
} from '@clowdy/app/platform/mobileHooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { attachMobileRoot, installPlatformBridge, onNotificationClick } from './platformBridge';

import type { RootStore } from '@clowdy/app/stores';

const boundary = vi.hoisted(() => {
    const listeners = new Map<string, (event: any) => void>();
    const listen = vi.fn(async (name: string, callback: (event: any) => void) => {
        listeners.set(name, callback);
        return {
            remove: vi.fn(async () => {
                listeners.delete(name);
            }),
        };
    });
    return {
        listeners,
        listen,
        schedule: vi.fn(async (_options: unknown) => undefined),
        share: vi.fn(async (_options: unknown) => ({ activityType: '' })),
        writeFile: vi.fn(async (_options: unknown) => ({ uri: 'file:///cache/shared.bin' })),
        minimize: vi.fn(async () => undefined),
        wakePoll: vi.fn(),
    };
});
vi.mock('@capacitor/app', () => ({
    App: {
        addListener: boundary.listen,
        getState: async () => ({ isActive: true }),
        minimizeApp: boundary.minimize,
    },
}));
vi.mock('@capacitor/browser', () => ({ Browser: { addListener: boundary.listen, open: vi.fn() } }));
vi.mock('@capacitor/core', () => ({
    Capacitor: { getPlatform: () => 'android' },
    SystemBars: { setStyle: vi.fn(async () => undefined) },
    SystemBarsStyle: { Dark: 'DARK', Light: 'LIGHT' },
}));
vi.mock('@capacitor/clipboard', () => ({ Clipboard: { write: vi.fn() } }));
vi.mock('@capacitor/filesystem', () => ({
    Directory: { Cache: 'CACHE' },
    Filesystem: { writeFile: boundary.writeFile },
}));
vi.mock('@capacitor/haptics', () => ({
    Haptics: { impact: vi.fn() },
    ImpactStyle: { Light: 'LIGHT', Medium: 'MEDIUM' },
}));
vi.mock('@capacitor/network', () => ({ Network: { addListener: boundary.listen } }));
vi.mock('@capacitor/share', () => ({ Share: { share: boundary.share } }));
vi.mock('@capacitor/splash-screen', () => ({ SplashScreen: { hide: vi.fn() } }));
vi.mock('@capacitor/status-bar', () => ({
    StatusBar: {
        setStyle: vi.fn(async () => undefined),
        setBackgroundColor: vi.fn(async () => undefined),
    },
    Style: { Dark: 'DARK', Light: 'LIGHT' },
}));
vi.mock('@capacitor/local-notifications', () => ({
    LocalNotifications: {
        addListener: boundary.listen,
        checkPermissions: async () => ({ display: 'granted' }),
        schedule: boundary.schedule,
    },
}));
vi.mock('@clowdy/app/theme', () => ({ onSystemBarThemeChange: () => () => undefined }));
vi.mock('./clowdyNative', () => ({ isNativeMobile: () => true }));
vi.mock('./mobileBackends', () => ({ mobileBackends: { wakeSignInPoll: boundary.wakePoll } }));

let stop: () => void;
beforeEach(async () => {
    vi.clearAllMocks();
    boundary.listeners.clear();
    stop = installPlatformBridge();
    await Promise.resolve();
});
afterEach(() => stop());

describe('native platform integration', () => {
    const notification = {
        title: 'Complete',
        body: 'Ready',
        projectId: 'project-1',
        chatId: 'chat-1',
        daemonId: 'device-1',
    };

    it('leaves foreground notifications in the app and routes background taps to the original chat', async () => {
        const hooks = getMobilePlatformHooks();
        expect(await hooks.notifyLocal!(notification)).toBe(false);
        expect(boundary.schedule).not.toHaveBeenCalled();
        boundary.listeners.get('appStateChange')!({ isActive: false });
        expect(await hooks.notifyLocal!(notification)).toBe(true);
        const scheduled = boundary.schedule.mock.calls[0]![0] as { notifications: { extra: unknown }[] };
        expect(scheduled.notifications[0]!.extra).toEqual({
            projectId: 'project-1',
            chatId: 'chat-1',
            daemonId: 'device-1',
        });
        const clicked = vi.fn();
        const unsubscribe = onNotificationClick(clicked);
        boundary.listeners.get('localNotificationActionPerformed')!({ notification: scheduled.notifications[0] });
        expect(clicked).toHaveBeenCalledWith({ projectId: 'project-1', chatId: 'chat-1', daemonId: 'device-1' });
        unsubscribe();
    });

    it('shares exact file bytes and treats a dismissed native sheet as cancellation', async () => {
        boundary.share.mockRejectedValueOnce(new Error('Share canceled'));
        expect(
            await getMobilePlatformHooks().saveOrShareFile!({
                name: 'report.bin',
                mediaType: 'application/octet-stream',
                bytes: new Uint8Array([0, 255, 128]),
            })
        ).toBe(false);
        expect(boundary.writeFile).toHaveBeenCalledWith(expect.objectContaining({ data: 'AP+A', directory: 'CACHE' }));
        expect(boundary.share).toHaveBeenCalledWith({ title: 'report.bin', url: 'file:///cache/shared.bin' });
    });

    it('wakes the root and sign-in polling after resume and reconnection', () => {
        const wake = vi.fn();
        const detach = attachMobileRoot({ wake } as unknown as RootStore);
        boundary.listeners.get('appStateChange')!({ isActive: true });
        boundary.listeners.get('networkStatusChange')!({ connected: true });
        boundary.listeners.get('browserFinished')!({});
        expect(wake.mock.calls).toEqual([['resume'], ['online']]);
        expect(boundary.wakePoll).toHaveBeenCalledTimes(3);
        detach();
    });

    it('handles one hardware back step and minimizes only at the root', () => {
        const handle = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
        const unregister = registerNativeBackHandler(handle);
        boundary.listeners.get('backButton')!({ canGoBack: true });
        expect(boundary.minimize).not.toHaveBeenCalled();
        boundary.listeners.get('backButton')!({ canGoBack: true });
        expect(boundary.minimize).toHaveBeenCalledTimes(1);
        expect(handle).toHaveBeenCalledTimes(2);
        unregister();
        expect(dispatchNativeBack()).toBe(false);
    });
});
