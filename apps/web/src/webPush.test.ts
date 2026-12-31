// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NotificationPreferences } from '@clowdy/app/platform/mobileHooks';
import { BACKEND_PROTOCOL_VERSION } from '@clowdy/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    arrayBufferToBase64Url,
    base64UrlToUint8Array,
    consumeInitialNotificationTarget,
    createIndexedDbStateStore,
    detectWebPushEnvironment,
    type PersistedWebPushState,
    type PushShownEvent,
    SERVICE_WORKER_PATH,
    WEB_PUSH_STATE_KEY,
    type WebPushBridge,
    WebPushController,
    type WebPushStateStore,
} from './webPush';

import type { BackendConnection, BackendRequest, BackendResponse } from '@clowdy/app/bridge/backends';
import type { NotificationTarget } from '@clowdy/app/bridge/bridge';

function createMatchMedia(matchedQueries: string[]) {
    return (query: string) => ({ matches: matchedQueries.includes(query) });
}

function bytesFrom(values: number[]): ArrayBuffer {
    const buffer = new ArrayBuffer(values.length);
    new Uint8Array(buffer).set(values);
    return buffer;
}

const SAMPLE_VAPID_KEY = arrayBufferToBase64Url(bytesFrom(Array.from({ length: 65 }, (_, i) => (i + 1) % 256)));
const OTHER_VAPID_KEY = arrayBufferToBase64Url(bytesFrom(Array.from({ length: 65 }, (_, i) => (i + 77) % 256)));
const SAMPLE_P256DH = bytesFrom(Array.from({ length: 65 }, (_, i) => (i + 10) % 256));
const SAMPLE_AUTH = bytesFrom(Array.from({ length: 16 }, (_, i) => (i + 30) % 256));

function createFakeIndexedDb(initialEntries: Record<string, unknown> = {}) {
    const data = new Map<string, unknown>(Object.entries(initialEntries));
    const stores = new Set<string>();
    const indexedDB = {
        open: vi.fn(() => {
            const request: Record<string, any> = {};
            queueMicrotask(() => {
                const db = {
                    objectStoreNames: { contains: (name: string) => stores.has(name) },
                    createObjectStore: (name: string) => {
                        stores.add(name);
                    },
                    transaction: () => {
                        const tx: Record<string, any> = {
                            objectStore: () => ({
                                get: (key: string) => {
                                    const getReq: Record<string, any> = {};
                                    queueMicrotask(() => {
                                        getReq.result = data.get(key);
                                        getReq.onsuccess?.();
                                        tx.oncomplete?.();
                                    });
                                    return getReq;
                                },
                                put: (value: unknown, key: string) => {
                                    data.set(key, value);
                                    queueMicrotask(() => tx.oncomplete?.());
                                },
                                delete: (key: string) => {
                                    data.delete(key);
                                    queueMicrotask(() => tx.oncomplete?.());
                                },
                            }),
                        };
                        return tx;
                    },
                    close: vi.fn(),
                };
                request.result = db;
                request.onupgradeneeded?.();
                request.onsuccess?.();
            });
            return request;
        }),
    };
    return { indexedDB: indexedDB as unknown as IDBFactory, data };
}

function createFakeSubscription(overrides?: {
    endpoint?: string;
    applicationServerKey?: ArrayBuffer | null;
    p256dh?: ArrayBuffer | null;
    auth?: ArrayBuffer | null;
}) {
    const unsubscribe = vi.fn().mockResolvedValue(true);
    const sub = {
        endpoint: overrides?.endpoint ?? 'https://push.example.test/sub-1',
        options: {
            userVisibleOnly: true,
            applicationServerKey:
                overrides && 'applicationServerKey' in overrides
                    ? overrides.applicationServerKey
                    : base64UrlToUint8Array(SAMPLE_VAPID_KEY).buffer,
        },
        getKey: vi.fn((name: PushEncryptionKeyName) => {
            if (name === 'p256dh') return overrides && 'p256dh' in overrides ? overrides.p256dh : SAMPLE_P256DH;
            if (name === 'auth') return overrides && 'auth' in overrides ? overrides.auth : SAMPLE_AUTH;
            return null;
        }),
        unsubscribe,
    };
    return sub as unknown as PushSubscription & { unsubscribe: ReturnType<typeof vi.fn> };
}

function createFakeServiceWorker(initialSubscription: PushSubscription | null = null) {
    let currentSubscription = initialSubscription;
    const listeners = new Set<EventListener>();
    const deliveredNotifications: Array<{ tag?: string; close: ReturnType<typeof vi.fn> }> = [];

    const pushManager = {
        getSubscription: vi.fn(async () => currentSubscription),
        subscribe: vi.fn(async (options?: PushSubscriptionOptionsInit) => {
            const key = options?.applicationServerKey;
            const buffer =
                key instanceof ArrayBuffer
                    ? key
                    : ArrayBuffer.isView(key)
                      ? key.buffer.slice(key.byteOffset, key.byteOffset + key.byteLength)
                      : null;
            currentSubscription = createFakeSubscription({
                endpoint: 'https://push.example.test/sub-new',
                applicationServerKey: buffer as ArrayBuffer | null,
            });
            return currentSubscription;
        }),
    };

    const registration = {
        pushManager,
        showNotification: vi.fn().mockResolvedValue(undefined),
        getNotifications: vi.fn(async (filter?: GetNotificationOptions) =>
            filter?.tag ? deliveredNotifications.filter(n => n.tag === filter.tag) : [...deliveredNotifications]
        ),
    } as unknown as ServiceWorkerRegistration & {
        showNotification: ReturnType<typeof vi.fn>;
        getNotifications: ReturnType<typeof vi.fn>;
    };

    const container = {
        register: vi.fn().mockResolvedValue(registration),
        getRegistration: vi.fn().mockResolvedValue(registration),
        addEventListener: vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
            if (type === 'message' && typeof listener === 'function') listeners.add(listener);
        }),
        removeEventListener: vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
            if (type === 'message' && typeof listener === 'function') listeners.delete(listener);
        }),
    };

    return {
        container,
        registration,
        pushManager,
        deliveredNotifications,
        setSubscription(next: PushSubscription | null) {
            currentSubscription = next;
        },
        dispatchMessage(data: unknown, ports: MessagePort[] = []) {
            const event = new MessageEvent('message', { data, ports });
            for (const listener of listeners) listener(event);
        },
    };
}

