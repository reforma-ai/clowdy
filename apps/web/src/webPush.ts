import { CLOUD_BACKEND_CONNECTION_ID } from '@clowdy/app/bridge/backends';
import { type NotificationPreferences, notificationPreferences } from '@clowdy/app/platform/mobileHooks';
import { getLocale } from '@clowdy/i18n';
import {
    BACKEND_PROTOCOL_VERSION,
    type BackendPushConfigResponse,
    type BackendWebPushRegistration,
} from '@clowdy/protocol';
import { reaction } from 'mobx';

import type { BackendConnection, BackendRequest, BackendResponse } from '@clowdy/app/bridge/backends';
import type { NotificationTarget } from '@clowdy/app/bridge/bridge';
import type {
    MobileNotification,
    MobileNotificationPermission,
    MobileNotifications,
} from '@clowdy/app/platform/mobileHooks';

export const SERVICE_WORKER_PATH = '/sw.js';
export const NOTIFICATION_PROJECT_PARAM = 'notificationProject';
export const NOTIFICATION_CHAT_PARAM = 'notificationChat';
export const WEB_PUSH_STATE_DB = 'clowdy-web-push';
export const WEB_PUSH_STATE_STORE = 'state';
export const WEB_PUSH_STATE_KEY = 'sync';
export const WEB_PUSH_BACKGROUND_SYNC_TAG = 'clowdy-web-push-sync';
const NOTIFICATION_ICON = '/icons/icon-192.png';
const SESSION_PROOF_KEY = 'clowdy-session-proof';

export type MobileOs = 'ios' | 'android' | 'other';

export type WebPushEnvironment =
    | { mode: 'mobile-pwa'; platform: MobileOs }
    | { mode: 'mobile-browser'; platform: MobileOs }
    | { mode: 'unsupported' };

export interface WebPushEnvironmentGlobals {
    window?: {
        matchMedia?: (query: string) => { matches: boolean };
        PushManager?: unknown;
        Notification?: unknown;
    };
    navigator?: {
        userAgent?: string;
        maxTouchPoints?: number;
        standalone?: boolean;
        serviceWorker?: unknown;
    };
}

export interface PersistedWebPushState {
    vapidPublicKey: string;
    preferences: {
        locale: string;
        scope: BackendWebPushRegistration['scope'];
        replies: boolean;
        completionSound: boolean;
        attentionSound: boolean;
    };
    proof: string;
    protocolVersion: number;
    generation?: string;
    pendingSync?: boolean;
}

export interface WebPushStateStore {
    save(state: PersistedWebPushState): Promise<boolean | undefined> | Promise<void>;
    clear(): Promise<void>;
}

export interface PushShownEvent {
    projectId: string;
    chatId: string;
    eventId?: string;
}

function matchesMedia(win: WebPushEnvironmentGlobals['window'], query: string): boolean {
    if (!win || typeof win.matchMedia !== 'function') return false;
    try {
        return win.matchMedia(query).matches === true;
    } catch {
        return false;
    }
}

function detectMobileOs(userAgent: string, maxTouchPoints: number): MobileOs {
    if (/iPhone|iPad|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && maxTouchPoints > 1)) return 'ios';
    if (/Android/i.test(userAgent)) return 'android';
    return 'other';
}

/**
 * Gates Web Push strictly to installed standalone mobile PWAs on real mobile/tablet devices.
 * Regular mobile browser tabs return `'mobile-browser'` so Settings can guide Home Screen installation.
 * Desktop browsers (including touchscreen desktop laptops and desktop PWAs) and unsupported browsers return `'unsupported'`.
 */
