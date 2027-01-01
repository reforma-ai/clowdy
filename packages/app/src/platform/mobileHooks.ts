import { registerClipboardWriter } from '@clowdy/lib/clipboard';
import { registerExternalLinkOpener } from '@clowdy/lib/externalLink';
import { type HapticStyle, registerHaptics } from '@clowdy/lib/haptics';
import { PREVIEW_FRAME_PATH } from '@clowdy/protocol/previewFrame';

import type { ReleaseChannel } from '@clowdy/protocol';
import type { DesktopNotification } from '../bridge/bridge';

export { writeClipboardText } from '@clowdy/lib/clipboard';
export { openExternalUrl } from '@clowdy/lib/externalLink';
export { triggerHaptic } from '@clowdy/lib/haptics';

export { NotificationPreferences, notificationPreferences } from '../features/notifications/notificationPreferences';

export interface MobileAppUpdate {
    version: string;
    install(): Promise<'installer' | 'permission'>;
}

export interface MobileAppUpdates {
    /** The latest available version from a successful check. */
    readonly availableVersion?: string;
    getVersion(): Promise<string | null>;
    check(): Promise<MobileAppUpdate | null>;
}

/** Updates of the interface inside the installed app, without the store or an APK. Its state is observable. */
export interface MobileWebOta {
    /** False in a build without an update key, and until the shell has answered. */
    readonly enabled: boolean;
    readonly channel: ReleaseChannel;
    readonly canSelectDev: boolean;
    /** The version of the installed app itself; empty until the shell has answered. */
    readonly shellVersion: string;
    /** The downloaded bundle that runs, or null for the interface the app was installed with. */
    readonly activeVersion: number | null;
    readonly activeChannel: ReleaseChannel | null;
    readonly usingOta: boolean;
    readonly checking: boolean;
    /** A downloaded bundle that runs after a reload or the next launch. */
    readonly ready: { channel: ReleaseChannel; version: number } | null;
    /** The newest bundle of the channel needs a newer installed app. */
    readonly shellUpdateRequired: { channel: ReleaseChannel; version: number; minShell: string } | null;
    /** Why the last check failed. */
    readonly lastError: string | null;
    refreshState(): Promise<void>;
    /** Tells the shell that the running bundle works. Without it the shell goes back to the one before. */
    confirmBoot(): Promise<void>;
    /** Looks for a bundle and downloads it. Rejects when that fails. */
    check(options?: { allowDowngrade?: boolean }): Promise<void>;
    /** Keeps the channel, then takes its bundle, also an older one. Rejects when the channel could not be kept. */
    setChannel(channel: ReleaseChannel): Promise<void>;
    /** Reloads the app into the bundle that is ready. */
    applyUpdate(): Promise<void>;
}

export type MobileNotificationPermission = 'granted' | 'denied' | 'prompt' | 'prompt-with-rationale';

export interface MobileNotification extends DesktopNotification {
    status?: 'completion' | 'attention' | 'failure' | 'reply';
    spaceName?: string;
    eventId?: string;
}

export interface MobileNotifications {
    getPermission(): Promise<MobileNotificationPermission>;
    requestPermission(): Promise<MobileNotificationPermission>;
    show(notification: MobileNotification, playSound: boolean): Promise<void>;
    remove?(target: { chatId: string; daemonId?: string }): Promise<void>;
}

export interface WebPushInstallHint {
    platform: 'ios' | 'android' | 'other';
}

/** What a native mobile shell does instead of the browser. Each one is optional, and the desktop and web apps register none. */
export interface MobilePlatformHooks {
    openExternalUrl?: (url: string) => Promise<void> | void;
    /** Offers the file to save or share. False when the person dismissed the sheet, which is no error. */
    saveOrShareFile?: (file: { name: string; mediaType: string; bytes: Uint8Array }) => Promise<boolean>;
    /** Opens the system's share sheet with the text. False when the person dismissed it, which is no error. */
    shareText?: (options: { text: string; title?: string }) => Promise<boolean>;
    writeClipboard?: (text: string) => Promise<void>;
    notifications?: MobileNotifications;
    /** Present on regular mobile browser tabs so Settings can guide Home Screen PWA installation and link to the native mobile app. */
    webPushInstallHint?: WebPushInstallHint;
    triggerHaptic?: (style: HapticStyle) => void;
    /** Where the shell serves the page of `@clowdy/protocol/previewFrame`. */
    previewFramePath?: string;
    getAppVersion?: () => Promise<string>;
    /** Updates of the installed app itself, where the app installs them (Android). */
    appUpdates?: MobileAppUpdates;
    webOta?: MobileWebOta;
}

let hooks: MobilePlatformHooks = {};
let backHandler: (() => boolean) | undefined;

/** Registers what the shell can do, once at boot. Returns what takes it all away. */
export function registerMobilePlatformHooks(next: MobilePlatformHooks): () => void {
    hooks = next;
    const removers = [
        next.openExternalUrl && registerExternalLinkOpener(next.openExternalUrl),
        next.writeClipboard && registerClipboardWriter(next.writeClipboard),
        next.triggerHaptic && registerHaptics(next.triggerHaptic),
    ];

    return () => {
        if (hooks === next) hooks = {};
        for (const remove of removers) remove?.();
    };
}

export function getMobilePlatformHooks(): MobilePlatformHooks {
    return hooks;
}

export function getPreviewFramePath(): string {
    return hooks.previewFramePath ?? PREVIEW_FRAME_PATH;
}

/** Sets the one handler of the hardware Back button; a later one replaces it. Returns what takes it away. */
export function registerNativeBackHandler(handler: () => boolean): () => void {
    backHandler = handler;
    return () => {
        if (backHandler === handler) backHandler = undefined;
    };
}

/** Takes one step back inside the app. False when there is none, and the shell leaves the app. */
export function dispatchNativeBack(): boolean {
    return backHandler?.() ?? false;
}
