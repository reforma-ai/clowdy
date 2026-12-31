import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { Clipboard } from '@capacitor/clipboard';
import { Capacitor, type PluginListenerHandle, SystemBars, SystemBarsStyle } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Haptics, ImpactStyle } from '@capacitor/haptics';
import { LocalNotifications } from '@capacitor/local-notifications';
import { Network } from '@capacitor/network';
import { Share } from '@capacitor/share';
import { SplashScreen } from '@capacitor/splash-screen';
import { StatusBar, Style } from '@capacitor/status-bar';
import {
    dispatchNativeBack,
    getMobilePlatformHooks,
    registerMobilePlatformHooks,
} from '@clowdy/app/platform/mobileHooks';
import { onSystemBarThemeChange } from '@clowdy/app/theme';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';

import { androidUpdates } from './androidUpdates';
import { bytesToBase64 } from './base64';
import { ClowdyNative, isNativeMobile } from './clowdyNative';
import { mobileBackends } from './mobileBackends';

import type { NotificationTarget } from '@clowdy/app/bridge/bridge';
import type { RootStore } from '@clowdy/app/stores';

const notificationListeners = new Set<(target: NotificationTarget) => void>();
let pendingNotification: NotificationTarget | undefined;
let activeRoot: RootStore | undefined;
let notificationId = Math.floor(Date.now() % 2_000_000_000);
let nextAndroidUpdateCheck = 0;
let offeredAndroidVersion: string | undefined;

export function onNotificationClick(listener: (target: NotificationTarget) => void): () => void {
    notificationListeners.add(listener);
    if (pendingNotification) {
        const target = pendingNotification;
        pendingNotification = undefined;
        listener(target);
    }
    return () => void notificationListeners.delete(listener);
}

export function attachMobileRoot(root: RootStore): () => void {
    activeRoot = root;
    offerAndroidUpdate();
    return () => {
        if (activeRoot === root) activeRoot = undefined;
    };
}

function offerAndroidUpdate() {
    const updates = getMobilePlatformHooks().appUpdates;
    if (!activeRoot || !updates || Date.now() < nextAndroidUpdateCheck) return;

    nextAndroidUpdateCheck = Date.now() + 6 * 60 * 60 * 1000;
    void updates
        .check()
        .then(update => {
            if (!activeRoot) {
                nextAndroidUpdateCheck = 0;
                return;
            }
            if (!update || update.version === offeredAndroidVersion) return;
            offeredAndroidVersion = update.version;
            toast.info({
                title: m.desktop_settings_mobile_update_available({ version: update.version }),
                action: { label: m.desktop_about(), onPress: () => activeRoot?.ui.openSettings('about') },
            });
        })
        .catch(() => {
            // A foreground check is quiet offline. A later resume can retry sooner after a failed request.
            nextAndroidUpdateCheck = Date.now() + 5 * 60 * 1000;
        });
}