export function detectWebPushEnvironment(globals?: WebPushEnvironmentGlobals): WebPushEnvironment {
    const win = globals ? globals.window : typeof window !== 'undefined' ? window : undefined;
    const nav =
        globals && 'navigator' in globals
            ? globals.navigator
            : typeof navigator !== 'undefined'
              ? (navigator as Navigator & { standalone?: boolean })
              : undefined;
    if (!win || !nav) return { mode: 'unsupported' };

    const userAgent = nav.userAgent ?? '';
    const maxTouchPoints = nav.maxTouchPoints ?? 0;
    const isMobile =
        /Android|iPhone|iPad|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && maxTouchPoints > 1);
    if (!isMobile) return { mode: 'unsupported' };

    const platform = detectMobileOs(userAgent, maxTouchPoints);
    const isStandalone = matchesMedia(win, '(display-mode: standalone)') || nav.standalone === true;
    if (!isStandalone) return { mode: 'mobile-browser', platform };

    const hasServiceWorker = 'serviceWorker' in nav && Boolean(nav.serviceWorker);
    const hasPushManager = 'PushManager' in win && Boolean(win.PushManager);
    const hasNotification = 'Notification' in win && Boolean(win.Notification);
    if (!hasServiceWorker || !hasPushManager || !hasNotification) return { mode: 'unsupported' };

    return { mode: 'mobile-pwa', platform };
}

export function base64UrlToUint8Array(value: string): Uint8Array<ArrayBuffer> {
    const normalized = value.trim().replace(/-/g, '+').replace(/_/g, '/');
    const padLength = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + '='.repeat(padLength);
    const binary = atob(padded);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let index = 0; index < binary.length; index++) {
        bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
}

