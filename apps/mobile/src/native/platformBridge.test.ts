import {
    dispatchNativeBack,
    getMobilePlatformHooks,
    registerNativeBackHandler,
} from '@clowdy/app/platform/mobileHooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    attachMobileRoot,
    installPlatformBridge,
    onNotificationClick,
    requestNotificationsOnLaunch,
} from './platformBridge';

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
        getPlatform: vi.fn(() => 'android'),
        closeAll: vi.fn(async () => undefined),
        rmdir: vi.fn(async (_options: unknown) => undefined),
        checkPermissions: vi.fn(async () => ({ display: 'granted' })),
        requestPermissions: vi.fn(async () => ({ display: 'granted' })),
        createChannel: vi.fn(async (_channel: unknown) => undefined),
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
        minimizeApp: boundary.minimize,
    },
}));
vi.mock('@capacitor/browser', () => ({ Browser: { addListener: boundary.listen, open: vi.fn() } }));
vi.mock('@capacitor/core', () => ({
    Capacitor: { getPlatform: boundary.getPlatform },
    SystemBars: { setStyle: vi.fn(async () => undefined) },
    SystemBarsStyle: { Dark: 'DARK', Light: 'LIGHT' },
}));
vi.mock('@capacitor/clipboard', () => ({ Clipboard: { write: vi.fn() } }));
vi.mock('@capacitor/filesystem', () => ({
    Directory: { Cache: 'CACHE' },
    Filesystem: { writeFile: boundary.writeFile, rmdir: boundary.rmdir },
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
        checkPermissions: boundary.checkPermissions,
        requestPermissions: boundary.requestPermissions,
        createChannel: boundary.createChannel,
        schedule: boundary.schedule,
    },
}));
vi.mock('@clowdy/app/theme', () => ({ onSystemBarThemeChange: () => () => undefined }));
vi.mock('./androidUpdates', () => ({ androidUpdates: { check: async () => null } }));
vi.mock('./clowdyNative', () => ({ isNativeMobile: () => true, ClowdyNative: { wsCloseAll: boundary.closeAll } }));
vi.mock('./mobileBackends', () => ({ mobileBackends: { wakeSignInPoll: boundary.wakePoll } }));

let stop: () => void;
beforeEach(async () => {
    vi.clearAllMocks();
    boundary.getPlatform.mockReturnValue('android');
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

    it('posts Android notifications in the foreground and background and opens the chat on tap', async () => {
        const notifications = getMobilePlatformHooks().notifications!;
        await notifications.show(notification, true);
        boundary.listeners.get('appStateChange')!({ isActive: false });
        await notifications.show(notification, false);
        expect(boundary.createChannel).toHaveBeenCalledTimes(2);
        expect(boundary.createChannel).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'chat-activity', importance: 4 })
        );
        expect(boundary.schedule).toHaveBeenNthCalledWith(1, {
            notifications: [
                expect.objectContaining({ foreground: true, channelId: 'chat-activity', isExactNotification: false }),
            ],
        });
        expect(boundary.schedule).toHaveBeenNthCalledWith(2, {
            notifications: [expect.objectContaining({ foreground: true, channelId: 'chat-activity-silent' })],
        });
        const scheduled = boundary.schedule.mock.calls[0]![0] as { notifications: { extra: unknown }[] };
        expect(scheduled.notifications[0]!.extra).toEqual({
            projectId: 'project-1',
            chatId: 'chat-1',
            daemonId: 'device-1',
        });
        const clicked = vi.fn();
        const unsubscribe = onNotificationClick(clicked);
        const onAction = boundary.listeners.get('localNotificationActionPerformed')!;
        onAction({ actionId: 'dismiss', notification: scheduled.notifications[0] });
        expect(clicked).not.toHaveBeenCalled();
        onAction({ actionId: 'tap', notification: scheduled.notifications[0] });
        expect(clicked).toHaveBeenCalledWith({ projectId: 'project-1', chatId: 'chat-1', daemonId: 'device-1' });
        unsubscribe();
    });

    it('presents iPhone notifications in the foreground and adds sound only when requested', async () => {
        stop();
        boundary.getPlatform.mockReturnValue('ios');
        stop = installPlatformBridge();
        const notifications = getMobilePlatformHooks().notifications!;
        await notifications.show(notification, true);
        await notifications.show(notification, false);
        expect(boundary.createChannel).not.toHaveBeenCalled();
        expect(boundary.schedule).toHaveBeenNthCalledWith(1, {
            notifications: [expect.objectContaining({ foreground: true, sound: 'default' })],
        });
        expect(boundary.schedule).toHaveBeenNthCalledWith(2, {
            notifications: [expect.not.objectContaining({ sound: expect.anything() })],
        });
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

    it('clears stale native sockets and shared cache files at startup', () => {
        expect(boundary.closeAll).toHaveBeenCalledTimes(1);
        expect(boundary.rmdir).toHaveBeenCalledWith({ path: 'share', directory: 'CACHE', recursive: true });
    });

    it.each(['.', '..'])('normalizes the special filename %s before sharing', async name => {
        await getMobilePlatformHooks().saveOrShareFile!({ name, mediaType: 'text/plain', bytes: new Uint8Array([65]) });
        expect(boundary.writeFile).toHaveBeenCalledWith(
            expect.objectContaining({ path: expect.stringMatching(/^share\/[^/]+\/download$/) })
        );
    });

    it('does not request notification permission when delivering or resuming', async () => {
        const notifications = getMobilePlatformHooks().notifications!;
        boundary.checkPermissions.mockResolvedValueOnce({ display: 'prompt' });
        await notifications.show(notification, true);
        boundary.listeners.get('appStateChange')!({ isActive: false });
        boundary.checkPermissions.mockResolvedValueOnce({ display: 'denied' });
        await notifications.show(notification, true);
        expect(boundary.requestPermissions).not.toHaveBeenCalled();
        expect(boundary.schedule).not.toHaveBeenCalled();
        boundary.listeners.get('appStateChange')!({ isActive: true });
        await expect(notifications.requestPermission()).resolves.toBe('granted');
        expect(boundary.requestPermissions).toHaveBeenCalledTimes(1);
    });

    it('asks for notifications on launch only when the system has never asked', async () => {
        for (const display of ['granted', 'denied', 'prompt-with-rationale']) {
            boundary.checkPermissions.mockResolvedValueOnce({ display });
            await requestNotificationsOnLaunch();
        }
        expect(boundary.requestPermissions).not.toHaveBeenCalled();
        boundary.checkPermissions.mockResolvedValueOnce({ display: 'prompt' });
        await requestNotificationsOnLaunch();
        expect(boundary.requestPermissions).toHaveBeenCalledTimes(1);
        boundary.checkPermissions.mockRejectedValueOnce(new Error('unavailable'));
        await expect(requestNotificationsOnLaunch()).resolves.toBeUndefined();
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