function createFakeBridge(handler?: (req: BackendRequest) => Promise<BackendResponse> | BackendResponse) {
    const requests: BackendRequest[] = [];
    const changeListeners = new Set<(connections: BackendConnection[]) => void>();
    const request = vi.fn(async <T = unknown>(req: BackendRequest): Promise<BackendResponse<T>> => {
        requests.push(req);
        if (handler) return (await handler(req)) as BackendResponse<T>;
        if (req.method === 'GET' && req.path === '/v1/session/push') {
            return {
                ok: true,
                status: 200,
                body: { web: { active: true, vapidPublicKey: SAMPLE_VAPID_KEY } } as T,
            };
        }
        if (req.method === 'PUT' && req.path === '/v1/session/push') {
            return { ok: true, status: 200, body: { active: true } as T };
        }
        if (req.method === 'DELETE' && req.path === '/v1/session/push') {
            return { ok: true, status: 200, body: { ok: true } as T };
        }
        return { ok: false, status: 404, error: 'not_found' };
    });
    const bridge: WebPushBridge = {
        request: <T = unknown>(req: BackendRequest) => request(req) as Promise<BackendResponse<T>>,
        onChange(listener: (connections: BackendConnection[]) => void) {
            changeListeners.add(listener);
            return () => {
                changeListeners.delete(listener);
            };
        },
    };
    return {
        requests,
        bridge,
        emitConnections(connections: BackendConnection[]) {
            for (const listener of changeListeners) listener(connections);
        },
    };
}

function createFakeStateStore() {
    let saved: PersistedWebPushState | null = null;
    const save = vi.fn(async (state: PersistedWebPushState) => {
        saved = state;
    });
    const clear = vi.fn(async () => {
        saved = null;
    });
    return {
        store: { save, clear },
        save,
        clear,
        get current() {
            return saved;
        },
    };
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe('detectWebPushEnvironment', () => {
    it('returns unsupported on desktop browsers, desktop standalone PWAs, and touchscreen desktop laptops', () => {
        expect(
            detectWebPushEnvironment({
                window: { matchMedia: createMatchMedia([]), PushManager: {}, Notification: {} },
                navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)', serviceWorker: {} },
            })
        ).toEqual({ mode: 'unsupported' });

        expect(
            detectWebPushEnvironment({
                window: {
                    matchMedia: createMatchMedia(['(display-mode: standalone)']),
                    PushManager: {},
                    Notification: {},
                },
                navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', serviceWorker: {} },
            })
        ).toEqual({ mode: 'unsupported' });

        // Touchscreen Windows laptop running installed PWA must remain unsupported.
        expect(
            detectWebPushEnvironment({
                window: {
                    matchMedia: createMatchMedia(['(display-mode: standalone)', '(pointer: coarse)']),
                    PushManager: {},
                    Notification: {},
                },
                navigator: {
                    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                    maxTouchPoints: 10,
                    serviceWorker: {},
                },
            })
        ).toEqual({ mode: 'unsupported' });

        // Touchscreen Linux laptop running installed PWA must remain unsupported.
        expect(
            detectWebPushEnvironment({
                window: {
                    matchMedia: createMatchMedia(['(display-mode: standalone)', '(pointer: coarse)']),
                    PushManager: {},
                    Notification: {},
                },
                navigator: {
                    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
                    maxTouchPoints: 10,
                    serviceWorker: {},
                },
            })
        ).toEqual({ mode: 'unsupported' });
    });

    it('returns mobile-browser with OS hint on regular mobile and iPadOS browser tabs', () => {
        expect(
            detectWebPushEnvironment({
                window: { matchMedia: createMatchMedia(['(pointer: coarse)']), PushManager: {}, Notification: {} },
                navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', serviceWorker: {} },
            })
        ).toEqual({ mode: 'mobile-browser', platform: 'ios' });

        expect(
            detectWebPushEnvironment({
                window: { matchMedia: createMatchMedia(['(pointer: coarse)']), PushManager: {}, Notification: {} },
                navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)', serviceWorker: {} },
            })
        ).toEqual({ mode: 'mobile-browser', platform: 'android' });

        expect(
            detectWebPushEnvironment({
                window: { matchMedia: createMatchMedia(['(pointer: coarse)']) },
                navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 5 },
            })
        ).toEqual({ mode: 'mobile-browser', platform: 'ios' });
    });

    it('returns mobile-pwa only when standalone, mobile/iPadOS, and push APIs are supported', () => {
        expect(
            detectWebPushEnvironment({
                window: {
                    matchMedia: createMatchMedia(['(pointer: coarse)']),
                    PushManager: {},
                    Notification: {},
                },
                navigator: {
                    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
                    standalone: true,
                    serviceWorker: {},
                },
            })
        ).toEqual({ mode: 'mobile-pwa', platform: 'ios' });

        expect(
            detectWebPushEnvironment({
                window: {
                    matchMedia: createMatchMedia(['(display-mode: standalone)']),
                    PushManager: {},
                    Notification: {},
                },
                navigator: {
                    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
                    maxTouchPoints: 5,
                    serviceWorker: {},
                },
            })
        ).toEqual({ mode: 'mobile-pwa', platform: 'ios' });

        expect(
            detectWebPushEnvironment({
                window: {
                    matchMedia: createMatchMedia(['(display-mode: standalone)', '(pointer: coarse)']),
                    PushManager: {},
                    Notification: {},
                },
                navigator: {
                    userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)',
                    serviceWorker: {},
                },
            })
        ).toEqual({ mode: 'mobile-pwa', platform: 'android' });

        // Standalone mobile without PushManager must fall back to unsupported.
        expect(
            detectWebPushEnvironment({
                window: {
                    matchMedia: createMatchMedia(['(display-mode: standalone)', '(pointer: coarse)']),
                    Notification: {},
                },
                navigator: {
                    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X)',
                    standalone: true,
                    serviceWorker: {},
                },
            })
        ).toEqual({ mode: 'unsupported' });
    });
});

