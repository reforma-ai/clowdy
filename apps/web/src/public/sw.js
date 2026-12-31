// Mobile PWA Service Worker for Clowdy Web Push notifications.
// Registered only by installed standalone mobile PWAs (`apps/web/src/webPush.ts`).

const DEFAULT_TITLE = 'Clowdy';
const DEFAULT_BODY = 'New activity';
const NOTIFICATION_ICON = '/icons/icon-192.png';
const PUSH_STATE_DB = 'clowdy-web-push';
const PUSH_STATE_STORE = 'state';
const PUSH_STATE_KEY = 'sync';
const BACKGROUND_SYNC_TAG = 'clowdy-web-push-sync';
const CLIENT_ACK_TIMEOUT_MS = 500;
const DEFAULT_RETRY_DELAYS_MS = [1000, 3000];

function parsePushPayload(data) {
    if (!data) return null;
    try {
        const parsed = data.json();
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        try {
            const text = data.text();
            return text ? { body: text } : null;
        } catch {
            return null;
        }
    }
}

function readString(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function isSameOriginClient(client) {
    try {
        return new URL(client.url).origin === self.location.origin;
    } catch {
        return false;
    }
}

function prioritizeClients(clients) {
    const score = client => (client.focused ? 0 : client.visibilityState === 'visible' ? 1 : 2);
    return [...clients].sort((a, b) => score(a) - score(b));
}

function base64UrlToUint8Array(value) {
    const normalized = value.trim().replace(/-/g, '+').replace(/_/g, '/');
    const padLength = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + '='.repeat(padLength);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) {
        bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
}

function arrayBufferToBase64Url(input) {
    const bytes =
        input instanceof ArrayBuffer
            ? new Uint8Array(input)
            : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    let binary = '';
    for (let index = 0; index < bytes.length; index++) {
        binary += String.fromCharCode(bytes[index]);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function sleep(ms) {
    if (!ms || ms <= 0) return Promise.resolve();
    return new Promise(resolve => setTimeout(resolve, ms));
}

function retryDelaysMs() {
    return Array.isArray(self.__clowdyPushRetryDelaysMs) ? self.__clowdyPushRetryDelaysMs : DEFAULT_RETRY_DELAYS_MS;
}

function openStateDb() {
    const idb = self.indexedDB;
    if (!idb || typeof idb.open !== 'function') return Promise.resolve(null);
    return new Promise(resolve => {
        try {
            const request = idb.open(PUSH_STATE_DB, 1);
            request.onupgradeneeded = () => {
                const db = request.result;
                if (!db.objectStoreNames.contains(PUSH_STATE_STORE)) {
                    db.createObjectStore(PUSH_STATE_STORE);
                }
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => resolve(null);
        } catch {
            resolve(null);
        }
    });
}

async function readStoredState() {
    const db = await openStateDb();
    if (!db) return null;
    return new Promise(resolve => {
        try {
            const tx = db.transaction(PUSH_STATE_STORE, 'readonly');
            const req = tx.objectStore(PUSH_STATE_STORE).get(PUSH_STATE_KEY);
            let value = null;
            req.onsuccess = () => {
                value = req.result && typeof req.result === 'object' ? req.result : null;
            };
            tx.oncomplete = () => {
                db.close();
                resolve(value);
            };
            tx.onerror = () => {
                db.close();
                resolve(null);
            };
            tx.onabort = () => {
                db.close();
                resolve(null);
            };
        } catch {
            try {
                db.close();
            } catch {
                // Ignore close errors.
            }
            resolve(null);
        }
    });
}

async function updateStoredStateIfMatching(expectedGeneration, patch) {
    const db = await openStateDb();
    if (!db) return false;
    return new Promise(resolve => {
        try {
            const tx = db.transaction(PUSH_STATE_STORE, 'readwrite');
            const store = tx.objectStore(PUSH_STATE_STORE);
            const req = store.get(PUSH_STATE_KEY);
            let matched = false;
            req.onsuccess = () => {
                const current = req.result && typeof req.result === 'object' ? req.result : null;
                if (!current || readString(current.generation) !== expectedGeneration) return;
                matched = true;
                store.put({ ...current, ...patch }, PUSH_STATE_KEY);
            };
            tx.oncomplete = () => {
                db.close();
                resolve(matched);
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
}

async function clearStoredStateIfMatching(expectedGeneration) {
    const db = await openStateDb();
    if (!db) return;
    return new Promise(resolve => {
        try {
            const tx = db.transaction(PUSH_STATE_STORE, 'readwrite');
            const store = tx.objectStore(PUSH_STATE_STORE);
            const req = store.get(PUSH_STATE_KEY);
            req.onsuccess = () => {
                const current = req.result && typeof req.result === 'object' ? req.result : null;
                if (!current || readString(current.generation) !== expectedGeneration) return;
                store.delete(PUSH_STATE_KEY);
            };
            tx.oncomplete = () => {
                db.close();
                resolve();
            };
            tx.onerror = () => {
                db.close();
                resolve();
            };
            tx.onabort = () => {
                db.close();
                resolve();
            };
        } catch {
            try {
                db.close();
            } catch {
                // Ignore close errors.
            }
            resolve();
        }
    });
}

async function isGenerationActive(expectedGeneration) {
    const current = await readStoredState();
    return Boolean(current && readString(current.generation) === expectedGeneration);
}

async function scheduleBackgroundSync() {
    const sync = self.registration?.sync;
    if (!sync || typeof sync.register !== 'function') return;
    await sync.register(BACKGROUND_SYNC_TAG).catch(() => undefined);
}

function requestClientAck(client, payload) {
    return new Promise(resolve => {
        const ChannelCtor = self.MessageChannel ?? globalThis.MessageChannel;
        if (typeof ChannelCtor !== 'function') {
            resolve(false);
            return;
        }
        const channel = new ChannelCtor();
        let settled = false;
        const finish = handled => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            channel.port1.onmessage = null;
            try {
                channel.port1.close();
            } catch {
                // Ignore port close errors.
            }
            resolve(handled);
        };
        const timer = setTimeout(() => finish(false), CLIENT_ACK_TIMEOUT_MS);
        channel.port1.onmessage = event => {
            finish(Boolean(event?.data && event.data.handled === true));
        };
        try {
            client.postMessage(payload, [channel.port2]);
        } catch {
            finish(false);
        }
    });
}

async function obtainBackgroundSubscription(stored, event) {
    if (event?.newSubscription) return event.newSubscription;
    const pushManager = self.registration?.pushManager;
    if (!pushManager) return null;
    if (typeof pushManager.getSubscription === 'function') {
        const existing = await pushManager.getSubscription().catch(() => null);
        const oldEndpoint = readString(event?.oldSubscription?.endpoint);
        if (existing && (!oldEndpoint || readString(existing.endpoint) !== oldEndpoint)) return existing;
    }
    const existingKey = event?.oldSubscription?.options?.applicationServerKey;
    const storedKey = readString(stored.vapidPublicKey);
    const applicationServerKey = existingKey || (storedKey ? base64UrlToUint8Array(storedKey) : null);
    if (!applicationServerKey || typeof pushManager.subscribe !== 'function') return null;
    return pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
    });
}

async function attemptBackgroundSync(stored, expectedGeneration, event) {
    if (!(await isGenerationActive(expectedGeneration))) return 'terminal';

    const prefs = stored.preferences;
    const subscription = await obtainBackgroundSubscription(stored, event);
    if (!(await isGenerationActive(expectedGeneration))) {
        await subscription?.unsubscribe?.().catch(() => undefined);
        return 'terminal';
    }
    const endpoint = readString(subscription?.endpoint);
    const p256dhKey = subscription?.getKey?.('p256dh');
    const authKey = subscription?.getKey?.('auth');
    if (!endpoint || !p256dhKey || !authKey) return 'retry';

    const fetchFn = self.fetch ?? fetch;
    // Use /auth/session/token so background recovery gets a short-lived apiToken without rotating session CSRF.
    const sessionResponse = await fetchFn('/auth/session/token', {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        headers: {
            'x-clowdy-proof': readString(stored.proof),
        },
    });
    if (sessionResponse.status === 401) {
        await clearStoredStateIfMatching(expectedGeneration);
        await subscription.unsubscribe?.().catch(() => undefined);
        return 'terminal';
    }
    if (!sessionResponse.ok) return 'retry';

    const session = await sessionResponse.json().catch(() => null);
    const apiToken = readString(session?.apiToken);
    if (!apiToken) return 'retry';

    if (!(await isGenerationActive(expectedGeneration))) {
        await subscription.unsubscribe?.().catch(() => undefined);
        return 'terminal';
    }

    const protocolVersion =
        typeof stored.protocolVersion === 'number' && Number.isFinite(stored.protocolVersion)
            ? stored.protocolVersion
            : 1;
    const pushResponse = await fetchFn('/v1/session/push', {
        method: 'PUT',
        cache: 'no-store',
        redirect: 'error',
        headers: {
            authorization: `Bearer ${apiToken}`,
            'x-clowdy-backend-protocol': String(protocolVersion),
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            platform: 'web',
            endpoint,
            p256dh: arrayBufferToBase64Url(p256dhKey),
            auth: arrayBufferToBase64Url(authKey),
            locale: readString(prefs.locale) || 'en',
            scope: readString(prefs.scope) || 'chats',
            replies: Boolean(prefs.replies),
            completionSound: Boolean(prefs.completionSound),
            attentionSound: Boolean(prefs.attentionSound),
        }),
    });
    if (pushResponse.status === 401) {
        await clearStoredStateIfMatching(expectedGeneration);
        await subscription.unsubscribe?.().catch(() => undefined);
        return 'terminal';
    }
    if (!pushResponse.ok) return 'retry';

    const stillActive = await updateStoredStateIfMatching(expectedGeneration, { pendingSync: false });
    if (!stillActive) {
        await subscription.unsubscribe?.().catch(() => undefined);
        await fetchFn('/v1/session/push', {
            method: 'DELETE',
            cache: 'no-store',
            redirect: 'error',
            headers: {
                authorization: `Bearer ${apiToken}`,
                'x-clowdy-backend-protocol': String(protocolVersion),
            },
        }).catch(() => undefined);
        return 'terminal';
    }
    return 'done';
}

async function syncRotatedSubscriptionInBackground(event) {
    const stored = await readStoredState();
    const prefs = stored?.preferences && typeof stored.preferences === 'object' ? stored.preferences : null;
    if (!stored || !prefs) return;

    const expectedGeneration = readString(stored.generation);
    const marked = await updateStoredStateIfMatching(expectedGeneration, { pendingSync: true });
    if (!marked) return;

    const delays = retryDelaysMs();
    for (let attempt = 0; attempt <= delays.length; attempt++) {
        if (attempt > 0) await sleep(delays[attempt - 1]);
        if (!(await isGenerationActive(expectedGeneration))) return;
        let outcome = 'retry';
        try {
            outcome = await attemptBackgroundSync(stored, expectedGeneration, event);
        } catch {
            outcome = 'retry';
        }
        if (outcome === 'done' || outcome === 'terminal') return;
    }

    if (await isGenerationActive(expectedGeneration)) {
        await scheduleBackgroundSync();
    }
}

async function retryPendingBackgroundSync() {
    const stored = await readStoredState();
    if (stored?.pendingSync !== true) return;
    await syncRotatedSubscriptionInBackground(null);
}

self.addEventListener('sync', event => {
    if (event.tag !== BACKGROUND_SYNC_TAG) return;
    event.waitUntil(retryPendingBackgroundSync().catch(() => undefined));
});

self.addEventListener('install', () => {
    self.skipWaiting();
});

self.addEventListener('activate', event => {
    event.waitUntil(
        (async () => {
            await self.clients.claim();
            await retryPendingBackgroundSync().catch(() => undefined);
        })()
    );
});

self.addEventListener('push', event => {
    const payload = parsePushPayload(event.data);
    const title = readString(payload?.title) || DEFAULT_TITLE;
    const rawBody = readString(payload?.body) || DEFAULT_BODY;
    const spaceName = readString(payload?.spaceName);
    const body = spaceName ? `${spaceName}: ${rawBody}` : rawBody;
    const rawData = payload?.data && typeof payload.data === 'object' ? payload.data : {};
    const projectId = readString(rawData.projectId);
    const chatId = readString(rawData.chatId);
    const machineId = readString(rawData.machineId);
    const eventId = readString(payload?.eventId);

    const options = {
        body,
        icon: NOTIFICATION_ICON,
        badge: NOTIFICATION_ICON,
        silent: payload?.sound === false,
        data: { projectId, chatId, machineId },
    };
    if (chatId) {
        options.tag = chatId;
        options.renotify = true;
    }

    // Always display a visible notification inside waitUntil (required for iOS Safari userVisibleOnly compliance).
    event.waitUntil(
        (async () => {
            await self.registration.showNotification(title, options);
            if (chatId) {
                try {
                    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
                    for (const client of clients) {
                        if (!isSameOriginClient(client)) continue;
                        client.postMessage({
                            type: 'clowdy-push-shown',
                            projectId,
                            chatId,
                            ...(eventId ? { eventId } : {}),
                        });
                    }
                } catch {
                    // Ignore client notification errors after showing the push notification.
                }
            }
            await retryPendingBackgroundSync().catch(() => undefined);
        })()
    );
});

self.addEventListener('notificationclick', event => {
    event.notification.close();
    const rawData =
        event.notification?.data && typeof event.notification.data === 'object' ? event.notification.data : {};
    const projectId = readString(rawData.projectId);
    const chatId = readString(rawData.chatId);

    event.waitUntil(
        (async () => {
            const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
            const sameOrigin = prioritizeClients(clients.filter(isSameOriginClient));

            if (projectId && chatId) {
                for (const client of sameOrigin) {
                    const handled = await requestClientAck(client, {
                        type: 'clowdy-notification-click',
                        projectId,
                        chatId,
                    });
                    if (!handled) continue;
                    try {
                        await client.focus();
                    } catch {
                        // The client already acknowledged the navigation message.
                    }
                    return;
                }
                const targetUrl = `/?notificationProject=${encodeURIComponent(projectId)}&notificationChat=${encodeURIComponent(chatId)}`;
                await self.clients.openWindow(targetUrl);
                return;
            }

            if (sameOrigin[0]) {
                try {
                    await sameOrigin[0].focus();
                    return;
                } catch {
                    // Fall back to opening the root page if focusing fails.
                }
            }
            await self.clients.openWindow('/');
        })()
    );
});

self.addEventListener('pushsubscriptionchange', event => {
    event.waitUntil(
        (async () => {
            const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
            const sameOrigin = prioritizeClients(clients.filter(isSameOriginClient));
            for (const client of sameOrigin) {
                const handled = await requestClientAck(client, { type: 'clowdy-push-subscription-changed' });
                if (handled) return;
            }
            await syncRotatedSubscriptionInBackground(event).catch(() => undefined);
        })()
    );
});
