import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { Clipboard } from '@capacitor/clipboard';
import { Capacitor, type PluginListenerHandle, SystemBars, SystemBarsStyle } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Haptics, ImpactStyle } from '@capacitor/haptics';
import { LocalNotifications } from '@capacitor/local-notifications';
import { Network } from '@capacitor/network';
import { Share, type ShareOptions } from '@capacitor/share';
import { SplashScreen } from '@capacitor/splash-screen';
import { StatusBar, Style } from '@capacitor/status-bar';
import { parseEnrolledDaemonId } from '@clowdy/app/bridge/daemons';
import {
    dispatchNativeBack,
    getMobilePlatformHooks,
    registerMobilePlatformHooks,
} from '@clowdy/app/platform/mobileHooks';
import { accountPreferences } from '@clowdy/app/stores/accountPreferences';
import { devicePreferences } from '@clowdy/app/stores/devicePreferences';
import { onSystemBarThemeChange } from '@clowdy/app/theme';
import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { observable, reaction, runInAction } from 'mobx';

import { androidUpdates } from './androidUpdates';
import { bytesToBase64 } from './base64';
import { ClowdyNative, isNativeMobile } from './clowdyNative';
import { mobileBackends } from './mobileBackends';
import { mobileOta } from './mobileOta';
import { isSshApproval, MobilePushController } from './mobilePush';
import { mobileSshKeys } from './mobileSshKeys';
import { syncMobileSpaceIcons } from './spaceIconCache';

import type { NotificationTarget } from '@clowdy/app/bridge/bridge';
import type { RootStore } from '@clowdy/app/stores';

const notificationListeners = new Set<(target: NotificationTarget) => void>();
let pendingNotification: NotificationTarget | undefined;
let activeRoot: RootStore | undefined;
let pushController: MobilePushController | undefined;
const appActiveState = observable.box(true);
let notificationId = Math.floor(Date.now() % 2_000_000_000);
const nextUpdateCheck = { app: 0, web: 0 };
/** A tick at the phone's own strength. */
const ANDROID_LIGHT_TAP_MS = 10;

/** False when the user dismissed the sheet. */
async function share(options: ShareOptions): Promise<boolean> {
    try {
        await Share.share(options);
        return true;
    } catch (error) {
        if (/cancel(?:ed|led)?|dismiss/i.test(error instanceof Error ? error.message : String(error))) return false;
        throw error;
    }
}

function dispatchNotificationTarget(target: NotificationTarget): void {
    if (!notificationListeners.size) pendingNotification = target;
    for (const listener of notificationListeners) listener(target);
}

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
    checkForUpdates();
    const stopChannel = followAccountChannel();
    const stopSpaceIcons = isNativeMobile() ? syncMobileSpaceIcons(root) : undefined;
    const stopChatWatch = pushController
        ? reaction(
              () => {
                  if (!appActiveState.get() || !root.showsProjectScreen) return undefined;
                  const ui = root.selectedProjectUi;
                  if (!ui || ui.draft) return undefined;
                  if (!ui.chatId) return undefined;
                  return { chatId: ui.chatId, daemonId: root.resolveDaemonId({ chatId: ui.chatId }) };
              },
              target => {
                  if (!target) return;
                  if (Capacitor.getPlatform() === 'android') {
                      const machineId = parseEnrolledDaemonId(target.daemonId)?.machineId;
                      void ClowdyNative.removeStatusNotification({
                          chatId: target.chatId,
                          ...(machineId && { machineId }),
                      }).catch(() => undefined);
                  } else void pushController?.clearDeliveredForChat(target.chatId);
              },
              { fireImmediately: true }
          )
        : undefined;
    return () => {
        stopChatWatch?.();
        stopSpaceIcons?.();
        stopChannel?.();
        if (activeRoot === root) activeRoot = undefined;
    };
}