export function arrayBufferToBase64Url(input: ArrayBuffer | ArrayBufferView): string {
    const bytes =
        input instanceof ArrayBuffer
            ? new Uint8Array(input)
            : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    let binary = '';
    for (let index = 0; index < bytes.length; index++) {
        binary += String.fromCharCode(bytes[index]!);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function normalizeBase64Url(value: string): string {
    return value.trim().replace(/=+$/, '');
}

function mapNotificationPermission(
    permission: NotificationPermission | string | undefined
): MobileNotificationPermission {
    if (permission === 'granted') return 'granted';
    if (permission === 'denied') return 'denied';
    return 'prompt';
}

function readSessionProof(): string {
    try {
        return typeof window !== 'undefined' ? (window.localStorage.getItem(SESSION_PROOF_KEY) ?? '') : '';
    } catch {
        return '';
    }
}

export function createIndexedDbStateStore(idb: IDBFactory | undefined = globalThis.indexedDB): WebPushStateStore {
    const open = (): Promise<IDBDatabase | null> => {
        if (!idb || typeof idb.open !== 'function') return Promise.resolve(null);
        return new Promise(resolve => {
            try {
                const request = idb.open(WEB_PUSH_STATE_DB, 1);
                request.onupgradeneeded = () => {
                    const db = request.result;
                    if (!db.objectStoreNames.contains(WEB_PUSH_STATE_STORE)) {
                        db.createObjectStore(WEB_PUSH_STATE_STORE);
                    }
                };
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => resolve(null);
            } catch {
                resolve(null);
            }
        });
    };

    const runWrite = async (action: (store: IDBObjectStore) => void): Promise<boolean> => {
        const db = await open();
        if (!db) return false;
        return new Promise<boolean>(resolve => {
            try {
                const tx = db.transaction(WEB_PUSH_STATE_STORE, 'readwrite');
                action(tx.objectStore(WEB_PUSH_STATE_STORE));
                tx.oncomplete = () => {
                    db.close();
                    resolve(true);
                };
                tx.onerror = () => {
                    db.close();
                    resolve(false);
                };
                tx.onabort = () => {
                    db.close();
                    resolve(false);
                };
            } catch {
                try {
                    db.close();
                } catch {
                    // Ignore close errors.
                }
                resolve(false);
            }
        });
    };

    return {
        save: state => runWrite(store => store.put(state, WEB_PUSH_STATE_KEY)),
        clear: async () => {
            await runWrite(store => store.delete(WEB_PUSH_STATE_KEY));
        },
    };
}

/**
 * Reads `notificationProject` and `notificationChat` from the URL search string on boot and strips them
 * immediately via `history.replaceState` while preserving the path, other query params, and hash.
 */
export function consumeInitialNotificationTarget(
    loc: Pick<Location, 'pathname' | 'search' | 'hash'> = window.location,
    hist: Pick<History, 'replaceState' | 'state'> = window.history
): NotificationTarget | null {
    if (!loc.search) return null;
    const params = new URLSearchParams(loc.search);
    const hasProject = params.has(NOTIFICATION_PROJECT_PARAM);
    const hasChat = params.has(NOTIFICATION_CHAT_PARAM);
    if (!hasProject && !hasChat) return null;

    const projectId = (params.get(NOTIFICATION_PROJECT_PARAM) ?? '').trim();
    const chatId = (params.get(NOTIFICATION_CHAT_PARAM) ?? '').trim();
    params.delete(NOTIFICATION_PROJECT_PARAM);
    params.delete(NOTIFICATION_CHAT_PARAM);
    const nextSearch = params.toString();
    const nextUrl = `${loc.pathname}${nextSearch ? `?${nextSearch}` : ''}${loc.hash}`;
    try {
        hist.replaceState(hist.state, '', nextUrl);
    } catch {
        // Ignore history errors in restricted browsing contexts.
    }

    if (!projectId || !chatId) return null;
    return { projectId, chatId };
}

export interface WebPushBridge {
    request<T = unknown>(req: BackendRequest): Promise<BackendResponse<T>>;
    onChange?(listener: (connections: BackendConnection[]) => void): () => void;
}

export interface WebPushNotificationApi {
    readonly permission: NotificationPermission;
    requestPermission(): Promise<NotificationPermission>;
}

export interface WebPushControllerOptions {
    bridge: WebPushBridge;
    connectionId?: string;
    getLocale?: () => string;
    preferences?: Pick<NotificationPreferences, 'scope' | 'intermediateReply' | 'completionSound' | 'attentionSound'>;
    onTap?: (target: NotificationTarget) => void;
    onPushShown?: (event: PushShownEvent) => void;
    stateStore?: WebPushStateStore;
    getSessionProof?: () => string;
    serviceWorker?: Pick<
        ServiceWorkerContainer,
        'register' | 'getRegistration' | 'addEventListener' | 'removeEventListener'
    >;
    notificationApi?: WebPushNotificationApi;
    window?: Pick<Window, 'addEventListener' | 'removeEventListener' | 'location' | 'history'>;
    document?: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'>;
}

interface PushConfigState {
    active: boolean;
    vapidPublicKey?: string;
}

/**
 * Coordinates mobile PWA Service Worker registration, Web Push subscription, backend preference sync,
 * notification click routing, duplicate suppression, delivered notification cleanup, and sign-out cleanup.
 */
export class WebPushController {
    readonly #bridge: WebPushBridge;
    readonly #connectionId: string;
    readonly #getLocale: () => string;
    readonly #preferences: NonNullable<WebPushControllerOptions['preferences']>;
    readonly #onTap: ((target: NotificationTarget) => void) | undefined;
    readonly #onPushShown: ((event: PushShownEvent) => void) | undefined;
    readonly #stateStore: WebPushStateStore;
    readonly #getSessionProof: () => string;
    readonly #serviceWorker: WebPushControllerOptions['serviceWorker'];
    readonly #notificationApi: WebPushNotificationApi | undefined;
    readonly #window: WebPushControllerOptions['window'];
    readonly #document: WebPushControllerOptions['document'];

    readonly #stops: (() => void)[] = [];

    #started = false;
    #disposed = false;
    #signingOut = false;
    #signOutPromise: Promise<void> | null = null;
    #active = false;
    #everRegistered = false;
    #deleted = false;
    #needsRetry = false;
    #lastSent: string | null = null;
    #config: PushConfigState | null = null;
    #registrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;
    #queue: Promise<void> = Promise.resolve();
    #seq = 0;
    #stateGeneration = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

    constructor(options: WebPushControllerOptions) {
        this.#bridge = options.bridge;
        this.#connectionId = options.connectionId ?? CLOUD_BACKEND_CONNECTION_ID;
        this.#getLocale = options.getLocale ?? getLocale;
        this.#preferences = options.preferences ?? notificationPreferences;
        this.#onTap = options.onTap;
        this.#onPushShown = options.onPushShown;
        this.#stateStore = options.stateStore ?? createIndexedDbStateStore();
        this.#getSessionProof = options.getSessionProof ?? readSessionProof;
        this.#serviceWorker =
            options.serviceWorker ?? (typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined);
        this.#notificationApi =
            options.notificationApi ?? (typeof window !== 'undefined' ? window.Notification : undefined);
        this.#window = options.window ?? (typeof window !== 'undefined' ? window : undefined);
        this.#document = options.document ?? (typeof document !== 'undefined' ? document : undefined);
    }

    start(): () => void {
        if (this.#started) return () => this.stop();
        this.#started = true;

        if (this.#window && this.#onTap) {
            const initialTarget = consumeInitialNotificationTarget(this.#window.location, this.#window.history);
            if (initialTarget) this.#onTap(initialTarget);
        }

        if (this.#serviceWorker) {
            const onMessage = (event: Event) => {
                if (this.#disposed || this.#signingOut) return;
                const messageEvent = event as MessageEvent;
                const data = messageEvent.data;
                if (!data || typeof data !== 'object') return;
                const message = data as Record<string, unknown>;
                if (message.type === 'clowdy-notification-click') {
                    const projectId = typeof message.projectId === 'string' ? message.projectId.trim() : '';
                    const chatId = typeof message.chatId === 'string' ? message.chatId.trim() : '';
                    if (projectId && chatId && this.#onTap) {
                        this.#onTap({ projectId, chatId });
                        try {
                            messageEvent.ports?.[0]?.postMessage({ handled: true });
                        } catch {
                            // Ignore port errors if the Service Worker timed out the channel.
                        }
                    }
                    return;
                }
                if (message.type === 'clowdy-push-shown') {
                    const projectId = typeof message.projectId === 'string' ? message.projectId.trim() : '';
                    const chatId = typeof message.chatId === 'string' ? message.chatId.trim() : '';
                    const eventId = typeof message.eventId === 'string' ? message.eventId.trim() : '';
                    if (chatId) {
                        this.#onPushShown?.({
                            projectId,
                            chatId,
                            ...(eventId && { eventId }),
                        });
                    }
                    return;
                }
                if (message.type === 'clowdy-push-subscription-changed') {
                    this.#lastSent = null;
                    this.#needsRetry = true;
                    void (async () => {
                        const persisted = await this.#markPendingRecovery();
                        const handled = persisted && !this.#disposed && !this.#signingOut;
                        try {
                            messageEvent.ports?.[0]?.postMessage({ handled });
                        } catch {
                            // Ignore port errors if the Service Worker timed out the channel.
                        }
                        if (handled) {
                            void this.#reconcile({ forceConfigRefresh: false });
                        }
                    })();
                }
            };
            this.#serviceWorker.addEventListener('message', onMessage);
            this.#stops.push(() => this.#serviceWorker?.removeEventListener('message', onMessage));
        }

        this.#stops.push(
            reaction(
                () =>
                    [
                        this.#getLocale(),
                        this.#preferences.scope,
                        this.#preferences.intermediateReply,
                        this.#preferences.completionSound !== 'none',
                        this.#preferences.attentionSound !== 'none',
                    ] as const,
                () => {
                    if (!this.#signingOut && this.#readPermission() === 'granted') {
                        void this.#reconcile({ forceConfigRefresh: false });
                    }
                }
            )
        );

        if (this.#bridge.onChange) {
            this.#stops.push(
                this.#bridge.onChange(connections => {
                    if (this.#disposed || this.#signingOut) return;
                    const current = connections.find(connection => connection.id === this.#connectionId);
                    if (!current) return;
                    if (current.status === 'connected' && (this.#needsRetry || !this.#lastSent)) {
                        void this.#reconcile({ forceConfigRefresh: !this.#config?.active });
                    } else if (current.status === 'signedOut' || current.status === 'unauthorized') {
                        this.#active = false;
                        this.#lastSent = null;
                        void this.#stateStore.clear().catch(() => undefined);
                    }
                })
            );
        }

        if (this.#window) {
            const onFocus = () => {
                void this.#reconcile({ forceConfigRefresh: !this.#config?.active });
            };
            const onOnline = () => {
                if (this.#needsRetry || !this.#lastSent) {
                    void this.#reconcile({ forceConfigRefresh: !this.#config?.active });
                }
            };
            this.#window.addEventListener('focus', onFocus);
            this.#window.addEventListener('online', onOnline);
            this.#stops.push(() => {
                this.#window?.removeEventListener('focus', onFocus);
                this.#window?.removeEventListener('online', onOnline);
            });
        }

        if (this.#document) {
            const onVisibilityChange = () => {
                if (this.#document?.visibilityState === 'visible') {
                    void this.#reconcile({ forceConfigRefresh: !this.#config?.active });
                }
            };
            this.#document.addEventListener('visibilitychange', onVisibilityChange);
            this.#stops.push(() => this.#document?.removeEventListener('visibilitychange', onVisibilityChange));
        }

        void this.#ensureRegistration();
        void this.#reconcile({ forceConfigRefresh: true });

        return () => this.stop();
    }

    stop(): void {
        if (this.#disposed) return;
        this.#disposed = true;
        this.#active = false;
        this.#seq++;
        for (const stop of this.#stops) stop();
        this.#stops.length = 0;
    }

    isActive(): boolean {
        return !this.#disposed && !this.#signingOut && this.#active && this.#readPermission() === 'granted';
    }

    async getPermission(): Promise<MobileNotificationPermission> {
        return mapNotificationPermission(this.#readPermission());
    }

    async requestPermission(): Promise<MobileNotificationPermission> {
        if (!this.#notificationApi || this.#signingOut) return 'denied';
        let result: NotificationPermission;
        try {
            result = await this.#notificationApi.requestPermission();
        } catch {
            return mapNotificationPermission(this.#readPermission());
        }
        const mapped = mapNotificationPermission(result);
        if (this.#disposed || this.#signingOut) return mapped;
        if (mapped === 'granted') {
            await this.#reconcile({ forceConfigRefresh: true });
        } else if (mapped === 'denied') {
            await this.#reconcile({ forceConfigRefresh: false });
        }
        return mapped;
    }

    async show(notification: MobileNotification, playSound: boolean): Promise<void> {
        if (this.#disposed || this.#signingOut) return;
        // Skip local display when backend Web Push is active so the incoming push is not duplicated.
        if (this.isActive()) return;
        if (this.#readPermission() !== 'granted') return;

        const registration = await this.#ensureRegistration();
        if (!registration || this.#disposed || this.#signingOut || this.isActive()) return;
        if (typeof registration.showNotification !== 'function') return;

        const body = notification.spaceName ? `${notification.spaceName}: ${notification.body}` : notification.body;
        const options: NotificationOptions & { renotify?: boolean } = {
            body,
            icon: NOTIFICATION_ICON,
            badge: NOTIFICATION_ICON,
            silent: !playSound,
            data: {
                projectId: notification.projectId,
                chatId: notification.chatId,
            },
            ...(notification.chatId && { tag: notification.chatId, renotify: true }),
        };
        await registration.showNotification(notification.title, options).catch(() => undefined);
    }

    async remove({ chatId }: { chatId: string; daemonId?: string }): Promise<void> {
        if (this.#disposed || !chatId) return;
        const registration = await this.#readExistingRegistration();
        if (!registration || this.#disposed || typeof registration.getNotifications !== 'function') return;
        try {
            const notifications = await registration.getNotifications({ tag: chatId });
            for (const item of notifications) item.close();
        } catch {
            // Ignore cleanup errors when SW registration is not active yet.
        }
    }

    clearDeliveredForChat(chatId: string): Promise<void> {
        return this.remove({ chatId });
    }

    /**
     * Terminal sign-out cleanup: blocks all further reconciles/syncs immediately, then unconditionally
     * deletes the server registration, unsubscribes any browser PushSubscription, and clears persisted SW state.
     */
    signOut(): Promise<void> {
        this.#signingOut = true;
        this.#active = false;
        this.#lastSent = null;
        this.#needsRetry = false;
        this.#seq++;

        this.#signOutPromise ??= this.#enqueue(async () => {
            await Promise.all([
                this.#bridge
                    .request({
                        connectionId: this.#connectionId,
                        method: 'DELETE',
                        path: '/v1/session/push',
                    })
                    .then(response => {
                        if (response.ok || response.status === 404 || response.status === 401) {
                            this.#deleted = true;
                        }
                    })
                    .catch(() => undefined),
                this.#clearLocalSubscriptionAndState(),
            ]);
            this.#everRegistered = false;
        });

        return this.#signOutPromise;
    }

    /** Restores Web Push after a failed logout/revoke-all left the browser session signed in. */
    async resumeAfterFailedSignOut(): Promise<void> {
        if (this.#disposed || !this.#signingOut) return;
        this.#signingOut = false;
        this.#signOutPromise = null;
        this.#deleted = false;
        this.#lastSent = null;
        this.#needsRetry = true;
        this.#stateGeneration = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        await this.#reconcile({ forceConfigRefresh: true });
    }

    createNotificationsHook(): MobileNotifications {
        return {
            getPermission: () => this.getPermission(),
            requestPermission: () => this.requestPermission(),
            show: (notification, playSound) => this.show(notification, playSound),
            remove: target => this.remove(target),
        };
    }

    #readPermission(): NotificationPermission {
        return this.#notificationApi?.permission ?? 'denied';
    }

    #enqueue(task: () => Promise<void>): Promise<void> {
        const next = this.#queue.catch(() => undefined).then(task);
        this.#queue = next;
        return next;
    }

    #ensureRegistration(): Promise<ServiceWorkerRegistration | null> {
        if (this.#disposed || this.#signingOut || !this.#serviceWorker) return Promise.resolve(null);
        this.#registrationPromise ??= this.#serviceWorker
            .register(SERVICE_WORKER_PATH, { scope: '/', updateViaCache: 'none' })
            .catch(() => {
                this.#registrationPromise = null;
                return null;
            });
        return this.#registrationPromise;
    }

    async #readExistingRegistration(): Promise<ServiceWorkerRegistration | null> {
        if (this.#registrationPromise) return this.#registrationPromise;
        if (!this.#serviceWorker) return null;
        try {
            return (await this.#serviceWorker.getRegistration('/')) ?? null;
        } catch {
            return null;
        }
    }

    async #clearLocalSubscriptionAndState(): Promise<void> {
        await Promise.all([
            this.#readExistingRegistration()
                .then(async registration => {
                    const subscription = await registration?.pushManager?.getSubscription();
                    if (subscription) await subscription.unsubscribe();
                })
                .catch(() => undefined),
            this.#stateStore.clear().catch(() => undefined),
        ]);
    }

    #reconcile({ forceConfigRefresh }: { forceConfigRefresh: boolean }): Promise<void> {
        if (this.#disposed || this.#signingOut) return Promise.resolve();
        const seq = ++this.#seq;
        return this.#enqueue(async () => {
            if (this.#disposed || this.#signingOut || seq !== this.#seq) return;
            const permission = this.#readPermission();
            if (permission === 'granted') {
                await this.#syncGranted(seq, forceConfigRefresh);
                return;
            }
            if (permission === 'denied' || this.#everRegistered || this.#active) {
                await this.#handlePermissionNotGranted(seq);
            }
        });
    }

    async #fetchPushConfig(forceRefresh: boolean): Promise<PushConfigState | null> {
        if (!forceRefresh && this.#config?.active && this.#config.vapidPublicKey) {
            return this.#config;
        }
        try {
            const response = await this.#bridge.request<BackendPushConfigResponse>({
                connectionId: this.#connectionId,
                method: 'GET',
                path: '/v1/session/push',
            });
            if (!response.ok || !response.body?.web) return null;
            const web = response.body.web;
            const state: PushConfigState = {
                active: web.active === true,
                ...(typeof web.vapidPublicKey === 'string' && web.vapidPublicKey.trim()
                    ? { vapidPublicKey: web.vapidPublicKey.trim() }
                    : {}),
            };
            this.#config = state;
            return state;
        } catch {
            return null;
        }
    }

    async #syncGranted(seq: number, forceConfigRefresh: boolean): Promise<void> {
        const registration = await this.#ensureRegistration();
        if (!registration?.pushManager || this.#disposed || this.#signingOut || seq !== this.#seq) {
            this.#active = false;
            return;
        }

        const config = await this.#fetchPushConfig(forceConfigRefresh);
        if (this.#disposed || this.#signingOut || seq !== this.#seq || this.#readPermission() !== 'granted') return;
        if (!config?.active || !config.vapidPublicKey) {
            this.#active = false;
            this.#needsRetry = true;
            return;
        }

        let subscription: PushSubscription | null;
        try {
            subscription = await registration.pushManager.getSubscription();
            if (subscription) {
                const existingKey = subscription.options?.applicationServerKey;
                if (
                    existingKey &&
                    normalizeBase64Url(arrayBufferToBase64Url(existingKey)) !==
                        normalizeBase64Url(config.vapidPublicKey)
                ) {
                    await subscription.unsubscribe();
                    subscription = null;
                }
            }
            if (!subscription) {
                subscription = await registration.pushManager.subscribe({
                    userVisibleOnly: true,
                    applicationServerKey: base64UrlToUint8Array(config.vapidPublicKey),
                });
            }
        } catch {
            if (this.#disposed || this.#signingOut || seq !== this.#seq) return;
            this.#active = false;
            this.#needsRetry = true;
            return;
        }

        if (this.#disposed || this.#signingOut || seq !== this.#seq || this.#readPermission() !== 'granted') return;

        const endpoint = subscription.endpoint?.trim();
        const p256dhKey = subscription.getKey('p256dh');
        const authKey = subscription.getKey('auth');
        if (!endpoint || !p256dhKey || !authKey) {
            this.#active = false;
            return;
        }

        const preferences = {
            locale: this.#getLocale(),
            scope: this.#preferences.scope,
            replies: this.#preferences.intermediateReply,
            completionSound: this.#preferences.completionSound !== 'none',
            attentionSound: this.#preferences.attentionSound !== 'none',
        };
        const body: BackendWebPushRegistration = {
            platform: 'web',
            endpoint,
            p256dh: arrayBufferToBase64Url(p256dhKey),
            auth: arrayBufferToBase64Url(authKey),
            ...preferences,
        };
        const payloadKey = JSON.stringify(body);
        if (this.#lastSent === payloadKey && !this.#needsRetry) return;

        let response: BackendResponse<{ active?: boolean }>;
        try {
            response = await this.#bridge.request<{ active?: boolean }>({
                connectionId: this.#connectionId,
                method: 'PUT',
                path: '/v1/session/push',
                body,
            });
        } catch {
            if (this.#disposed || this.#signingOut || seq !== this.#seq) return;
            this.#active = false;
            this.#lastSent = null;
            this.#needsRetry = true;
            await this.#persistPendingState(config.vapidPublicKey, preferences, registration);
            return;
        }

        if (this.#disposed || this.#signingOut || seq !== this.#seq || this.#readPermission() !== 'granted') return;

        if (response.ok) {
            this.#active = response.body?.active === true;
            this.#lastSent = payloadKey;
            this.#needsRetry = false;
            this.#everRegistered = true;
            this.#deleted = false;
            if (this.#active) {
                await this.#stateStore
                    .save({
                        vapidPublicKey: config.vapidPublicKey,
                        preferences,
                        proof: this.#getSessionProof(),
                        protocolVersion: BACKEND_PROTOCOL_VERSION,
                        generation: this.#stateGeneration,
                        pendingSync: false,
                    })
                    .catch(() => undefined);
            } else {
                await this.#stateStore.clear().catch(() => undefined);
            }
        } else {
            this.#active = false;
            this.#lastSent = null;
            this.#needsRetry = true;
            if (response.status !== 401) {
                await this.#persistPendingState(config.vapidPublicKey, preferences, registration);
            }
        }
    }

    #markPendingRecovery(): Promise<boolean> {
        if (this.#disposed || this.#signingOut || this.#readPermission() !== 'granted') {
            return Promise.resolve(false);
        }
        let persisted = false;
        return this.#enqueue(async () => {
            if (this.#disposed || this.#signingOut || this.#readPermission() !== 'granted') return;
            const vapidPublicKey = this.#config?.vapidPublicKey;
            if (!vapidPublicKey) return;
            const registration = await this.#readExistingRegistration();
            if (this.#disposed || this.#signingOut || this.#readPermission() !== 'granted') return;
            persisted = await this.#persistPendingState(
                vapidPublicKey,
                {
                    locale: this.#getLocale(),
                    scope: this.#preferences.scope,
                    replies: this.#preferences.intermediateReply,
                    completionSound: this.#preferences.completionSound !== 'none',
                    attentionSound: this.#preferences.attentionSound !== 'none',
                },
                registration
            );
        }).then(() => persisted);
    }

    async #persistPendingState(
        vapidPublicKey: string,
        preferences: PersistedWebPushState['preferences'],
        registration: ServiceWorkerRegistration | null
    ): Promise<boolean> {
        if (this.#disposed || this.#signingOut) return false;
        let saved = false;
        try {
            const result = await this.#stateStore.save({
                vapidPublicKey,
                preferences,
                proof: this.#getSessionProof(),
                protocolVersion: BACKEND_PROTOCOL_VERSION,
                generation: this.#stateGeneration,
                pendingSync: true,
            });
            saved = result !== false;
        } catch {
            saved = false;
        }
        if (!saved || this.#disposed || this.#signingOut) return false;
        const sync = (
            registration as (ServiceWorkerRegistration & { sync?: { register(tag: string): Promise<void> } }) | null
        )?.sync;
        if (sync && typeof sync.register === 'function') {
            await sync.register(WEB_PUSH_BACKGROUND_SYNC_TAG).catch(() => undefined);
        }
        return true;
    }

    async #handlePermissionNotGranted(seq: number): Promise<void> {
        this.#active = false;
        this.#lastSent = null;

        await this.#clearLocalSubscriptionAndState();
        if (this.#disposed || this.#signingOut || seq !== this.#seq) return;

        if (this.#deleted && !this.#everRegistered) {
            this.#needsRetry = false;
            return;
        }

        try {
            const response = await this.#bridge.request({
                connectionId: this.#connectionId,
                method: 'DELETE',
                path: '/v1/session/push',
            });
            if (this.#disposed || this.#signingOut || seq !== this.#seq) return;
            if (response.ok || response.status === 404 || response.status === 401) {
                this.#deleted = true;
                this.#everRegistered = false;
                this.#needsRetry = false;
            } else {
                this.#needsRetry = true;
            }
        } catch {
            if (this.#disposed || this.#signingOut || seq !== this.#seq) return;
            this.#needsRetry = true;
        }
    }
}
