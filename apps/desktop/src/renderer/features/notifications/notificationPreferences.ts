import { makeAutoObservable } from 'mobx';

import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

export type IndicatorPlacement = 'header' | 'hidden' | 'menu-bar';
export type NotificationDelivery = 'system' | 'toast';
export type NotificationScope = 'chats' | 'chats-and-threads' | 'attention' | 'none';
/** What an event in the chat that is open and focused does: nothing, or a sound, a notification, or both. */
export type OpenChatAlerts = 'sound-and-notification' | 'sound' | 'notification' | 'off';

export const SOUND_OPTIONS = [
    { id: 'none', label: 'None' },
    { id: 'notification-1', label: 'Notification 1' },
    { id: 'notification-2', label: 'Notification 2' },
    { id: 'notification-3', label: 'Notification 3' },
    { id: 'notification-4', label: 'Notification 4' },
    { id: 'notification-5', label: 'Notification 5' },
    { id: 'notification-6', label: 'Notification 6' },
    { id: 'notification-7', label: 'Notification 7' },
    { id: 'girl-sighs', label: 'Girl sighs' },
    { id: 'senpai', label: 'Senpai' },
    { id: 'water-droplet', label: 'Water droplet' },
    { id: 'wow', label: 'Wow' },
] as const;

type SoundId = (typeof SOUND_OPTIONS)[number]['id'];
const KEYS = {
    intermediateReply: 'clowdy:notifications-intermediate-reply',
    indicator: 'clowdy:notifications-indicator',
    placement: 'clowdy:activity-placement',
    scope: 'clowdy:notifications-scope',
    delivery: 'clowdy:notifications-delivery',
    completionSound: 'clowdy:notifications-completion-sound',
    attentionSound: 'clowdy:notifications-attention-sound',
    /** The switch this setting replaced: on is `sound-and-notification`, off (or never set) is `off`. */
    legacyPlayInOpenChat: 'clowdy:notifications-play-in-open-chat',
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
    return typeof window !== 'undefined' && window.desktop?.platform === 'darwin' && !!window.desktop.nativeActivity;
}

/** Notification settings belong to this computer, not to a space. */
export class NotificationPreferences {
    intermediateReply: boolean;
    indicator: IndicatorPlacement;
    scope: NotificationScope;
    delivery: NotificationDelivery;
    completionSound: string;
    attentionSound: string;
    openChat: OpenChatAlerts;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage?: KeyValueStorage) {
        this.#storage = storage;
        this.intermediateReply = readStored(storage, KEYS.intermediateReply) === true;
        this.indicator = storedChoice<IndicatorPlacement>(
            storage,
            KEYS.placement,
            ['header', 'hidden', 'menu-bar'],
            readStored(storage, 'clowdy:notifications-menu-bar') === true
                ? 'menu-bar'
                : storedChoice(storage, KEYS.indicator, ['header', 'hidden'], 'header')
        );
        this.scope = storedChoice(storage, KEYS.scope, ['chats', 'chats-and-threads', 'attention', 'none'], 'chats');
        this.delivery = storedChoice(storage, KEYS.delivery, ['system', 'toast'], 'toast');
        const sounds = SOUND_OPTIONS.map(option => option.id);
        this.completionSound = storedChoice<SoundId>(storage, KEYS.completionSound, sounds, 'notification-3');
        this.attentionSound = storedChoice<SoundId>(storage, KEYS.attentionSound, sounds, 'notification-6');
        this.openChat = storedChoice<OpenChatAlerts>(
            storage,
            KEYS.openChat,
            ['sound-and-notification', 'sound', 'notification', 'off'],
            readStored(storage, KEYS.legacyPlayInOpenChat) === true ? 'sound-and-notification' : 'off'
        );
        makeAutoObservable(this);
    }

    effectiveIndicator(menuBarSupported = supportsMenuBarActivity()): IndicatorPlacement {
        if (this.indicator !== 'menu-bar' || menuBarSupported) return this.indicator;
        return storedChoice(this.#storage, KEYS.indicator, ['header', 'hidden'], 'header');
    }
    setIntermediateReply(value: boolean): void {
        this.intermediateReply = value;
        writeStored(this.#storage, KEYS.intermediateReply, value);
    }
    setIndicator(value: IndicatorPlacement): void {
        this.indicator = value;
        writeStored(this.#storage, KEYS.placement, value);
        if (value !== 'menu-bar') writeStored(this.#storage, KEYS.indicator, value);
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
