import * as m from '@clowdy/i18n/messages';
import { makeAutoObservable } from 'mobx';

import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

import type { NativeActivityCapabilities } from '../../bridge/nativeActivity';

export type IndicatorPlacement = 'header' | 'hidden' | 'menu-bar' | 'notch' | 'dynamic-island';
/** `auto` follows the display: Apple's own Dynamic Island, else the notch, else the app header. */
export type IndicatorChoice = IndicatorPlacement | 'auto';
export const isNativePlacement = (placement: IndicatorChoice): placement is 'menu-bar' | 'notch' | 'dynamic-island' =>
    placement === 'menu-bar' || placement === 'notch' || placement === 'dynamic-island';
export type NotificationDelivery = 'system' | 'toast' | 'island';
export type NotificationScope = 'chats' | 'chats-and-threads' | 'attention' | 'none';
/** What an event in the chat that is open and focused does: nothing, or a sound, a notification, or both. */
export type OpenChatAlerts = 'sound-and-notification' | 'sound' | 'notification' | 'off';

export const SOUND_OPTIONS = [
    {
        id: 'none',
        get label() {
            return m.desktop_conversation_none();
        },
    },
    {
        id: 'notification-1',
        get label() {
            return m.desktop_conversation_notification_sound_1();
        },
    },
    {
        id: 'notification-2',
        get label() {
            return m.desktop_conversation_notification_sound_2();
        },
    },
    {
        id: 'notification-3',
        get label() {
            return m.desktop_conversation_notification_sound_3();
        },
    },
    {
        id: 'notification-4',
        get label() {
            return m.desktop_conversation_notification_sound_4();
        },
    },
    {
        id: 'notification-5',
        get label() {
            return m.desktop_conversation_notification_sound_5();
        },
    },
    {
        id: 'notification-6',
        get label() {
            return m.desktop_conversation_notification_sound_6();
        },
    },
    {
        id: 'notification-7',
        get label() {
            return m.desktop_conversation_notification_sound_7();
        },
    },
    {
        id: 'girl-sighs',
        get label() {
            return m.desktop_conversation_girl_sighs();
        },
    },
    { id: 'senpai', label: 'Senpai' },
    {
        id: 'water-droplet',
        get label() {
            return m.desktop_conversation_water_droplet();
        },
    },
    {
        id: 'wow',
        get label() {
            return m.desktop_conversation_wow();
        },
    },
] as const;

type SoundId = (typeof SOUND_OPTIONS)[number]['id'];
const KEYS = {
    intermediateReply: 'clowdy:notifications-intermediate-reply',
    placement: 'clowdy:activity-placement',
    hideIdleActivity: 'clowdy:activity-hide-idle',
    scope: 'clowdy:notifications-scope',
    delivery: 'clowdy:notifications-delivery',
    completionSound: 'clowdy:notifications-completion-sound',
    attentionSound: 'clowdy:notifications-attention-sound',
    openChat: 'clowdy:notifications-open-chat',
} as const;

function storedChoice<T extends string>(
    storage: KeyValueStorage | undefined,
    key: string,
    choices: readonly T[],
    fallback: T
): T {
    const value = readStored(storage, key);
    return choices.find(choice => choice === value) ?? fallback;
}

export function supportsMenuBarActivity(): boolean {
    return (
        typeof window !== 'undefined' &&
        (window.desktop?.platform === 'darwin' || window.desktop?.platform === 'win32') &&
        !!window.desktop.nativeActivity
    );
}

