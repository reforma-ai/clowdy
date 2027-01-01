import { App } from '@capacitor/app';
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import { PushNotifications, type PushNotificationsPlugin } from '@capacitor/push-notifications';
import { parseEnrolledDaemonId } from '@clowdy/app/bridge/daemons';
import { type NotificationPreferences, notificationPreferences } from '@clowdy/app/platform/mobileHooks';
import { getLocale } from '@clowdy/i18n';
import { BACKEND_PUSH_APP_IDS, type BackendPushRegistration } from '@clowdy/protocol';
import { reaction } from 'mobx';

import { ClowdyNative } from './clowdyNative';
import { mobileBackends } from './mobileBackends';

import type { BackendConnection, BackendRequest, BackendResponse } from '@clowdy/app/bridge/backends';
import type { NotificationTarget } from '@clowdy/app/bridge/bridge';
import type { MobileNotificationPermission } from '@clowdy/app/platform/mobileHooks';

type PushAppId = (typeof BACKEND_PUSH_APP_IDS)[number];

const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function parsePushAppId(value: unknown): PushAppId | null {
    return typeof value === 'string' && (BACKEND_PUSH_APP_IDS as readonly string[]).includes(value)
        ? (value as PushAppId)
        : null;
}

const SSH_APPROVAL = 'ssh-approval';

/** Whether a notification with this data asks to open the app for an SSH signature. */
export function isSshApproval({ projectId, kind }: Record<string, unknown>): boolean {
    return projectId === SSH_APPROVAL || kind === SSH_APPROVAL;
}

function machineIdOf({ machineId }: Record<string, unknown>): string | undefined {
    return (typeof machineId === 'string' && machineId.trim()) || undefined;
}

export interface MobilePushBackends {
    list(): Promise<BackendConnection[]>;
    request<T = unknown>(req: BackendRequest): Promise<BackendResponse<T>>;
    onChange(listener: (connections: BackendConnection[]) => void): () => void;
    onBeforeSignOut(listener: (connectionId: string, deletePush: () => void) => void): () => void;
}

export interface MobilePushOptions {
    platform?: 'android' | 'ios';
    isPushConfigured?: () => Promise<{ configured: boolean }>;
    getAppId?: () => Promise<string>;
    checkPermission?: () => Promise<MobileNotificationPermission>;
    push?: Pick<
        PushNotificationsPlugin,
        'register' | 'addListener' | 'getDeliveredNotifications' | 'removeDeliveredNotifications'
    >;
    backends?: MobilePushBackends;
    getLocale?: () => string;
    preferences?: Pick<NotificationPreferences, 'scope' | 'intermediateReply' | 'completionSound' | 'attentionSound'>;
    onTap?: (target: NotificationTarget) => void;
    /** A device waits for a signature with an SSH key of this phone. That push is about no chat. */
    onSshApprovalTap?: (machineId?: string) => void;
    /** The same push came without a tap. On Android that happens in the background too, while the app still runs. */
    onSshApprovalReceived?: (machineId?: string) => void;
    /** `pushStateForDaemon` may have changed. */
    onActiveChange?: () => void;
    takeSyncNeeded?: () => Promise<boolean>;
}

/** Coordinates native push registration, backend preference sync, deduplication state, tap routing and cleanup. */
export class MobilePushController {
    readonly #platform: 'android' | 'ios';
    readonly #isPushConfigured: () => Promise<{ configured: boolean }>;
    readonly #getAppId: () => Promise<string>;
    readonly #checkPermission: () => Promise<MobileNotificationPermission>;
    readonly #push: NonNullable<MobilePushOptions['push']>;
    readonly #backends: MobilePushBackends;
    readonly #getLocale: () => string;
    readonly #preferences: NonNullable<MobilePushOptions['preferences']>;
    readonly #onTap: (target: NotificationTarget) => void;
    readonly #onSshApprovalTap: (machineId?: string) => void;
    readonly #onSshApprovalReceived: (machineId?: string) => void;
    readonly #onActiveChange: () => void;
    readonly #takeSyncNeeded: () => Promise<boolean>;