describe('base64url, IDB store, and query helpers', () => {
    it('round-trips base64url bytes', () => {
        const encoded = arrayBufferToBase64Url(SAMPLE_P256DH);
        const decoded = base64UrlToUint8Array(encoded);
        expect([...decoded]).toEqual([...new Uint8Array(SAMPLE_P256DH)]);
    });

    it('saves and clears persisted web push state in IndexedDB', async () => {
        const fakeIdb = createFakeIndexedDb();
        const store = createIndexedDbStateStore(fakeIdb.indexedDB);
        const sample: PersistedWebPushState = {
            vapidPublicKey: SAMPLE_VAPID_KEY,
            preferences: {
                locale: 'en',
                scope: 'chats',
                replies: true,
                completionSound: true,
                attentionSound: false,
            },
            proof: 'proof-123',
            protocolVersion: BACKEND_PROTOCOL_VERSION,
        };
        await store.save(sample);
        expect(fakeIdb.data.get(WEB_PUSH_STATE_KEY)).toEqual(sample);

        await store.clear();
        expect(fakeIdb.data.has(WEB_PUSH_STATE_KEY)).toBe(false);
    });

    it('reads and strips notification query params while keeping other params and hash', () => {
        const replaceState = vi.fn();
        const target = consumeInitialNotificationTarget(
            {
                pathname: '/workspace',
                search: '?foo=1&notificationProject=prj_1&notificationChat=cht_2&bar=3',
                hash: '#section',
            },
            { replaceState, state: { preserved: true } }
        );
        expect(target).toEqual({ projectId: 'prj_1', chatId: 'cht_2' });
        expect(replaceState).toHaveBeenCalledWith({ preserved: true }, '', '/workspace?foo=1&bar=3#section');
    });

    it('returns null when query params are absent or incomplete', () => {
        const replaceState = vi.fn();
        expect(
            consumeInitialNotificationTarget(
                { pathname: '/', search: '?foo=1', hash: '' },
                { replaceState, state: null }
            )
        ).toBeNull();
        expect(replaceState).not.toHaveBeenCalled();

        expect(
            consumeInitialNotificationTarget(
                { pathname: '/', search: '?notificationProject=prj_1', hash: '' },
                { replaceState, state: null }
            )
        ).toBeNull();
        expect(replaceState).toHaveBeenCalledWith(null, '', '/');
    });
});