/** Notification settings belong to this computer, not to a space. */
export class NotificationPreferences {
    intermediateReply: boolean;
    indicator: IndicatorChoice;
    hideIdleActivity: boolean;
    capabilities: NativeActivityCapabilities = { tray: false, notch: false, dynamicIsland: false };
    scope: NotificationScope;
    delivery: NotificationDelivery;
    completionSound: string;
    attentionSound: string;
    openChat: OpenChatAlerts;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage?: KeyValueStorage) {
        this.#storage = storage;
        this.intermediateReply = readStored(storage, KEYS.intermediateReply) === true;
        this.indicator = storedChoice<IndicatorChoice>(
            storage,
            KEYS.placement,
            ['auto', 'header', 'hidden', 'menu-bar', 'notch', 'dynamic-island'],
            'auto'
        );
        this.hideIdleActivity = readStored(storage, KEYS.hideIdleActivity) !== false;
        this.scope = storedChoice(storage, KEYS.scope, ['chats', 'chats-and-threads', 'attention', 'none'], 'chats');
        this.delivery = storedChoice(storage, KEYS.delivery, ['system', 'toast', 'island'], 'toast');
        const sounds = SOUND_OPTIONS.map(option => option.id);
        this.completionSound = storedChoice<SoundId>(storage, KEYS.completionSound, sounds, 'notification-3');
        this.attentionSound = storedChoice<SoundId>(storage, KEYS.attentionSound, sounds, 'notification-6');
        this.openChat = storedChoice<OpenChatAlerts>(
            storage,
            KEYS.openChat,
            ['sound-and-notification', 'sound', 'notification', 'off'],
            'off'
        );
        makeAutoObservable(this);
    }

    resolvedCapabilities(support?: boolean | NativeActivityCapabilities): NativeActivityCapabilities {
        if (typeof support === 'boolean') return { tray: support, notch: false, dynamicIsland: false };
        if (support) return support;
        return {
            tray: this.capabilities.tray || supportsMenuBarActivity(),
            notch: this.capabilities.notch,
            dynamicIsland: this.capabilities.dynamicIsland,
            islandDisplay: this.capabilities.islandDisplay,
        };
    }

    effectiveIndicator(support?: boolean | NativeActivityCapabilities): IndicatorPlacement {
        const caps = this.resolvedCapabilities(support);
        if (this.indicator === 'auto') {
            // On other Macs macOS 27.3 squeezes Live Activities into the menu bar, where the notch or the header does better.
            if (caps.dynamicIsland && caps.islandDisplay) return 'dynamic-island';
            return caps.notch ? 'notch' : 'header';
        }
        if (this.indicator === 'dynamic-island') {
            if (caps.dynamicIsland) return 'dynamic-island';
            if (caps.notch) return 'notch';
            return caps.tray ? 'menu-bar' : 'header';
        }
        if (this.indicator === 'notch') {
            if (caps.notch) return 'notch';
            return caps.tray ? 'menu-bar' : 'header';
        }
        if (this.indicator === 'menu-bar') return caps.tray ? 'menu-bar' : 'header';
        return this.indicator;
    }

    effectiveDelivery(support?: boolean | NativeActivityCapabilities): NotificationDelivery {
        if (this.delivery !== 'island') return this.delivery;
        const indicator = this.effectiveIndicator(support);
        return indicator === 'notch' || indicator === 'dynamic-island' ? 'island' : 'toast';
    }

    setCapabilities(capabilities: NativeActivityCapabilities): void {
        this.capabilities = capabilities;
    }
    setHideIdleActivity(value: boolean): void {
        this.hideIdleActivity = value;
        writeStored(this.#storage, KEYS.hideIdleActivity, value);
    }
    setIntermediateReply(value: boolean): void {
        this.intermediateReply = value;
        writeStored(this.#storage, KEYS.intermediateReply, value);
    }
    setIndicator(value: IndicatorChoice): void {
        this.indicator = value;
        writeStored(this.#storage, KEYS.placement, value);
    }
    setScope(value: NotificationScope): void {
        this.scope = value;
        writeStored(this.#storage, KEYS.scope, value);
    }
    setDelivery(value: NotificationDelivery): void {
        this.delivery = value;
        writeStored(this.#storage, KEYS.delivery, value);
    }
    setCompletionSound(value: string): void {
        if (!SOUND_OPTIONS.some(option => option.id === value)) return;
        this.completionSound = value;
        writeStored(this.#storage, KEYS.completionSound, value);
    }
    setAttentionSound(value: string): void {
        if (!SOUND_OPTIONS.some(option => option.id === value)) return;
        this.attentionSound = value;
        writeStored(this.#storage, KEYS.attentionSound, value);
    }
    setOpenChat(value: OpenChatAlerts): void {
        this.openChat = value;
        writeStored(this.#storage, KEYS.openChat, value);
    }
    get soundInOpenChat(): boolean {
        return this.openChat === 'sound-and-notification' || this.openChat === 'sound';
    }
    get notificationInOpenChat(): boolean {
        return this.openChat === 'sound-and-notification' || this.openChat === 'notification';
    }
}

export const notificationPreferences = new NotificationPreferences(browserStorage());