    readonly #handles: PluginListenerHandle[] = [];
    readonly #stops: (() => void)[] = [];
    readonly #connections = new Map<string, BackendConnection>();
    readonly #active = new Map<string, boolean>();
    readonly #lastSent = new Map<string, string>();
    readonly #needsRetry = new Set<string>();
    readonly #legacyRegistrations = new Set<string>();
    readonly #everRegistered = new Set<string>();
    readonly #deleted = new Map<string, string>();
    readonly #sequence = new Map<string, number>();
    readonly #connectionQueue = new Map<string, Promise<void>>();

    #disposed = false;
    #started = false;
    #permission: 'unknown' | 'granted' | 'not-granted' = 'unknown';
    #token: string | null = null;
    #configured?: Promise<boolean>;
    #appId?: Promise<PushAppId | null>;
    #permissionSeq = 0;

    constructor(options: MobilePushOptions = {}) {
        this.#platform = options.platform ?? (Capacitor.getPlatform() === 'ios' ? 'ios' : 'android');
        this.#isPushConfigured = options.isPushConfigured ?? (() => ClowdyNative.isPushConfigured());
        this.#getAppId = options.getAppId ?? (async () => (await App.getInfo()).id);
        this.#checkPermission =
            options.checkPermission ?? (async () => (await LocalNotifications.checkPermissions()).display);
        this.#push = options.push ?? PushNotifications;
        this.#backends = options.backends ?? {
            list: () => mobileBackends.bridge.list(),
            request: req => mobileBackends.bridge.request(req),
            onChange: listener => mobileBackends.bridge.onChange(listener),
            onBeforeSignOut: listener => mobileBackends.onBeforeSignOut(listener),
        };
        this.#getLocale = options.getLocale ?? getLocale;
        this.#preferences = options.preferences ?? notificationPreferences;
        this.#onTap = options.onTap ?? (() => undefined);
        this.#onSshApprovalTap = options.onSshApprovalTap ?? (() => undefined);
        this.#onSshApprovalReceived = options.onSshApprovalReceived ?? (() => undefined);
        this.#onActiveChange = options.onActiveChange ?? (() => undefined);
        this.#takeSyncNeeded = options.takeSyncNeeded ?? (async () => (await ClowdyNative.takePushSyncNeeded()).needed);
    }

    start(): () => void {
        if (this.#started) return () => this.stop();
        this.#started = true;

        this.#listen(
            this.#push.addListener('registration', ({ value }) => {
                if (this.#disposed || typeof value !== 'string') return;
                const token = value.trim();
                if (!token) return;
                const changed = this.#token !== token;
                this.#token = token;
                if (changed) this.#lastSent.clear();
                void this.#syncAll();
            })
        );
        this.#listen(
            this.#push.addListener('registrationError', () => {
                // Leave push inactive quietly so local notifications continue working.
            })
        );
        // Consume foreground push events so Android does not retain them indefinitely.
        this.#listen(
            this.#push.addListener('pushNotificationReceived', notification => {
                const data = record(notification?.data);
                if (!this.#disposed && isSshApproval(data)) this.#onSshApprovalReceived(machineIdOf(data));
            })
        );
        this.#listen(
            this.#push.addListener('pushNotificationActionPerformed', ({ actionId, notification }) => {
                if (this.#disposed || actionId !== 'tap') return;
                const data = record(notification?.data);
                const projectId = typeof data.projectId === 'string' ? data.projectId.trim() : '';
                const chatId = typeof data.chatId === 'string' ? data.chatId.trim() : '';
                if (isSshApproval(data)) {
                    this.#onSshApprovalTap(machineIdOf(data));
                    if (this.#platform !== 'android') void this.clearDeliveredForChat(SSH_APPROVAL);
                    return;
                }
                if (!projectId || !chatId) return;
                this.#onTap({ projectId, chatId });
                // Android auto-cancels the tapped notification, then the visible-chat hook records its cursor.
                if (this.#platform !== 'android') void this.clearDeliveredForChat(chatId);
            })
        );

        this.#stops.push(this.#backends.onChange(connections => this.#applyConnections(connections)));
        this.#stops.push(
            this.#backends.onBeforeSignOut((connectionId, deletePush) => {
                if (this.#everRegistered.has(connectionId) || this.#active.get(connectionId) === true || this.#token) {
                    deletePush();
                }
                this.#dropConnectionState(connectionId);
            })
        );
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
                    void this.#syncAll();
                }
            )
        );

        void this.#backends
            .list()
            .then(connections => {
                if (!this.#disposed) this.#applyConnections(connections);
            })
            .catch(() => undefined);

        void this.refreshPermissionAndRegister();

        return () => this.stop();
    }

    stop(): void {
        if (this.#disposed) return;
        this.#disposed = true;
        for (const stop of this.#stops) stop();
        this.#stops.length = 0;
        for (const handle of this.#handles) void handle.remove();
        this.#handles.length = 0;
    }

    /** True when the enrolled daemon's backend confirmed active push delivery for this phone. */
    isActiveForDaemon(daemonId?: string): boolean {
        if (!daemonId) return false;
        const parsed = parseEnrolledDaemonId(daemonId);
        if (!parsed) return false;
        return this.#active.get(parsed.connectionId) === true;
    }

    /** Whether pushes of the enrolled daemon reach this phone. Nothing while its backend has not answered yet. */
    pushStateForDaemon(daemonId: string): boolean | undefined {
        if (this.#permission === 'not-granted') return false;
        const parsed = parseEnrolledDaemonId(daemonId);
        return parsed ? this.#active.get(parsed.connectionId) : false;
    }

    #setActive(connectionId: string, active: boolean | undefined): void {
        if (this.#active.get(connectionId) === active) return;
        if (active === undefined) this.#active.delete(connectionId);
        else this.#active.set(connectionId, active);
        this.#onActiveChange();
    }

    async onPermissionGranted(): Promise<void> {
        if (this.#disposed) return;
        this.#permissionSeq++;
        this.#markPermissionGranted();
        await this.#ensureRegistered();
    }

    async refreshPermissionAndRegister(): Promise<void> {
        if (this.#disposed) return;
        const seq = ++this.#permissionSeq;
        const permission = await this.#checkPermission().catch(() => 'denied' as const);
        if (this.#disposed || seq !== this.#permissionSeq) return;
        if (permission !== 'granted') {
            await this.#handlePermissionNotGranted();
            return;
        }
        this.#markPermissionGranted();
        await this.#ensureRegistered();
    }

    async onResume(): Promise<void> {
        if (this.#disposed) return;
        const seq = ++this.#permissionSeq;
        const permission = await this.#checkPermission().catch(() => 'denied' as const);
        if (this.#disposed || seq !== this.#permissionSeq) return;
        if (permission !== 'granted') {
            await this.#handlePermissionNotGranted();
            return;
        }
        const wasNotGranted = this.#permission !== 'granted';
        this.#markPermissionGranted();
        if (!this.#token) {
            await this.#ensureRegistered();
            return;
        }
        // A server that rejected the capability may have upgraded while the app was away.
        for (const id of this.#legacyRegistrations) this.#lastSent.delete(id);
        if (this.#platform === 'android' && (await this.#takeSyncNeeded().catch(() => false))) this.#lastSent.clear();
        if (this.#disposed || seq !== this.#permissionSeq || this.#permission !== 'granted') return;
        await this.#syncAll({ retryInactive: !wasNotGranted });
    }

    async clearDeliveredForChat(chatId: string): Promise<void> {
        if (this.#disposed || !chatId) return;
        try {
            const { notifications } = await this.#push.getDeliveredNotifications();
            const matching = notifications.filter(item => {
                if (item.tag === chatId || item.id === chatId) return true;
                const data = record(item.data);
                if (data.chatId === chatId) return true;
                const extra = record(data.cap_extra);
                return extra.chatId === chatId;
            });
            if (matching.length > 0) {
                await this.#push.removeDeliveredNotifications({ notifications: matching });
            }
        } catch {
            // The plugin may reject before native registration completes (for example on iOS before APNs callback).
        }
    }

    #markPermissionGranted(): void {
        if (this.#permission !== 'granted') {
            this.#deleted.clear();
            this.#bumpAllSequences();
        }
        this.#permission = 'granted';
    }

    async #handlePermissionNotGranted(): Promise<void> {
        this.#permission = 'not-granted';
        this.#active.clear();
        this.#onActiveChange();
        this.#lastSent.clear();
        this.#needsRetry.clear();
        this.#legacyRegistrations.clear();
        this.#everRegistered.clear();
        this.#bumpAllSequences();
        const connected = [...this.#connections.values()].filter(connection => connection.status === 'connected');
        await Promise.all(connected.map(connection => this.#deleteConnection(connection)));
    }

    #bumpAllSequences(): void {
        for (const id of new Set([...this.#connections.keys(), ...this.#sequence.keys()])) {
            this.#sequence.set(id, (this.#sequence.get(id) ?? 0) + 1);
        }
    }

    #enqueue(connectionId: string, task: () => Promise<void>): Promise<void> {
        const previous = this.#connectionQueue.get(connectionId) ?? Promise.resolve();
        const next = previous.catch(() => undefined).then(task);
        this.#connectionQueue.set(connectionId, next);
        void next.finally(() => {
            if (this.#connectionQueue.get(connectionId) === next) {
                this.#connectionQueue.delete(connectionId);
            }
        });
        return next;
    }

    #listen(promise: Promise<PluginListenerHandle>): void {
        void promise
            .then(handle => {
                if (this.#disposed) void handle.remove();
                else this.#handles.push(handle);
            })
            .catch(() => undefined);
    }

    #isConfigured(): Promise<boolean> {
        this.#configured ??= this.#isPushConfigured()
            .then(result => result.configured === true)
            .catch(() => false);
        return this.#configured;
    }

    #resolveAppId(): Promise<PushAppId | null> {
        this.#appId ??= this.#getAppId()
            .then(id => parsePushAppId(id))
            .catch(() => null);
        return this.#appId;
    }

    async #ensureRegistered(): Promise<void> {
        if (this.#disposed || this.#permission !== 'granted') return;
        if (!(await this.#isConfigured()) || this.#disposed) return;
        const appId = await this.#resolveAppId();
        if (!appId || this.#disposed) return;
        if (this.#token) {
            await this.#syncAll();
            return;
        }
        try {
            await this.#push.register();
        } catch {
            // Leave push inactive quietly when native registration is unavailable.
        }
    }

    #dropConnectionState(connectionId: string): void {
        this.#setActive(connectionId, undefined);
        this.#lastSent.delete(connectionId);
        this.#needsRetry.delete(connectionId);
        this.#legacyRegistrations.delete(connectionId);
        this.#everRegistered.delete(connectionId);
        this.#deleted.delete(connectionId);
        this.#sequence.set(connectionId, (this.#sequence.get(connectionId) ?? 0) + 1);
    }

    #applyConnections(connections: BackendConnection[]): void {
        const nextIds = new Set(connections.map(connection => connection.id));
        for (const existingId of [...this.#connections.keys()]) {
            if (!nextIds.has(existingId)) {
                this.#connections.delete(existingId);
                this.#dropConnectionState(existingId);
            }
        }
        for (const connection of connections) {
            const previous = this.#connections.get(connection.id);
            this.#connections.set(connection.id, connection);
            if (connection.status !== 'connected') {
                if (connection.status === 'signedOut' || connection.status === 'unauthorized') {
                    this.#dropConnectionState(connection.id);
                }
                continue;
            }
            if (previous?.user?.id !== connection.user?.id || previous?.status !== 'connected') {
                this.#lastSent.delete(connection.id);
                if (previous?.user?.id !== connection.user?.id) this.#deleted.delete(connection.id);
            }
            if (this.#permission === 'granted') {
                void this.#syncConnection(connection);
            } else if (this.#permission === 'not-granted') {
                void this.#deleteConnection(connection);
            }
        }
    }

    async #syncAll({ retryInactive = false }: { retryInactive?: boolean } = {}): Promise<void> {
        if (this.#disposed || this.#permission !== 'granted' || !this.#token) return;
        const targets = [...this.#connections.values()].filter(connection => {
            if (connection.status !== 'connected') return false;
            if (!retryInactive) return true;
            return this.#needsRetry.has(connection.id) || !this.#lastSent.has(connection.id);
        });
        await Promise.all(targets.map(connection => this.#syncConnection(connection)));
    }

    async #syncConnection(connection: BackendConnection): Promise<void> {
        if (this.#disposed || this.#permission !== 'granted' || !this.#token || connection.status !== 'connected')
            return;
        const seq = (this.#sequence.get(connection.id) ?? 0) + 1;
        this.#sequence.set(connection.id, seq);

        await this.#enqueue(connection.id, async () => {
            if (
                this.#disposed ||
                this.#permission !== 'granted' ||
                !this.#token ||
                this.#sequence.get(connection.id) !== seq
            )
                return;
            const appId = await this.#resolveAppId();
            if (
                !appId ||
                this.#disposed ||
                this.#permission !== 'granted' ||
                !this.#token ||
                this.#sequence.get(connection.id) !== seq
            )
                return;

            const current = this.#connections.get(connection.id);
            if (!current || current.status !== 'connected') return;

            const body: BackendPushRegistration = {
                platform: this.#platform,
                ...(this.#platform === 'android' && { drawsStatus: true }),
                appId,
                token: this.#token,
                locale: this.#getLocale(),
                scope: this.#preferences.scope,
                replies: this.#preferences.intermediateReply,
                completionSound: this.#preferences.completionSound !== 'none',
                attentionSound: this.#preferences.attentionSound !== 'none',
            };
            const userId = current.user?.id ?? '';
            const key = JSON.stringify({ userId, body });
            if (this.#lastSent.get(connection.id) === key && !this.#needsRetry.has(connection.id)) return;

            let response: BackendResponse<{ active?: boolean }>;
            let legacyRegistration = false;
            try {
                response = await this.#backends.request<{ active?: boolean }>({
                    connectionId: connection.id,
                    method: 'PUT',
                    path: '/v1/session/push',
                    body,
                });
                if (!response.ok && response.status === 400 && body.drawsStatus) {
                    if (this.#disposed || this.#sequence.get(connection.id) !== seq || this.#permission !== 'granted')
                        return;
                    const { drawsStatus: _drawsStatus, ...legacyBody } = body;
                    response = await this.#backends.request<{ active?: boolean }>({
                        connectionId: connection.id,
                        method: 'PUT',
                        path: '/v1/session/push',
                        body: legacyBody,
                    });
                    legacyRegistration = response.ok;
                }
            } catch {
                if (this.#disposed || this.#sequence.get(connection.id) !== seq || this.#permission !== 'granted')
                    return;
                this.#setActive(connection.id, false);
                this.#lastSent.delete(connection.id);
                this.#needsRetry.add(connection.id);
                return;
            }

            if (this.#disposed || this.#sequence.get(connection.id) !== seq || this.#permission !== 'granted') return;
            const latest = this.#connections.get(connection.id);
            if (!latest || latest.status !== 'connected' || (latest.user?.id ?? '') !== userId) return;

            if (response.ok) {
                if (legacyRegistration) this.#legacyRegistrations.add(connection.id);
                else this.#legacyRegistrations.delete(connection.id);
                this.#setActive(connection.id, response.body?.active === true);
                this.#lastSent.set(connection.id, key);
                this.#needsRetry.delete(connection.id);
                this.#everRegistered.add(connection.id);
            } else {
                this.#setActive(connection.id, false);
                this.#lastSent.delete(connection.id);
                this.#needsRetry.add(connection.id);
            }
        });
    }

    async #deleteConnection(connection: BackendConnection): Promise<void> {
        if (this.#disposed || this.#permission !== 'not-granted' || connection.status !== 'connected') return;
        const userId = connection.user?.id ?? '';
        if (this.#deleted.get(connection.id) === userId) return;

        const seq = (this.#sequence.get(connection.id) ?? 0) + 1;
        this.#sequence.set(connection.id, seq);

        await this.#enqueue(connection.id, async () => {
            if (this.#disposed || this.#permission !== 'not-granted' || this.#sequence.get(connection.id) !== seq)
                return;
            const current = this.#connections.get(connection.id);
            if (!current || current.status !== 'connected') return;
            const currentUserId = current.user?.id ?? '';
            if (this.#deleted.get(connection.id) === currentUserId) return;

            let response: BackendResponse;
            try {
                response = await this.#backends.request({
                    connectionId: connection.id,
                    method: 'DELETE',
                    path: '/v1/session/push',
                });
            } catch {
                return;
            }

            if (this.#disposed || this.#permission !== 'not-granted' || this.#sequence.get(connection.id) !== seq)
                return;
            const latest = this.#connections.get(connection.id);
            if (!latest || latest.status !== 'connected' || (latest.user?.id ?? '') !== currentUserId) return;

            if (response.ok || response.status === 404 || response.status === 401) {
                this.#deleted.set(connection.id, currentUserId);
            }
        });
    }
}
