import { registerClipboardWriter } from '@clowdy/lib/clipboard';
import { registerExternalLinkOpener } from '@clowdy/lib/externalLink';
import { type HapticStyle, registerHaptics } from '@clowdy/lib/haptics';
import { PREVIEW_FRAME_PATH } from '@clowdy/protocol/previewFrame';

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
    appUpdates?: MobileAppUpdates;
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