/** Follows the release channel that another device of the account chose. It only reads the account, so a choice made here does not come back. */
function followAccountChannel(): (() => void) | undefined {
    const { webOta } = getMobilePlatformHooks();
    if (!webOta) return undefined;

    return reaction(
        () =>
            webOta.canSelectDev &&
            devicePreferences.isShared &&
            // A choice the account did not take stays on the device that made it.
            !accountPreferences.isHeld('devices-release-channel')
                ? devicePreferences.values.releaseChannel
                : undefined,
        channel => {
            if (channel && channel !== webOta.channel) void webOta.setChannel(channel).catch(() => undefined);
        },
        { fireImmediately: true }
    );
}

function checkForUpdates() {
    const { appUpdates, webOta } = getMobilePlatformHooks();
    checkQuietly('app', appUpdates);
    checkQuietly('web', webOta);
}

function checkQuietly(kind: keyof typeof nextUpdateCheck, updates: { check(): Promise<unknown> } | undefined) {
    if (!activeRoot || !updates || Date.now() < nextUpdateCheck[kind]) return;

    nextUpdateCheck[kind] = Date.now() + 6 * 60 * 60 * 1000;
    void updates.check().catch(() => {
        // A foreground check is quiet offline. A later resume can retry sooner after a failed request.
        nextUpdateCheck[kind] = Date.now() + 5 * 60 * 1000;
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
    runInAction(() => appActiveState.set(true));
    let androidNotificationChannels: Promise<void> | undefined;
    const ensureAndroidNotificationChannels = (): Promise<void> => {
        if (!android) return Promise.resolve();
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
        return androidNotificationChannels;
    };
    const push = native
        ? new MobilePushController({
              platform: android ? 'android' : 'ios',
              onTap: dispatchNotificationTarget,
              onSshApprovalTap: machineId => mobileSshKeys.wake(machineId),
              // In the background the phone stays away: a channel nobody sees would hold the request back.
              onSshApprovalReceived: machineId => {
                  if (appActiveState.get()) mobileSshKeys.wake(machineId);
              },
              onActiveChange: () => mobileSshKeys.pushChanged(),
          })
        : undefined;
    pushController = push;
    const shareCleanup = native
        ? Filesystem.rmdir({ path: 'share', directory: Directory.Cache, recursive: true }).catch(() => undefined)
        : Promise.resolve();
    if (native) void ClowdyNative.wsCloseAll().catch(() => undefined);
    if (android) {
        // Remote pushes reference these channels while the app is closed, so create them at launch.
        void ensureAndroidNotificationChannels().catch(() => undefined);
        stops.push(
            mobileBackends.onBeforeSignOut(() => {
                void ClowdyNative.clearStatusNotifications().catch(() => undefined);
            })
        );
        stops.push(
            reaction(
                () => getLocale(),
                () => {
                    androidNotificationChannels = undefined;
                    void ensureAndroidNotificationChannels().catch(() => undefined);
                }
            )
        );
    }
    if (push) stops.push(push.start());
    if (native) stops.push(mobileSshKeys.start({ isPushActive: daemonId => push?.pushStateForDaemon(daemonId) }));
    stops.push(
        registerMobilePlatformHooks({
            previewFramePath: '/preview-frame.html',
            ...(android && { appUpdates: androidUpdates }),
            ...(native && { webOta: mobileOta }),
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
                    // The plugin's light impact on Android lasts 50 ms, longer than its medium one, and is felt as a buzz.
                    const tap =
                        style === 'medium'
                            ? Haptics.impact({ style: ImpactStyle.Medium })
                            : android
                              ? Haptics.vibrate({ duration: ANDROID_LIGHT_TAP_MS })
                              : Haptics.impact({ style: ImpactStyle.Light });
                    void tap.catch(() => undefined);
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
                    return share({ title: file.name, url: result.uri });
                },
                shareText: ({ text, title }: { text: string; title?: string }) =>
                    share({ text, ...(title && { title }) }),
                notifications: {
                    getPermission: async () => (await LocalNotifications.checkPermissions()).display,
                    requestPermission: async () => {
                        const display = (await LocalNotifications.requestPermissions()).display;
                        if (display === 'granted') void push?.onPermissionGranted();
                        return display;
                    },
                    show: async (notification, playSound) => {
                        if (disposed) return;
                        if (!appActiveState.get() && push?.isActiveForDaemon(notification.daemonId)) return;
                        if ((await LocalNotifications.checkPermissions()).display !== 'granted') return;
                        if (android) await ensureAndroidNotificationChannels();
                        if (disposed) return;
                        const machineId = notification.daemonId
                            ? parseEnrolledDaemonId(notification.daemonId)?.machineId
                            : undefined;
                        const statusPayload = {
                            id: notificationId++ % 2_147_483_647,
                            title: notification.title,
                            body: notification.body,
                            kind: notification.status ?? notification.kind ?? 'completion',
                            ...(notification.spaceName && { space: notification.spaceName }),
                            sound: playSound,
                            ...(machineId && { machineId }),
                            ...(notification.eventId && { eventId: notification.eventId }),
                            extra: {
                                projectId: notification.projectId,
                                chatId: notification.chatId,
                                daemonId: notification.daemonId,
                            },
                        } as const;
                        if (android) {
                            await ClowdyNative.showStatusNotification(statusPayload);
                            return;
                        }
                        try {
                            await ClowdyNative.showStatusNotification(statusPayload);
                            return;
                        } catch {
                            // Older iOS shells without native Communication Notifications fall back to Capacitor.
                        }
                        await LocalNotifications.schedule({
                            notifications: [
                                {
                                    id: statusPayload.id,
                                    title: notification.title,
                                    body: notification.body,
                                    foreground: true,
                                    autoCancel: true,
                                    ...(playSound && { sound: 'default' }),
                                    extra: statusPayload.extra,
                                },
                            ],
                        });
                    },
                    remove: async ({ chatId, daemonId }) => {
                        if (!android) return pushController?.clearDeliveredForChat(chatId);
                        const machineId = daemonId ? parseEnrolledDaemonId(daemonId)?.machineId : undefined;
                        await ClowdyNative.removeStatusNotification({
                            chatId,
                            ...(machineId && { machineId }),
                        });
                    },
                },
            }),
        })
    );
    if (native) {
        listen(
            App.addListener('appStateChange', ({ isActive }) => {
                runInAction(() => appActiveState.set(isActive));
                mobileSshKeys.setActive(isActive);
                if (isActive) {
                    activeRoot?.wake('resume');
                    mobileBackends.wakeSignInPoll();
                    checkForUpdates();
                    void push?.onResume();
                }
            })
        );
        listen(Browser.addListener('browserFinished', () => mobileBackends.wakeSignInPoll()));
        listen(
            Network.addListener('networkStatusChange', ({ connected }) => {
                if (connected) {
                    activeRoot?.wake('online');
                    mobileSshKeys.wake();
                    mobileBackends.wakeSignInPoll();
                    void push?.onResume();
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
                const target = extra as Partial<NotificationTarget> & { machineId?: unknown };
                if (isSshApproval({ ...target })) {
                    const daemon = typeof target.daemonId === 'string' ? parseEnrolledDaemonId(target.daemonId) : null;
                    mobileSshKeys.wake(
                        typeof target.machineId === 'string' && target.machineId ? target.machineId : daemon?.machineId
                    );
                    return;
                }
                if (typeof target.projectId !== 'string' || typeof target.chatId !== 'string') return;
                const valid = {
                    projectId: target.projectId,
                    chatId: target.chatId,
                    ...(typeof target.daemonId === 'string' && { daemonId: target.daemonId }),
                };
                dispatchNotificationTarget(valid);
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
        if (pushController === push) pushController = undefined;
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

/** Asks for notifications on launch, only while the system has never asked: after a refusal the choice stays in Settings. */
export async function requestNotificationsOnLaunch(): Promise<void> {
    const notifications = getMobilePlatformHooks().notifications;
    if (!notifications) return;
    try {
        if ((await notifications.getPermission()) === 'prompt') await notifications.requestPermission();
    } catch {
        // Settings → Notifications still offers to allow them.
    }
}
