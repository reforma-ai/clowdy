import {
    dispatchNativeBack,
    getMobilePlatformHooks,
    registerNativeBackHandler,
} from '@clowdy/app/platform/mobileHooks';
import { devicePreferences } from '@clowdy/app/stores/devicePreferences';
import { observable, runInAction } from 'mobx';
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
    const backendConnections = [
        {
            id: 'cloud',
            name: 'Clowdy Cloud',
            url: 'https://cloud.clowdy.app',
            backendId: 'cloud-backend',
            kind: 'remote' as const,
            builtin: true,
            ca: null,
            user: { id: 'user-1', name: 'Max' },
            status: 'connected' as const,
        },
        {
            id: 'self',
            name: 'Self-hosted',
            url: 'https://self.example',
            backendId: 'self-backend',
            kind: 'remote' as const,
            builtin: false,
            ca: null,
            user: { id: 'user-2', name: 'Max' },
            status: 'connected' as const,
        },
    ];
    return {
        listeners,
        listen,
        backendConnections,
        getPlatform: vi.fn(() => 'android'),
        getInfo: vi.fn(async () => ({ id: 'app.clowdy.mobile', version: '0.1.0' })),
        closeAll: vi.fn(async () => undefined),
        isPushConfigured: vi.fn(async () => ({ configured: true })),
        rmdir: vi.fn(async (_options: unknown) => undefined),
        checkPermissions: vi.fn(async () => ({ display: 'granted' })),
        requestPermissions: vi.fn(async () => ({ display: 'granted' })),
        createChannel: vi.fn(async (_channel: unknown) => undefined),
        schedule: vi.fn(async (_options: unknown) => undefined),
        showStatusNotification: vi.fn(async (_options: unknown) => undefined),
        removeStatusNotification: vi.fn(async (_options: unknown) => undefined),
        clearStatusNotifications: vi.fn(async () => undefined),
        beforeSignOutListeners: new Set<(connectionId: string, deletePush: () => void) => void>(),
        takePushSyncNeeded: vi.fn(async () => ({ needed: false })),
        cacheSpaceIcon: vi.fn(async (_options: unknown) => undefined),
        clearSpaceIcon: vi.fn(async (_options: unknown) => undefined),
        pushRegister: vi.fn(async () => undefined),
        getDeliveredNotifications: vi.fn(async () => ({ notifications: [] as any[] })),
        removeDeliveredNotifications: vi.fn(async (_delivered: unknown) => undefined),
        backendRequest: vi.fn(
            async (req: {
                connectionId: string;
                path: string;
            }): Promise<{
                ok: boolean;
                status: number;
                body: unknown;
            }> => {
                if (req.path === '/v1/session/push') {
                    return { ok: true, status: 200, body: { active: req.connectionId === 'cloud' } };
                }
                return { ok: true, status: 200, body: [] };
            }
        ),
        share: vi.fn(async (_options: unknown) => ({ activityType: '' })),
        writeFile: vi.fn(async (_options: unknown) => ({ uri: 'file:///cache/shared.bin' })),
        minimize: vi.fn(async () => undefined),
        wakePoll: vi.fn(),
        sshStart: vi.fn(),
        sshStop: vi.fn(),
        sshActive: vi.fn(),
        sshWake: vi.fn(),
        sshPush: vi.fn(),
        androidCheck: vi.fn(async () => null),
        webCheck: vi.fn(async () => undefined),
        webSetChannel: vi.fn(),
    };
});
vi.mock('@capacitor/app', () => ({
    App: {
        addListener: boundary.listen,
        getInfo: boundary.getInfo,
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
vi.mock('@capacitor/push-notifications', () => ({
    PushNotifications: {
        addListener: boundary.listen,
        register: boundary.pushRegister,
        getDeliveredNotifications: boundary.getDeliveredNotifications,
        removeDeliveredNotifications: boundary.removeDeliveredNotifications,
    },
}));
vi.mock('@clowdy/app/theme', () => ({ onSystemBarThemeChange: () => () => undefined }));
vi.mock('@clowdy/app/stores/accountPreferences', () => ({ accountPreferences: { isHeld: () => false } }));
vi.mock('@clowdy/app/stores/devicePreferences', async () => {
    const { observable } = await import('mobx');
    return { devicePreferences: observable({ isShared: false, values: {} }) };
});
vi.mock('./androidUpdates', () => ({ androidUpdates: { check: boundary.androidCheck } }));
vi.mock('./mobileOta', async () => {
    const { observable } = await import('mobx');
    const mobileOta = observable({
        channel: 'stable',
        canSelectDev: true,
        check: boundary.webCheck,
        setChannel: async (channel: string) => {
            runInAction(() => (mobileOta.channel = channel));
            boundary.webSetChannel(channel);
        },
    });
    return { mobileOta };
});
vi.mock('./clowdyNative', () => ({
    isNativeMobile: () => true,
    ClowdyNative: {
        wsCloseAll: boundary.closeAll,
        isPushConfigured: boundary.isPushConfigured,
        showStatusNotification: boundary.showStatusNotification,
        removeStatusNotification: boundary.removeStatusNotification,
        clearStatusNotifications: boundary.clearStatusNotifications,
        takePushSyncNeeded: boundary.takePushSyncNeeded,
        cacheSpaceIcon: boundary.cacheSpaceIcon,
        clearSpaceIcon: boundary.clearSpaceIcon,
    },
}));
vi.mock('./mobileBackends', () => ({
    mobileBackends: {
        wakeSignInPoll: boundary.wakePoll,
        onBeforeSignOut: (listener: (connectionId: string, deletePush: () => void) => void) => {
            boundary.beforeSignOutListeners.add(listener);
            return () => boundary.beforeSignOutListeners.delete(listener);
        },
        bridge: {
            list: async () => boundary.backendConnections,
            request: boundary.backendRequest,
            onChange: () => () => undefined,
        },
    },
}));
vi.mock('./mobileSshKeys', () => ({
    mobileSshKeys: {
        start: (options: unknown) => {
            boundary.sshStart(options);
            return boundary.sshStop;
        },
        setActive: boundary.sshActive,
        wake: boundary.sshWake,
        pushChanged: boundary.sshPush,
    },
}));

let stop: () => void;
beforeEach(async () => {
    vi.clearAllMocks();
    boundary.beforeSignOutListeners.clear();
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
        spaceName: 'Clowdy',
        status: 'reply' as const,
    };

    it('posts Android notifications in the foreground and background and opens the chat on tap', async () => {
        const notifications = getMobilePlatformHooks().notifications!;
        const versioned = { ...notification, daemonId: 'enrolled:cloud:m1', eventId: 'reply_1' };
        await notifications.show(versioned, true);
        boundary.listeners.get('appStateChange')!({ isActive: false });
        await notifications.show(versioned, false);
        expect(boundary.createChannel).toHaveBeenCalledTimes(2);
        expect(boundary.createChannel).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'chat-activity', importance: 4 })
        );
        expect(boundary.showStatusNotification).toHaveBeenNthCalledWith(1, {
            id: expect.any(Number),
            title: notification.title,
            body: notification.body,
            kind: 'reply',
            space: 'Clowdy',
            sound: true,
            machineId: 'm1',
            eventId: 'reply_1',
            extra: { projectId: 'project-1', chatId: 'chat-1', daemonId: 'enrolled:cloud:m1' },
        });
        expect(boundary.showStatusNotification).toHaveBeenNthCalledWith(2, expect.objectContaining({ sound: false }));
        expect(boundary.schedule).not.toHaveBeenCalled();
        const scheduled = boundary.showStatusNotification.mock.calls[0]![0];
        const clicked = vi.fn();
        const unsubscribe = onNotificationClick(clicked);
        const onAction = boundary.listeners.get('localNotificationActionPerformed')!;
        onAction({ actionId: 'dismiss', notification: scheduled });
        expect(clicked).not.toHaveBeenCalled();
        onAction({ actionId: 'tap', notification: scheduled });
        expect(clicked).toHaveBeenCalledWith({
            projectId: 'project-1',
            chatId: 'chat-1',
            daemonId: 'enrolled:cloud:m1',
        });
        unsubscribe();
    });

    it('presents iPhone notifications via native Space-icon delivery and falls back to Capacitor on older shells', async () => {
        stop();
        boundary.createChannel.mockClear();
        boundary.getPlatform.mockReturnValue('ios');
        stop = installPlatformBridge();
        const notifications = getMobilePlatformHooks().notifications!;
        await notifications.show(notification, true);
        await notifications.show(notification, false);
        expect(boundary.createChannel).not.toHaveBeenCalled();
        expect(boundary.showStatusNotification).toHaveBeenNthCalledWith(1, {
            id: expect.any(Number),
            title: notification.title,
            body: notification.body,
            kind: 'reply',
            space: 'Clowdy',
            sound: true,
            extra: { projectId: 'project-1', chatId: 'chat-1', daemonId: 'device-1' },
        });
        expect(boundary.showStatusNotification).toHaveBeenNthCalledWith(2, expect.objectContaining({ sound: false }));
        expect(boundary.schedule).not.toHaveBeenCalled();

        boundary.showStatusNotification.mockRejectedValueOnce(new Error('UNIMPLEMENTED'));
        await notifications.show(notification, true);
        expect(boundary.schedule).toHaveBeenCalledWith({
            notifications: [expect.objectContaining({ foreground: true, sound: 'default' })],
        });
    });

    it('takes the delivered notifications of a chat or a run away on an iPhone', async () => {
        stop();
        boundary.getPlatform.mockReturnValue('ios');
        boundary.isPushConfigured.mockResolvedValueOnce({ configured: true } as never);
        stop = installPlatformBridge();
        await new Promise(resolve => setTimeout(resolve, 0));
        const own = { id: 'push-1', data: { chatId: 'atr_1' } };
        boundary.getDeliveredNotifications.mockResolvedValueOnce({
            notifications: [own, { id: 'push-2', data: { chatId: 'atr_2' } }],
        } as never);

        await getMobilePlatformHooks().notifications!.remove!({ chatId: 'atr_1', daemonId: 'enrolled:cloud:m1' });

        expect(boundary.removeDeliveredNotifications).toHaveBeenCalledWith({ notifications: [own] });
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

    it('shares text and treats a dismissed native sheet as cancellation', async () => {
        const { shareText } = getMobilePlatformHooks();
        expect(await shareText!({ text: 'ecdsa-sha2-nistp256 AAAA phone', title: 'phone' })).toBe(true);
        expect(await shareText!({ text: 'key' })).toBe(true);
        expect(boundary.share.mock.calls).toEqual([
            [{ text: 'ecdsa-sha2-nistp256 AAAA phone', title: 'phone' }],
            [{ text: 'key' }],
        ]);
        boundary.share.mockRejectedValueOnce(new Error('Share canceled'));
        expect(await shareText!({ text: 'key' })).toBe(false);
        boundary.share.mockRejectedValueOnce(new Error('No activity'));
        await expect(shareText!({ text: 'key' })).rejects.toThrow('No activity');
    });

    it('opens and closes SSH key channels with the app, and wakes them for the network and a tapped request', () => {
        expect(boundary.sshStart).toHaveBeenCalledTimes(1);
        boundary.listeners.get('appStateChange')!({ isActive: false });
        boundary.listeners.get('appStateChange')!({ isActive: true });
        expect(boundary.sshActive.mock.calls).toEqual([[false], [true]]);
        boundary.listeners.get('networkStatusChange')!({ connected: false });
        expect(boundary.sshWake).not.toHaveBeenCalled();
        boundary.listeners.get('networkStatusChange')!({ connected: true });

        const clicked = vi.fn();
        const unsubscribe = onNotificationClick(clicked);
        const approval = { projectId: 'ssh-approval', chatId: 'ssh-approval' };
        boundary.listeners.get('pushNotificationActionPerformed')!({
            actionId: 'tap',
            notification: { id: 'p1', data: { ...approval, machineId: 'm1' } },
        });
        const local = boundary.listeners.get('localNotificationActionPerformed')!;
        local({ actionId: 'tap', notification: { extra: { ...approval, machineId: 'm2' } } });
        local({ actionId: 'tap', notification: { extra: { ...approval, daemonId: 'enrolled:cloud:m3' } } });
        expect(boundary.sshWake.mock.calls).toEqual([[], ['m1'], ['m2'], ['m3']]);
        expect(clicked).not.toHaveBeenCalled();
        unsubscribe();
        stop();
        expect(boundary.sshStop).toHaveBeenCalledTimes(1);
    });

    it('connects for an SSH request that arrives while the app is open, and stays away in the background', () => {
        const receive = boundary.listeners.get('pushNotificationReceived')!;
        const push = { data: { projectId: 'ssh-approval', chatId: 'ssh-approval', machineId: 'm1' } };
        boundary.listeners.get('appStateChange')!({ isActive: false });
        receive(push);
        expect(boundary.sshWake).not.toHaveBeenCalled();
        boundary.listeners.get('appStateChange')!({ isActive: true });
        receive(push);
        expect(boundary.sshWake.mock.calls).toEqual([['m1']]);
    });

    it('tells the key sharing where pushes arrive', async () => {
        const { isPushActive } = boundary.sshStart.mock.calls[0]![0];
        await vi.waitFor(() => expect(boundary.pushRegister).toHaveBeenCalled());
        expect(isPushActive('enrolled:cloud:m1')).toBeUndefined();
        boundary.listeners.get('registration')!({ value: 'token-1' });
        await vi.waitFor(() => expect(isPushActive('enrolled:cloud:m1')).toBe(true));
        await vi.waitFor(() => expect(isPushActive('enrolled:self:m2')).toBe(false));
        expect(boundary.sshPush).toHaveBeenCalled();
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
        expect(boundary.showStatusNotification).not.toHaveBeenCalled();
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

    it.each(['android', 'ios'])(
        'looks for updates on %s at start, then on resume only after a while',
        async platform => {
            vi.useFakeTimers({ toFake: ['Date'] });
            try {
                // Past the wait that the tests before have begun.
                vi.setSystemTime(Date.now() + (platform === 'ios' ? 48 : 24) * 60 * 60 * 1000);
                stop();
                boundary.getPlatform.mockReturnValue(platform);
                stop = installPlatformBridge();
                expect(getMobilePlatformHooks().webOta).toBeDefined();
                expect(Boolean(getMobilePlatformHooks().appUpdates)).toBe(platform === 'android');

                boundary.webCheck.mockRejectedValueOnce(new Error('Offline'));
                const resume = () => boundary.listeners.get('appStateChange')!({ isActive: true });
                const detach = attachMobileRoot({ wake: vi.fn() } as unknown as RootStore);
                await Promise.resolve();
                await Promise.resolve();
                resume();
                expect(boundary.webCheck).toHaveBeenCalledTimes(1);
                vi.setSystemTime(Date.now() + 6 * 60 * 1000);
                resume();
                expect(boundary.webCheck).toHaveBeenCalledTimes(2);
                expect(boundary.androidCheck).toHaveBeenCalledTimes(platform === 'android' ? 1 : 0);
                detach();
            } finally {
                vi.useRealTimers();
            }
        }
    );

    it('follows the release channel another device of the account chose, and only that', () => {
        const account = devicePreferences as { isShared: boolean; values: { releaseChannel?: 'stable' | 'dev' } };
        const choose = (releaseChannel: 'stable' | 'dev') => runInAction(() => (account.values = { releaseChannel }));
        choose('dev');
        const detach = attachMobileRoot({ wake: vi.fn() } as unknown as RootStore);
        expect(boundary.webSetChannel).not.toHaveBeenCalled();
        runInAction(() => (account.isShared = true));
        expect(boundary.webSetChannel.mock.calls).toEqual([['dev']]);

        // The choice of this phone goes to the shell first, and comes back from the account as the same one.
        void getMobilePlatformHooks().webOta!.setChannel('stable');
        choose('stable');
        expect(boundary.webSetChannel.mock.calls).toEqual([['dev'], ['stable']]);
        choose('dev');
        expect(boundary.webSetChannel.mock.calls).toEqual([['dev'], ['stable'], ['dev']]);
        detach();
        choose('stable');
        expect(boundary.webSetChannel).toHaveBeenCalledTimes(3);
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

    it('creates Android notification channels on launch before any local notification', () => {
        expect(boundary.createChannel).toHaveBeenCalledTimes(2);
        expect(boundary.createChannel).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'chat-activity', importance: 4 })
        );
        expect(boundary.createChannel).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'chat-activity-silent', importance: 2 })
        );
    });

    it('suppresses background local notifications only for backends with active push', async () => {
        await vi.waitFor(() => expect(boundary.pushRegister).toHaveBeenCalledTimes(1));
        boundary.listeners.get('registration')!({ value: 'fcm-token-1' });
        await vi.waitFor(() => expect(boundary.backendRequest).toHaveBeenCalledTimes(2));

        const notifications = getMobilePlatformHooks().notifications!;
        const cloudChat = { ...notification, daemonId: 'enrolled:cloud:m1' };
        const selfChat = { ...notification, daemonId: 'enrolled:self:m2' };

        // Foreground: local notifications still show for every backend (pushes have presentationOptions: []).
        await notifications.show(cloudChat, true);
        expect(boundary.showStatusNotification).toHaveBeenCalledTimes(1);

        // Background: active push backend stays silent, inactive backend still schedules locally.
        boundary.listeners.get('appStateChange')!({ isActive: false });
        await notifications.show(cloudChat, true);
        expect(boundary.showStatusNotification).toHaveBeenCalledTimes(1);
        await notifications.show(selfChat, true);
        expect(boundary.showStatusNotification).toHaveBeenCalledTimes(2);
    });

    it('clears a selected chat even with an offline stale source cursor', async () => {
        boundary.listeners.get('pushNotificationActionPerformed')!({
            actionId: 'tap',
            notification: { id: 'p1', data: { projectId: 'proj-cold', chatId: 'chat-cold', machineId: 'm1' } },
        });
        const clicked = vi.fn();
        const unsubscribe = onNotificationClick(clicked);
        expect(clicked).toHaveBeenCalledWith({
            projectId: 'proj-cold',
            chatId: 'chat-cold',
        });
        unsubscribe();

        const selectedProjectUi = observable({ chatId: null as string | null, draft: false });
        const root = observable({
            wake: vi.fn(),
            showsProjectScreen: true,
            selectedProjectUi,
            resolveDaemonId: () => 'enrolled:cloud:m1',
            daemons: { sessions: new Map([['enrolled:cloud:m1', { cursor: 42 }]]) },
        });
        const detach = attachMobileRoot(root as unknown as RootStore);
        runInAction(() => {
            selectedProjectUi.chatId = 'chat-open';
        });
        await vi.waitFor(() =>
            expect(boundary.removeStatusNotification).toHaveBeenCalledWith({
                chatId: 'chat-open',
                machineId: 'm1',
            })
        );
        detach();
    });

    it('clears Android conversation shortcuts on sign-out and leaves iOS untouched', async () => {
        for (const listener of boundary.beforeSignOutListeners) listener('cloud', () => undefined);
        expect(boundary.clearStatusNotifications).toHaveBeenCalledTimes(1);

        stop();
        boundary.clearStatusNotifications.mockClear();
        boundary.beforeSignOutListeners.clear();
        boundary.getPlatform.mockReturnValue('ios');
        stop = installPlatformBridge();
        for (const listener of boundary.beforeSignOutListeners) listener('cloud', () => undefined);
        expect(boundary.clearStatusNotifications).not.toHaveBeenCalled();
    });
});