describe('WebPushController', () => {
    it('registers /sw.js, does not prompt on start, subscribes + persists state on requestPermission, and updates on preference change', async () => {
        const sw = createFakeServiceWorker(null);
        const fakeBridge = createFakeBridge();
        const fakeStore = createFakeStateStore();
        let permission: NotificationPermission = 'default';
        const notificationApi = {
            get permission() {
                return permission;
            },
            requestPermission: vi.fn(async () => {
                permission = 'granted';
                return permission;
            }),
        };
        const preferences = new NotificationPreferences();
        preferences.setScope('chats');
        preferences.setIntermediateReply(false);
        preferences.setCompletionSound('notification-3');
        preferences.setAttentionSound('none');

        const controller = new WebPushController({
            bridge: fakeBridge.bridge,
            serviceWorker: sw.container,
            notificationApi,
            preferences,
            getLocale: () => 'en',
            stateStore: fakeStore.store,
            getSessionProof: () => 'proof-abc',
        });

        const stop = controller.start();
        await vi.waitFor(() => {
            expect(sw.container.register).toHaveBeenCalledWith(SERVICE_WORKER_PATH, {
                scope: '/',
                updateViaCache: 'none',
            });
        });

        expect(notificationApi.requestPermission).not.toHaveBeenCalled();
        expect(fakeBridge.requests).toHaveLength(0);
        expect(await controller.getPermission()).toBe('prompt');
        expect(controller.isActive()).toBe(false);

        expect(await controller.requestPermission()).toBe('granted');
        expect(notificationApi.requestPermission).toHaveBeenCalledTimes(1);
        expect(sw.pushManager.subscribe).toHaveBeenCalledWith({
            userVisibleOnly: true,
            applicationServerKey: base64UrlToUint8Array(SAMPLE_VAPID_KEY),
        });
        expect(fakeBridge.requests.map(r => `${r.method} ${r.path}`)).toEqual([
            'GET /v1/session/push',
            'PUT /v1/session/push',
        ]);
        expect(fakeStore.current).toEqual({
            vapidPublicKey: SAMPLE_VAPID_KEY,
            preferences: {
                locale: 'en',
                scope: 'chats',
                replies: false,
                completionSound: true,
                attentionSound: false,
            },
            proof: 'proof-abc',
            protocolVersion: BACKEND_PROTOCOL_VERSION,
            generation: expect.any(String),
            pendingSync: false,
        });
        expect(controller.isActive()).toBe(true);

        // Changing a MobX preference re-syncs PUT /v1/session/push and updates persisted state.
        preferences.setIntermediateReply(true);
        await vi.waitFor(() => {
            expect(fakeBridge.requests.filter(r => r.method === 'PUT')).toHaveLength(2);
        });
        expect(fakeStore.current?.preferences.replies).toBe(true);

        // Focus with no change does not send a duplicate PUT.
        window.dispatchEvent(new Event('focus'));
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(fakeBridge.requests.filter(r => r.method === 'PUT')).toHaveLength(2);

        stop();
    });

    it('re-subscribes when the existing subscription uses a different VAPID applicationServerKey', async () => {
        const oldSub = createFakeSubscription({
            endpoint: 'https://push.example.test/old',
            applicationServerKey: base64UrlToUint8Array(OTHER_VAPID_KEY).buffer,
        });
        const sw = createFakeServiceWorker(oldSub);
        const fakeBridge = createFakeBridge();
        const controller = new WebPushController({
            bridge: fakeBridge.bridge,
            serviceWorker: sw.container,
            notificationApi: { permission: 'granted', requestPermission: vi.fn() },
            preferences: new NotificationPreferences(),
            getLocale: () => 'ru',
            stateStore: createFakeStateStore().store,
        });

        const stop = controller.start();
        await vi.waitFor(() => {
            expect(fakeBridge.requests.some(r => r.method === 'PUT' && r.path === '/v1/session/push')).toBe(true);
        });

        expect(oldSub.unsubscribe).toHaveBeenCalledTimes(1);
        expect(sw.pushManager.subscribe).toHaveBeenCalledTimes(1);
        expect(fakeBridge.requests.find(r => r.method === 'PUT')?.body).toMatchObject({
            endpoint: 'https://push.example.test/sub-new',
            locale: 'ru',
        });

        stop();
    });

    it('routes initial query params, acknowledges SW click messages over MessageChannel, and forwards push-shown events', async () => {
        const sw = createFakeServiceWorker(createFakeSubscription());
        const fakeBridge = createFakeBridge();
        const taps: NotificationTarget[] = [];
        const shown: PushShownEvent[] = [];
        const replaceState = vi.fn();
        const fakeWin = Object.assign(new EventTarget(), {
            location: { pathname: '/', search: '?notificationProject=prj_boot&notificationChat=cht_boot', hash: '' },
            history: { replaceState, state: null },
        }) as unknown as Window;

        const controller = new WebPushController({
            bridge: fakeBridge.bridge,
            serviceWorker: sw.container,
            notificationApi: { permission: 'granted', requestPermission: vi.fn() },
            preferences: new NotificationPreferences(),
            getLocale: () => 'en',
            onTap: target => taps.push(target),
            onPushShown: event => shown.push(event),
            stateStore: createFakeStateStore().store,
            window: fakeWin,
        });

        const stop = controller.start();
        expect(taps).toEqual([{ projectId: 'prj_boot', chatId: 'cht_boot' }]);
        expect(replaceState).toHaveBeenCalledWith(null, '', '/');

        await vi.waitFor(() => {
            expect(fakeBridge.requests.filter(r => r.method === 'PUT')).toHaveLength(1);
        });

        const replyPort = { postMessage: vi.fn() } as unknown as MessagePort;
        sw.dispatchMessage({ type: 'clowdy-notification-click', projectId: 'prj_msg', chatId: 'cht_msg' }, [replyPort]);
        expect(taps).toEqual([
            { projectId: 'prj_boot', chatId: 'cht_boot' },
            { projectId: 'prj_msg', chatId: 'cht_msg' },
        ]);
        expect(replyPort.postMessage).toHaveBeenCalledWith({ handled: true });

        sw.dispatchMessage({ type: 'clowdy-push-shown', projectId: 'prj_1', chatId: 'cht_1', eventId: 'evt_1' });
        expect(shown).toEqual([{ projectId: 'prj_1', chatId: 'cht_1', eventId: 'evt_1' }]);

        const subChangePort = { postMessage: vi.fn() } as unknown as MessagePort;
        sw.dispatchMessage({ type: 'clowdy-push-subscription-changed' }, [subChangePort]);
        await vi.waitFor(() => {
            expect(subChangePort.postMessage).toHaveBeenCalledWith({ handled: true });
            expect(fakeBridge.requests.filter(r => r.method === 'PUT')).toHaveLength(2);
        });

        stop();
    });

    it('suppresses duplicate show() when Web Push is active, falls back when inactive, and closes matching tags on remove()', async () => {
        const sw = createFakeServiceWorker(createFakeSubscription());
        let serverActive = true;
        const fakeBridge = createFakeBridge(req => {
            if (req.method === 'GET' && req.path === '/v1/session/push') {
                return {
                    ok: true,
                    status: 200,
                    body: { web: { active: serverActive, ...(serverActive && { vapidPublicKey: SAMPLE_VAPID_KEY }) } },
                };
            }
            if (req.method === 'PUT' && req.path === '/v1/session/push') {
                return { ok: true, status: 200, body: { active: serverActive } };
            }
            return { ok: true, status: 200, body: { ok: true } };
        });

        const controller = new WebPushController({
            bridge: fakeBridge.bridge,
            serviceWorker: sw.container,
            notificationApi: { permission: 'granted', requestPermission: vi.fn() },
            preferences: new NotificationPreferences(),
            getLocale: () => 'en',
            stateStore: createFakeStateStore().store,
        });

        const stop = controller.start();
        await vi.waitFor(() => expect(controller.isActive()).toBe(true));

        await controller.show(
            { title: 'Fix tests', body: 'Finished', spaceName: 'Clowdy', projectId: 'prj_1', chatId: 'cht_1' },
            true
        );
        expect(sw.registration.showNotification).not.toHaveBeenCalled();

        // When server Web Push is inactive, local SW showNotification acts as fallback.
        serverActive = false;
        const inactiveController = new WebPushController({
            bridge: fakeBridge.bridge,
            serviceWorker: sw.container,
            notificationApi: { permission: 'granted', requestPermission: vi.fn() },
            preferences: new NotificationPreferences(),
            getLocale: () => 'en',
            stateStore: createFakeStateStore().store,
        });
        await inactiveController.show(
            { title: 'Fix tests', body: 'Finished', spaceName: 'Clowdy', projectId: 'prj_1', chatId: 'cht_1' },
            false
        );
        expect(sw.registration.showNotification).toHaveBeenCalledWith(
            'Fix tests',
            expect.objectContaining({
                body: 'Clowdy: Finished',
                tag: 'cht_1',
                renotify: true,
                silent: true,
                icon: '/icons/icon-192.png',
                badge: '/icons/icon-192.png',
            })
        );

        const matching = { tag: 'cht_1', close: vi.fn() };
        const other = { tag: 'cht_2', close: vi.fn() };
        sw.deliveredNotifications.push(matching, other);
        await controller.clearDeliveredForChat('cht_1');
        expect(matching.close).toHaveBeenCalledTimes(1);
        expect(other.close).not.toHaveBeenCalled();

        stop();
        inactiveController.stop();
    });

    it('unsubscribes locally, clears persisted state, and retries failed server DELETE on permission revocation', async () => {
        const sub = createFakeSubscription();
        const sw = createFakeServiceWorker(sub);
        const fakeStore = createFakeStateStore();
        let deleteAttempts = 0;
        const fakeBridge = createFakeBridge(req => {
            if (req.method === 'GET' && req.path === '/v1/session/push') {
                return { ok: true, status: 200, body: { web: { active: true, vapidPublicKey: SAMPLE_VAPID_KEY } } };
            }
            if (req.method === 'PUT' && req.path === '/v1/session/push') {
                return { ok: true, status: 200, body: { active: true } };
            }
            if (req.method === 'DELETE' && req.path === '/v1/session/push') {
                deleteAttempts++;
                if (deleteAttempts === 1) {
                    return { ok: false, status: 503, error: 'unavailable' };
                }
                return { ok: true, status: 200, body: { ok: true } };
            }
            return { ok: false, status: 404, error: 'not_found' };
        });

        let permission: NotificationPermission = 'granted';
        const controller = new WebPushController({
            bridge: fakeBridge.bridge,
            serviceWorker: sw.container,
            notificationApi: {
                get permission() {
                    return permission;
                },
                requestPermission: vi.fn(),
            },
            preferences: new NotificationPreferences(),
            getLocale: () => 'en',
            stateStore: fakeStore.store,
        });

        const stop = controller.start();
        await vi.waitFor(() => expect(controller.isActive()).toBe(true));
        expect(fakeStore.current).not.toBeNull();

        // Revoke permission: first DELETE fails with 503, but local subscription and IDB state are cleaned up immediately.
        permission = 'denied';
        window.dispatchEvent(new Event('focus'));
        await vi.waitFor(() => expect(deleteAttempts).toBe(1));
        expect(sub.unsubscribe).toHaveBeenCalledTimes(1);
        expect(fakeStore.current).toBeNull();
        expect(controller.isActive()).toBe(false);

        // Next focus retries DELETE /v1/session/push and marks cleanup complete on 200.
        window.dispatchEvent(new Event('focus'));
        await vi.waitFor(() => expect(deleteAttempts).toBe(2));

        // Subsequent focus does not spam additional DELETE requests once confirmed.
        window.dispatchEvent(new Event('focus'));
        await new Promise(resolve => setTimeout(resolve, 25));
        expect(deleteAttempts).toBe(2);

        stop();
    });

    it('unconditionally completes signOut cleanup even when focus and preference events fire while queued', async () => {
        const sub = createFakeSubscription();
        const sw = createFakeServiceWorker(sub);
        const fakeStore = createFakeStateStore();
        const preferences = new NotificationPreferences();
        let releaseFirstPut!: () => void;
        let putCount = 0;
        const fakeBridge = createFakeBridge(async req => {
            if (req.method === 'GET' && req.path === '/v1/session/push') {
                return { ok: true, status: 200, body: { web: { active: true, vapidPublicKey: SAMPLE_VAPID_KEY } } };
            }
            if (req.method === 'PUT' && req.path === '/v1/session/push') {
                putCount++;
                if (putCount === 2) {
                    await new Promise<void>(resolve => {
                        releaseFirstPut = resolve;
                    });
                }
                return { ok: true, status: 200, body: { active: true } };
            }
            if (req.method === 'DELETE' && req.path === '/v1/session/push') {
                return { ok: true, status: 200, body: { ok: true } };
            }
            return { ok: false, status: 404, error: 'not_found' };
        });

        const controller = new WebPushController({
            bridge: fakeBridge.bridge,
            serviceWorker: sw.container,
            notificationApi: { permission: 'granted', requestPermission: vi.fn() },
            preferences,
            getLocale: () => 'en',
            stateStore: fakeStore.store,
        });

        const stop = controller.start();
        await vi.waitFor(() => expect(controller.isActive()).toBe(true));

        // Start a slow in-flight PUT so signOut() queues behind it.
        preferences.setScope('chats-and-threads');
        await vi.waitFor(() => expect(putCount).toBe(2));

        const signOutPromise = controller.signOut();
        // Fire concurrent focus, visibilitychange, and preference events while signOut() is still queued.
        window.dispatchEvent(new Event('focus'));
        document.dispatchEvent(new Event('visibilitychange'));
        preferences.setScope('attention');
        sw.dispatchMessage({ type: 'clowdy-push-subscription-changed' });

        releaseFirstPut();
        await signOutPromise;

        expect(fakeBridge.requests.filter(r => r.method === 'DELETE' && r.path === '/v1/session/push')).toHaveLength(1);
        expect(sub.unsubscribe).toHaveBeenCalledTimes(1);
        expect(fakeStore.current).toBeNull();
        expect(controller.isActive()).toBe(false);
        // No post-signOut PUT or resubscribe may run.
        expect(putCount).toBe(2);
        expect(sw.pushManager.subscribe).not.toHaveBeenCalled();

        stop();
    });

    it('restores Web Push registration when resumeAfterFailedSignOut is called after a failed logout', async () => {
        const sub = createFakeSubscription();
        const sw = createFakeServiceWorker(sub);
        const fakeStore = createFakeStateStore();
        const fakeBridge = createFakeBridge();
        const controller = new WebPushController({
            bridge: fakeBridge.bridge,
            serviceWorker: sw.container,
            notificationApi: { permission: 'granted', requestPermission: vi.fn() },
            preferences: new NotificationPreferences(),
            getLocale: () => 'en',
            stateStore: fakeStore.store,
        });

        const stop = controller.start();
        await vi.waitFor(() => expect(controller.isActive()).toBe(true));

        // Simulate signOut unsubscribing the browser subscription before logout fails.
        sub.unsubscribe.mockImplementation(async () => {
            sw.setSubscription(null);
            return true;
        });
        await controller.signOut();
        expect(controller.isActive()).toBe(false);
        expect(fakeStore.current).toBeNull();
        expect(fakeBridge.requests.filter(r => r.method === 'DELETE')).toHaveLength(1);

        // Logout failed on the server: resumeAfterFailedSignOut re-subscribes and re-syncs.
        await controller.resumeAfterFailedSignOut();
        expect(controller.isActive()).toBe(true);
        expect(sw.pushManager.subscribe).toHaveBeenCalledTimes(1);
        expect(fakeBridge.requests.filter(r => r.method === 'PUT')).toHaveLength(2);
        expect(fakeStore.current?.pendingSync).toBe(false);

        stop();
    });
});