/** Native listeners and platform overrides are installed once, before React boots. */
export function installPlatformBridge(): () => void {
    let disposed = false;
    const handles: PluginListenerHandle[] = [];
    const stops: (() => void)[] = [];
    const listen = (promise: Promise<PluginListenerHandle>) => {
        void promise
            .then(handle => {
                if (disposed) void handle.remove();
                else handles.push(handle);
            })
            .catch(() => undefined);
    };
    const native = isNativeMobile();
    const android = native && Capacitor.getPlatform() === 'android';
    let androidNotificationChannels: Promise<void> | undefined;
    const shareCleanup = native
        ? Filesystem.rmdir({ path: 'share', directory: Directory.Cache, recursive: true }).catch(() => undefined)
        : Promise.resolve();
    if (native) void ClowdyNative.wsCloseAll().catch(() => undefined);
    stops.push(
        registerMobilePlatformHooks({
            previewFramePath: '/preview-frame.html',
            ...(android && { appUpdates: androidUpdates }),
            ...(native && {
                getAppVersion: async () => (await App.getInfo()).version,
                openExternalUrl: async (url: string) => {
                    const target = new URL(url);
                    if (target.protocol !== 'https:' && target.protocol !== 'http:')
                        throw new TypeError('Unsupported URL');
                    await Browser.open({ url });
                },
                writeClipboard: async (text: string) => {
                    await Clipboard.write({ string: text });
                },
                triggerHaptic: (style: 'light' | 'medium') => {
                    void Haptics.impact({ style: style === 'light' ? ImpactStyle.Light : ImpactStyle.Medium }).catch(
                        () => undefined
                    );
                },
                saveOrShareFile: async (file: { name: string; mediaType: string; bytes: Uint8Array }) => {
                    // biome-ignore lint/suspicious/noControlCharactersInRegex: Native share filenames must not contain control characters
                    const sanitized = file.name.replace(/[/\\\u0000-\u001f]/g, '_');
                    const name = !sanitized || sanitized === '.' || sanitized === '..' ? 'download' : sanitized;
                    await shareCleanup;
                    const result = await Filesystem.writeFile({
                        path: `share/${crypto.randomUUID()}/${name}`,
                        directory: Directory.Cache,
                        data: bytesToBase64(file.bytes),
                        recursive: true,
                    });
                    try {
                        await Share.share({ title: file.name, url: result.uri });
                        return true;
                    } catch (error) {
                        if (/cancel(?:ed|led)?|dismiss/i.test(error instanceof Error ? error.message : String(error)))
                            return false;
                        throw error;
                    }
                },
                notifications: {
                    getPermission: async () => (await LocalNotifications.checkPermissions()).display,
                    requestPermission: async () => (await LocalNotifications.requestPermissions()).display,
                    show: async (notification, playSound) => {
                        if (disposed || (await LocalNotifications.checkPermissions()).display !== 'granted') return;
                        if (android) {
                            androidNotificationChannels ??= Promise.all([
                                LocalNotifications.createChannel({
                                    id: 'chat-activity',
                                    name: m.desktop_settings_mobile_chat_activity(),
                                    importance: 4,
                                    visibility: 0,
                                }),
                                LocalNotifications.createChannel({
                                    id: 'chat-activity-silent',
                                    name: m.desktop_settings_mobile_silent_chat_activity(),
                                    importance: 2,
                                    visibility: 0,
                                }),
                            ]).then(
                                () => undefined,
                                error => {
                                    androidNotificationChannels = undefined;
                                    throw error;
                                }
                            );
                            await androidNotificationChannels;
                        }
                        if (disposed) return;
                        await LocalNotifications.schedule({
                            notifications: [
                                {
                                    id: notificationId++ % 2_147_483_647,
                                    title: notification.title,
                                    body: notification.body,
                                    foreground: true,
                                    autoCancel: true,
                                    ...(android
                                        ? {
                                              channelId: playSound ? 'chat-activity' : 'chat-activity-silent',
                                              isExactNotification: false,
                                          }
                                        : playSound && { sound: 'default' }),
                                    extra: {
                                        projectId: notification.projectId,
                                        chatId: notification.chatId,
                                        daemonId: notification.daemonId,
                                    },
                                },
                            ],
                        });
                    },
                },
            }),
        })
    );
    if (native) {
        listen(
            App.addListener('appStateChange', ({ isActive }) => {
                if (isActive) {
                    activeRoot?.wake('resume');
                    mobileBackends.wakeSignInPoll();
                    offerAndroidUpdate();
                }
            })
        );
        listen(Browser.addListener('browserFinished', () => mobileBackends.wakeSignInPoll()));
        listen(
            Network.addListener('networkStatusChange', ({ connected }) => {
                if (connected) {
                    activeRoot?.wake('online');
                    mobileBackends.wakeSignInPoll();
                }
            })
        );
        if (android) {
            // The Android plugin retains every delivery event until a listener consumes it.
            listen(LocalNotifications.addListener('localNotificationReceived', () => undefined));
            listen(
                App.addListener('backButton', () => {
                    if (!dispatchNativeBack()) void App.minimizeApp().catch(() => undefined);
                })
            );
        }
        listen(
            LocalNotifications.addListener('localNotificationActionPerformed', ({ actionId, notification }) => {
                if (actionId !== 'tap') return;
                const extra: unknown = notification.extra;
                if (!extra || typeof extra !== 'object') return;
                const target = extra as Partial<NotificationTarget>;
                if (typeof target.projectId !== 'string' || typeof target.chatId !== 'string') return;
                const valid = {
                    projectId: target.projectId,
                    chatId: target.chatId,
                    ...(typeof target.daemonId === 'string' && { daemonId: target.daemonId }),
                };
                if (!notificationListeners.size) pendingNotification = valid;
                for (const listener of notificationListeners) listener(valid);
            })
        );
        let bars = Promise.resolve();
        stops.push(
            onSystemBarThemeChange(theme => {
                bars = bars.then(async () => {
                    if (disposed) return;
                    await SystemBars.setStyle({
                        style: theme.dark ? SystemBarsStyle.Dark : SystemBarsStyle.Light,
                    }).catch(() => undefined);
                    await StatusBar.setStyle({ style: theme.dark ? Style.Dark : Style.Light }).catch(() => undefined);
                    // iOS and Android edge-to-edge may not support a separate status bar background.
                    await StatusBar.setBackgroundColor({ color: colorHex(theme.backgroundColor) }).catch(
                        () => undefined
                    );
                });
            })
        );
    }
    return () => {
        disposed = true;
        for (const stop of stops) stop();
        for (const handle of handles) void handle.remove();
    };
}

/** StatusBar accepts hex while the theme publishes the browser's computed rgb color. */
function colorHex(color: string): string {
    if (/^#[\da-f]{6}$/i.test(color)) return color;
    const channels = color
        .match(/[\d.]+/g)
        ?.slice(0, 3)
        .map(Number);
    if (!channels || channels.length !== 3) return '#242526';
    return `#${channels
        .map(value =>
            Math.max(0, Math.min(255, Math.round(value)))
                .toString(16)
                .padStart(2, '0')
        )
        .join('')}`;
}

/** Called by the first committed React frame, after the shell is ready to paint. */
export function hideLaunchSplash(): void {
    if (isNativeMobile()) void SplashScreen.hide().catch(() => undefined);
}
