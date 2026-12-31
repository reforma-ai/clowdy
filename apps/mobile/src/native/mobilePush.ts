import { App } from '@capacitor/app';
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import { PushNotifications, type PushNotificationsPlugin } from '@capacitor/push-notifications';
import { enrolledDaemonId, parseEnrolledDaemonId } from '@clowdy/app/bridge/daemons';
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

function tryEnrolledDaemonId(connectionId: string, machineId: string): string | undefined {
    try {
        return enrolledDaemonId(connectionId, machineId);
    } catch {
        return undefined;
    }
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
    resolveMachineConnection?: (machineId: string) => string | undefined;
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
    readonly #resolveMachineConnection?: (machineId: string) => string | undefined;

    readonly #handles: PluginListenerHandle[] = [];
    readonly #stops: (() => void)[] = [];
    readonly #connections = new Map<string, BackendConnection>();
    readonly #active = new Map<string, boolean>();
    readonly #lastSent = new Map<string, string>();
    readonly #needsRetry = new Set<string>();
    readonly #everRegistered = new Set<string>();
    readonly #sequence = new Map<string, number>();

    #disposed = false;
    #started = false;
    #permissionGranted = false;
    #token: string | null = null;
    #configured?: Promise<boolean>;
    #appId?: Promise<PushAppId | null>;
    #permissionSeq = 0;
    #tapSeq = 0;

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
        this.#resolveMachineConnection = options.resolveMachineConnection;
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
        this.#listen(this.#push.addListener('pushNotificationReceived', () => undefined));
        this.#listen(
            this.#push.addListener('pushNotificationActionPerformed', ({ actionId, notification }) => {
                if (this.#disposed || actionId !== 'tap') return;
                const data = record(notification?.data);
                const projectId = typeof data.projectId === 'string' ? data.projectId.trim() : '';
                const chatId = typeof data.chatId === 'string' ? data.chatId.trim() : '';
                const machineId = typeof data.machineId === 'string' ? data.machineId.trim() : '';
                if (!projectId || !chatId) return;
                void this.#handleTap({ projectId, chatId, ...(machineId && { machineId }) });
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

    async onPermissionGranted(): Promise<void> {
        if (this.#disposed) return;
        this.#permissionSeq++;
        this.#permissionGranted = true;
        await this.#ensureRegistered();
    }

    async refreshPermissionAndRegister(): Promise<void> {
        if (this.#disposed) return;
        const seq = ++this.#permissionSeq;
        const permission = await this.#checkPermission().catch(() => 'denied' as const);
        if (this.#disposed || seq !== this.#permissionSeq) return;
        if (permission !== 'granted') {
            this.#permissionGranted = false;
            this.#active.clear();
            return;
        }
        this.#permissionGranted = true;
        await this.#ensureRegistered();
    }

    async onResume(): Promise<void> {
        if (this.#disposed) return;
        const seq = ++this.#permissionSeq;
        const permission = await this.#checkPermission().catch(() => 'denied' as const);
        if (this.#disposed || seq !== this.#permissionSeq) return;
        if (permission !== 'granted') {
            this.#permissionGranted = false;
            this.#active.clear();
            return;
        }
        this.#permissionGranted = true;
        if (!this.#token) {
            await this.#ensureRegistered();
            return;
        }
        await this.#syncAll({ retryInactive: true });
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
        if (this.#disposed || !this.#permissionGranted) return;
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
        this.#active.delete(connectionId);
        this.#lastSent.delete(connectionId);
        this.#needsRetry.delete(connectionId);
        this.#everRegistered.delete(connectionId);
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
            }
            void this.#syncConnection(connection);
        }
    }

    async #syncAll({ retryInactive = false }: { retryInactive?: boolean } = {}): Promise<void> {
        if (this.#disposed || !this.#permissionGranted || !this.#token) return;
        const targets = [...this.#connections.values()].filter(connection => {
            if (connection.status !== 'connected') return false;
            if (!retryInactive) return true;
            return this.#needsRetry.has(connection.id) || !this.#lastSent.has(connection.id);
        });
        await Promise.all(targets.map(connection => this.#syncConnection(connection)));
    }

    async #syncConnection(connection: BackendConnection): Promise<void> {
        if (this.#disposed || !this.#permissionGranted || !this.#token || connection.status !== 'connected') return;
        const appId = await this.#resolveAppId();
        if (!appId || this.#disposed || !this.#permissionGranted || !this.#token) return;

        const current = this.#connections.get(connection.id);
        if (!current || current.status !== 'connected') return;

        const body: BackendPushRegistration = {
            platform: this.#platform,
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

        const seq = (this.#sequence.get(connection.id) ?? 0) + 1;
        this.#sequence.set(connection.id, seq);

        let response: BackendResponse<{ active?: boolean }>;
        try {
            response = await this.#backends.request<{ active?: boolean }>({
                connectionId: connection.id,
                method: 'PUT',
                path: '/v1/session/push',
                body,
            });
        } catch {
            if (this.#disposed || this.#sequence.get(connection.id) !== seq) return;
            this.#active.set(connection.id, false);
            this.#lastSent.delete(connection.id);
            this.#needsRetry.add(connection.id);
            return;
        }

        if (this.#disposed || this.#sequence.get(connection.id) !== seq) return;
        const latest = this.#connections.get(connection.id);
        if (!latest || latest.status !== 'connected' || (latest.user?.id ?? '') !== userId) return;

        if (response.ok) {
            this.#active.set(connection.id, response.body?.active === true);
            this.#lastSent.set(connection.id, key);
            this.#needsRetry.delete(connection.id);
            this.#everRegistered.add(connection.id);
        } else {
            this.#active.set(connection.id, false);
            this.#lastSent.delete(connection.id);
            this.#needsRetry.add(connection.id);
        }
    }

    async #handleTap(target: { projectId: string; chatId: string; machineId?: string }): Promise<void> {
        const seq = ++this.#tapSeq;
        const daemonId = target.machineId ? await this.#resolveDaemonId(target.machineId) : undefined;
        if (this.#disposed || seq !== this.#tapSeq) return;
        this.#onTap({
            projectId: target.projectId,
            chatId: target.chatId,
            ...(daemonId && { daemonId }),
        });
        void this.clearDeliveredForChat(target.chatId);
    }

    async #resolveDaemonId(machineId: string): Promise<string | undefined> {
        const directConnectionId = this.#resolveMachineConnection?.(machineId);
        if (directConnectionId) return tryEnrolledDaemonId(directConnectionId, machineId);

        const connections = await this.#backends.list().catch(() => [...this.#connections.values()]);
        if (this.#disposed) return undefined;
        const connected = connections.filter(connection => connection.status === 'connected');

        if (connected.length === 1) {
            return tryEnrolledDaemonId(connected[0]!.id, machineId);
        }

        if (connected.length > 1) {
            const ordered = [
                ...connected.filter(connection => this.#active.get(connection.id) === true),
                ...connected.filter(connection => this.#active.get(connection.id) !== true),
            ];
            const matches = await Promise.all(
                ordered.map(async connection => {
                    const response = await this.#backends
                        .request<unknown[]>({
                            connectionId: connection.id,
                            method: 'GET',
                            path: '/v1/machines',
                        })
                        .catch(() => null);
                    const found =
                        response?.ok &&
                        Array.isArray(response.body) &&
                        response.body.some(item => record(item).id === machineId);
                    return found ? connection.id : null;
                })
            );
            const matched = matches.find((id): id is string => id !== null);
            if (matched) return tryEnrolledDaemonId(matched, machineId);

            const activeConnections = ordered.filter(connection => this.#active.get(connection.id) === true);
            if (activeConnections.length === 1) {
                return tryEnrolledDaemonId(activeConnections[0]!.id, machineId);
            }
            return undefined;
        }

        const activeConnections = connections.filter(connection => this.#active.get(connection.id) === true);
        if (activeConnections.length === 1) return tryEnrolledDaemonId(activeConnections[0]!.id, machineId);

        const signedIn = connections.filter(connection => connection.status !== 'signedOut');
        if (signedIn.length === 1) return tryEnrolledDaemonId(signedIn[0]!.id, machineId);

        return undefined;
    }
}