describe('public/sw.js', () => {
    function loadServiceWorkerHarness(options?: {
        initialIdb?: Record<string, unknown>;
        fetchImpl?: ReturnType<typeof vi.fn>;
        subscribeImpl?: ReturnType<typeof vi.fn>;
        getSubscriptionImpl?: ReturnType<typeof vi.fn>;
        retryDelaysMs?: number[];
    }) {
        const listeners = new Map<string, (event: any) => void>();
        const showNotification = vi.fn().mockResolvedValue(undefined);
        const skipWaiting = vi.fn();
        const claim = vi.fn().mockResolvedValue(undefined);
        const openWindow = vi.fn().mockResolvedValue(null);
        const fakeIdb = createFakeIndexedDb(options?.initialIdb);
        const fetchFn = options?.fetchImpl ?? vi.fn();
        const subscribe = options?.subscribeImpl ?? vi.fn();
        const getSubscription = options?.getSubscriptionImpl ?? vi.fn().mockResolvedValue(null);
        const syncRegister = vi.fn().mockResolvedValue(undefined);
        let clientsList: Array<{
            url: string;
            focused?: boolean;
            visibilityState?: string;
            focus: ReturnType<typeof vi.fn>;
            postMessage: ReturnType<typeof vi.fn>;
        }> = [];

        const swSelf = {
            location: { origin: 'https://cloud.clowdy.app' },
            indexedDB: fakeIdb.indexedDB,
            MessageChannel: globalThis.MessageChannel,
            fetch: fetchFn,
            __clowdyPushRetryDelaysMs: options?.retryDelaysMs ?? [0, 0],
            skipWaiting,
            registration: {
                showNotification,
                pushManager: { subscribe, getSubscription },
                sync: { register: syncRegister },
            },
            clients: {
                claim,
                matchAll: vi.fn(async () => clientsList),
                openWindow,
            },
            addEventListener: (type: string, listener: (event: any) => void) => {
                listeners.set(type, listener);
            },
        };

        const source = readFileSync(resolve(import.meta.dirname, 'public/sw.js'), 'utf8');
        const run = new Function('self', source);
        run(swSelf);

        const dispatch = async (type: string, event: Record<string, unknown> = {}) => {
            const promises: Promise<unknown>[] = [];
            const handler = listeners.get(type);
            expect(handler).toBeTypeOf('function');
            handler!({
                ...event,
                waitUntil(promise: Promise<unknown>) {
                    promises.push(promise);
                },
            });
            await Promise.all(promises);
        };

        return {
            dispatch,
            showNotification,
            skipWaiting,
            claim,
            openWindow,
            fetchFn,
            subscribe,
            syncRegister,
            idbData: fakeIdb.data,
            setClients(next: typeof clientsList) {
                clientsList = next;
            },
        };
    }

    it('claims clients, always shows notifications + posts push-shown, and handles MessageChannel click acknowledgements', async () => {
        const harness = loadServiceWorkerHarness();

        await harness.dispatch('install');
        expect(harness.skipWaiting).toHaveBeenCalledTimes(1);

        await harness.dispatch('activate');
        expect(harness.claim).toHaveBeenCalledTimes(1);

        const activeClient = {
            url: 'https://cloud.clowdy.app/',
            focused: true,
            visibilityState: 'visible',
            focus: vi.fn().mockResolvedValue(undefined),
            postMessage: vi.fn((message: any, ports?: MessagePort[]) => {
                if (message?.type === 'clowdy-notification-click') {
                    ports?.[0]?.postMessage({ handled: true });
                }
            }),
        };
        harness.setClients([activeClient]);

        await harness.dispatch('push', {
            data: {
                json: () => ({
                    title: 'Fix mobile notifications',
                    body: 'Finished',
                    kind: 'completion',
                    spaceName: 'Clowdy',
                    sound: false,
                    data: { projectId: 'prj_1', chatId: 'cht_1', machineId: 'mch_1' },
                    eventId: 'evt_1',
                }),
            },
        });
        expect(harness.showNotification).toHaveBeenLastCalledWith('Fix mobile notifications', {
            body: 'Clowdy: Finished',
            icon: '/icons/icon-192.png',
            badge: '/icons/icon-192.png',
            silent: true,
            tag: 'cht_1',
            renotify: true,
            data: { projectId: 'prj_1', chatId: 'cht_1', machineId: 'mch_1' },
        });
        expect(activeClient.postMessage).toHaveBeenCalledWith({
            type: 'clowdy-push-shown',
            projectId: 'prj_1',
            chatId: 'cht_1',
            eventId: 'evt_1',
        });

        // Malformed payload must still call showNotification (iOS Safari userVisibleOnly compliance) without tag/renotify.
        await harness.dispatch('push', {
            data: {
                json: () => {
                    throw new SyntaxError('bad json');
                },
                text: () => '',
            },
        });
        expect(harness.showNotification).toHaveBeenLastCalledWith('Clowdy', {
            body: 'New activity',
            icon: '/icons/icon-192.png',
            badge: '/icons/icon-192.png',
            silent: false,
            data: { projectId: '', chatId: '', machineId: '' },
        });

        // Click skips an unacknowledged auth/login window and focuses the acknowledging workspace client.
        const loginClient = {
            url: 'https://cloud.clowdy.app/login',
            focused: true,
            visibilityState: 'visible',
            focus: vi.fn().mockResolvedValue(undefined),
            postMessage: vi.fn(), // Does not acknowledge on port
        };
        const workspaceClient = {
            url: 'https://cloud.clowdy.app/',
            focused: false,
            visibilityState: 'hidden',
            focus: vi.fn().mockResolvedValue(undefined),
            postMessage: vi.fn((message: any, ports?: MessagePort[]) => {
                if (
                    message?.type === 'clowdy-notification-click' ||
                    message?.type === 'clowdy-push-subscription-changed'
                ) {
                    ports?.[0]?.postMessage({ handled: true });
                }
            }),
        };
        harness.setClients([loginClient, workspaceClient]);
        const close1 = vi.fn();
        await harness.dispatch('notificationclick', {
            notification: { close: close1, data: { projectId: 'prj_1', chatId: 'cht_1' } },
        });
        expect(close1).toHaveBeenCalledTimes(1);
        expect(loginClient.focus).not.toHaveBeenCalled();
        expect(workspaceClient.focus).toHaveBeenCalledTimes(1);
        expect(harness.openWindow).not.toHaveBeenCalled();

        // Click falls back to openWindow when no open client acknowledges.
        harness.setClients([loginClient]);
        const close2 = vi.fn();
        await harness.dispatch('notificationclick', {
            notification: { close: close2, data: { projectId: 'prj 1', chatId: 'cht/2' } },
        });
        expect(close2).toHaveBeenCalledTimes(1);
        expect(loginClient.focus).not.toHaveBeenCalled();
        expect(harness.openWindow).toHaveBeenCalledWith('/?notificationProject=prj%201&notificationChat=cht%2F2');

        // pushsubscriptionchange delegates to an acknowledging PWA client without hitting fetch.
        harness.setClients([workspaceClient]);
        await harness.dispatch('pushsubscriptionchange');
        expect(workspaceClient.postMessage).toHaveBeenLastCalledWith(
            { type: 'clowdy-push-subscription-changed' },
            expect.any(Array)
        );
        expect(harness.fetchFn).not.toHaveBeenCalled();
    });

    it('re-subscribes and syncs PUT /v1/session/push via /auth/session/token when only a non-PWA browser tab is open', async () => {
        const rotatedSub = createFakeSubscription({ endpoint: 'https://push.example.test/rotated-sub' });
        const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            fetchCalls.push({ url, init });
            if (url === '/auth/session/token') {
                return Response.json({ apiToken: 'fresh-sw-token' });
            }
            if (url === '/v1/session/push') {
                return Response.json({ active: true });
            }
            return Response.json({}, { status: 404 });
        });
        const subscribeImpl = vi.fn().mockResolvedValue(rotatedSub);
        const storedState: PersistedWebPushState = {
            vapidPublicKey: SAMPLE_VAPID_KEY,
            preferences: {
                locale: 'es',
                scope: 'chats-and-threads',
                replies: true,
                completionSound: false,
                attentionSound: true,
            },
            proof: 'proof-sw-1',
            protocolVersion: BACKEND_PROTOCOL_VERSION,
        };
        const harness = loadServiceWorkerHarness({
            initialIdb: { [WEB_PUSH_STATE_KEY]: storedState },
            fetchImpl,
            subscribeImpl,
        });
        // A regular non-PWA browser tab is open and does not acknowledge clowdy-push-subscription-changed.
        const regularTab = {
            url: 'https://cloud.clowdy.app/',
            focused: true,
            visibilityState: 'visible',
            focus: vi.fn(),
            postMessage: vi.fn(),
        };
        harness.setClients([regularTab]);

        await harness.dispatch('pushsubscriptionchange', {});

        expect(regularTab.postMessage).toHaveBeenCalledWith(
            { type: 'clowdy-push-subscription-changed' },
            expect.any(Array)
        );
        expect(subscribeImpl).toHaveBeenCalledWith({
            userVisibleOnly: true,
            applicationServerKey: new Uint8Array(base64UrlToUint8Array(SAMPLE_VAPID_KEY)),
        });
        expect(fetchCalls).toHaveLength(2);
        expect(fetchCalls[0]).toMatchObject({
            url: '/auth/session/token',
            init: {
                method: 'GET',
                credentials: 'same-origin',
                headers: { 'x-clowdy-proof': 'proof-sw-1' },
            },
        });
        expect(fetchCalls[1]?.url).toBe('/v1/session/push');
        expect(fetchCalls[1]?.init?.method).toBe('PUT');
        expect(fetchCalls[1]?.init?.headers).toMatchObject({
            authorization: 'Bearer fresh-sw-token',
            'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
        });
        expect(JSON.parse(String(fetchCalls[1]?.init?.body))).toEqual({
            platform: 'web',
            endpoint: 'https://push.example.test/rotated-sub',
            p256dh: arrayBufferToBase64Url(SAMPLE_P256DH),
            auth: arrayBufferToBase64Url(SAMPLE_AUTH),
            locale: 'es',
            scope: 'chats-and-threads',
            replies: true,
            completionSound: false,
            attentionSound: true,
        });
        expect(rotatedSub.unsubscribe).not.toHaveBeenCalled();
        expect(harness.idbData.get(WEB_PUSH_STATE_KEY)).toMatchObject({ pendingSync: false });
    });

    it('retries transient background sync errors with backoff and resumes pendingSync on activate or push', async () => {
        const rotatedSub = createFakeSubscription({ endpoint: 'https://push.example.test/retry-sub' });
        let attempts = 0;
        let failAll = true;
        const fetchImpl = vi.fn(async (url: string) => {
            if (url === '/auth/session/token') {
                attempts++;
                if (failAll) {
                    if (attempts === 1) throw new TypeError('network offline');
                    return Response.json({ error: 'unavailable' }, { status: 503 });
                }
                return Response.json({ apiToken: 'recovered-token' });
            }
            if (url === '/v1/session/push') {
                return Response.json({ active: true });
            }
            return Response.json({}, { status: 404 });
        });
        const storedState: PersistedWebPushState = {
            vapidPublicKey: SAMPLE_VAPID_KEY,
            preferences: {
                locale: 'en',
                scope: 'chats',
                replies: false,
                completionSound: true,
                attentionSound: true,
            },
            proof: 'proof-retry',
            protocolVersion: BACKEND_PROTOCOL_VERSION,
        };
        const harness = loadServiceWorkerHarness({
            initialIdb: { [WEB_PUSH_STATE_KEY]: storedState },
            fetchImpl,
            getSubscriptionImpl: vi.fn().mockResolvedValue(rotatedSub),
            retryDelaysMs: [0, 0],
        });
        harness.setClients([]);

        // All 3 attempts fail transiently -> pendingSync stays true in IDB and Background Sync is scheduled.
        await harness.dispatch('pushsubscriptionchange', { newSubscription: rotatedSub });
        expect(attempts).toBe(3);
        expect(harness.idbData.get(WEB_PUSH_STATE_KEY)).toMatchObject({ pendingSync: true });
        expect(harness.syncRegister).toHaveBeenCalledWith('clowdy-web-push-sync');
        expect(rotatedSub.unsubscribe).not.toHaveBeenCalled();

        // Background sync event retries pendingSync and clears pendingSync: false on success.
        failAll = false;
        await harness.dispatch('sync', { tag: 'clowdy-web-push-sync' });
        expect(attempts).toBe(4);
        expect(harness.idbData.get(WEB_PUSH_STATE_KEY)).toMatchObject({ pendingSync: false });

        // Subsequent push event does not re-run background sync once pendingSync is false.
        await harness.dispatch('push', {
            data: {
                json: () => ({
                    title: 'Done',
                    body: 'Finished',
                    kind: 'completion',
                    sound: true,
                    data: { projectId: 'prj_1', chatId: 'cht_1', machineId: 'mch_1' },
                }),
            },
        });
        expect(attempts).toBe(4);
    });

    it.each([
        ['session 401', 401, 200],
        ['push 401', 200, 401],
    ] as const)(
        'clears IDB state and unsubscribes on background pushsubscriptionchange %s',
        async (_label, sessionStatus, pushStatus) => {
            const rotatedSub = createFakeSubscription({ endpoint: 'https://push.example.test/expired-sub' });
            const fetchImpl = vi.fn(async (url: string) => {
                if (url === '/auth/session/token') {
                    return Response.json(
                        sessionStatus === 200 ? { apiToken: 'fresh-sw-token' } : { error: 'unauthorized' },
                        { status: sessionStatus }
                    );
                }
                if (url === '/v1/session/push') {
                    return Response.json(pushStatus === 200 ? { active: true } : { error: 'unauthorized' }, {
                        status: pushStatus,
                    });
                }
                return Response.json({}, { status: 404 });
            });
            const storedState: PersistedWebPushState = {
                vapidPublicKey: SAMPLE_VAPID_KEY,
                preferences: {
                    locale: 'en',
                    scope: 'chats',
                    replies: false,
                    completionSound: true,
                    attentionSound: true,
                },
                proof: 'proof-expired',
                protocolVersion: BACKEND_PROTOCOL_VERSION,
            };
            const harness = loadServiceWorkerHarness({
                initialIdb: { [WEB_PUSH_STATE_KEY]: storedState },
                fetchImpl,
            });
            harness.setClients([]);

            await harness.dispatch('pushsubscriptionchange', { newSubscription: rotatedSub });

            expect(harness.idbData.has(WEB_PUSH_STATE_KEY)).toBe(false);
            expect(rotatedSub.unsubscribe).toHaveBeenCalledTimes(1);
        }
    );

    it('never resurrects cleared sign-out state if sign-out clears IDB mid-flight during background recovery', async () => {
        const rotatedSub = createFakeSubscription({ endpoint: 'https://push.example.test/raced-sub' });
        const deleteCalls: string[] = [];
        let harness!: ReturnType<typeof loadServiceWorkerHarness>;
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            if (url === '/auth/session/token') {
                return Response.json({ apiToken: 'raced-token' });
            }
            if (url === '/v1/session/push' && init?.method === 'PUT') {
                // Simulate signOut() clearing IDB while PUT /v1/session/push is in flight.
                harness.idbData.delete(WEB_PUSH_STATE_KEY);
                return Response.json({ active: true });
            }
            if (url === '/v1/session/push' && init?.method === 'DELETE') {
                deleteCalls.push(url);
                return Response.json({ ok: true });
            }
            return Response.json({}, { status: 404 });
        });
        const storedState: PersistedWebPushState = {
            vapidPublicKey: SAMPLE_VAPID_KEY,
            preferences: {
                locale: 'en',
                scope: 'chats',
                replies: false,
                completionSound: true,
                attentionSound: true,
            },
            proof: 'proof-raced',
            protocolVersion: BACKEND_PROTOCOL_VERSION,
            generation: 'gen-1',
        };
        harness = loadServiceWorkerHarness({
            initialIdb: { [WEB_PUSH_STATE_KEY]: storedState },
            fetchImpl,
        });
        harness.setClients([]);

        await harness.dispatch('pushsubscriptionchange', { newSubscription: rotatedSub });

        // IDB stays empty (no proof/pendingSync resurrected), subscription unsubscribed, server row cleaned up.
        expect(harness.idbData.has(WEB_PUSH_STATE_KEY)).toBe(false);
        expect(rotatedSub.unsubscribe).toHaveBeenCalledTimes(1);
        expect(deleteCalls).toEqual(['/v1/session/push']);
        expect(harness.syncRegister).not.toHaveBeenCalled();
    });

    it('persists pendingSync before acknowledging client subscription change and retries on online', async () => {
        const sub = createFakeSubscription({ endpoint: 'https://push.example.test/online-sub' });
        const sw = createFakeServiceWorker(sub);
        const fakeWin = Object.assign(new EventTarget(), {
            location: { pathname: '/', search: '', hash: '' },
            history: { replaceState: vi.fn(), state: null },
        }) as unknown as Window;
        const fakeStore = createFakeStateStore();
        let failPut = false;
        const fakeBridge = createFakeBridge(req => {
            if (req.method === 'GET' && req.path === '/v1/session/push') {
                return { ok: true, status: 200, body: { web: { active: true, vapidPublicKey: SAMPLE_VAPID_KEY } } };
            }
            if (req.method === 'PUT' && req.path === '/v1/session/push') {
                return failPut
                    ? { ok: false, status: 503, error: 'unavailable' }
                    : { ok: true, status: 200, body: { active: true } };
            }
            return { ok: true, status: 200, body: { ok: true } };
        });
        const controller = new WebPushController({
            bridge: fakeBridge.bridge,
            serviceWorker: sw.container,
            notificationApi: { permission: 'granted', requestPermission: vi.fn().mockResolvedValue('granted') },
            window: fakeWin,
            stateStore: fakeStore.store,
            getSessionProof: () => 'proof-online',
            preferences: new NotificationPreferences(),
            getLocale: () => 'en',
        });
        const stop = controller.start();
        await vi.waitFor(() => expect(fakeStore.current?.pendingSync).toBe(false));
        expect(fakeStore.current?.generation).toBeTruthy();

        // Simulate subscription change message arriving while PUT fails transiently.
        failPut = true;
        const ackPort = { postMessage: vi.fn() } as unknown as MessagePort;
        sw.dispatchMessage({ type: 'clowdy-push-subscription-changed' }, [ackPort]);
        await vi.waitFor(() => expect(ackPort.postMessage).toHaveBeenCalledWith({ handled: true }));
        await vi.waitFor(() => expect(fakeStore.current?.pendingSync).toBe(true));

        // Coming back online automatically retries and clears pendingSync.
        failPut = false;
        fakeWin.dispatchEvent(new Event('online'));
        await vi.waitFor(() => expect(fakeStore.current?.pendingSync).toBe(false));
        expect(controller.isActive()).toBe(true);

        stop();
    });

    it('declines subscription-change handoff when persisting pending state fails', async () => {
        const sub = createFakeSubscription({ endpoint: 'https://push.example.test/idb-fail-sub' });
        const sw = createFakeServiceWorker(sub);
        const fakeBridge = createFakeBridge();
        let failSave = false;
        const failingStore: WebPushStateStore = {
            async save() {
                if (failSave) return false;
                return true;
            },
            async clear() {},
        };
        const controller = new WebPushController({
            bridge: fakeBridge.bridge,
            serviceWorker: sw.container,
            notificationApi: { permission: 'granted', requestPermission: vi.fn().mockResolvedValue('granted') },
            stateStore: failingStore,
            getSessionProof: () => 'proof-fail',
            preferences: new NotificationPreferences(),
            getLocale: () => 'en',
        });
        const stop = controller.start();
        await vi.waitFor(() => expect(controller.isActive()).toBe(true));

        failSave = true;
        const ackPort = { postMessage: vi.fn() } as unknown as MessagePort;
        sw.dispatchMessage({ type: 'clowdy-push-subscription-changed' }, [ackPort]);
        await vi.waitFor(() => expect(ackPort.postMessage).toHaveBeenCalledWith({ handled: false }));

        stop();
    });
});
