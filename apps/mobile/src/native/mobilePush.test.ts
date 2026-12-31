import { NotificationPreferences } from '@clowdy/app/platform/mobileHooks';
import { observable, runInAction } from 'mobx';
import { describe, expect, it, vi } from 'vitest';

import { type MobilePushBackends, MobilePushController, type MobilePushOptions } from './mobilePush';

import type { BackendConnection, BackendRequest, BackendResponse } from '@clowdy/app/bridge/backends';
import type { MobileNotificationPermission } from '@clowdy/app/platform/mobileHooks';

function connection(overrides: Partial<BackendConnection> & { id: string }): BackendConnection {
    return {
        name: overrides.id,
        url: `https://${overrides.id}.example`,
        backendId: `${overrides.id}-backend`,
        kind: 'remote',
        builtin: overrides.id === 'cloud',
        ca: null,
        user: { id: 'user-1', name: 'Max' },
        status: 'connected',
        ...overrides,
    };
}

function harness(
    options: {
        platform?: 'android' | 'ios';
        configured?: boolean;
        appId?: string;
        permission?: MobileNotificationPermission;
        connections?: BackendConnection[];
        locale?: string;
        resolveMachineConnection?: (machineId: string) => string | undefined;
        respond?: (req: BackendRequest) => Promise<BackendResponse> | BackendResponse;
    } = {}
) {
    let permission: MobileNotificationPermission = options.permission ?? 'granted';
    let connections: BackendConnection[] = options.connections ?? [connection({ id: 'cloud' })];
    const locale = observable.box(options.locale ?? 'en');
    const preferences = new NotificationPreferences();
    const listeners = new Map<string, (event: any) => void>();
    const changeListeners = new Set<(next: BackendConnection[]) => void>();
    const beforeSignOutListeners = new Set<(id: string, deletePush: () => void) => void>();
    const requests: BackendRequest[] = [];
    let respond =
        options.respond ??
        ((req: BackendRequest): BackendResponse => {
            if (req.path === '/v1/session/push') return { ok: true, status: 200, body: { active: true } };
            return { ok: true, status: 200, body: [] };
        });

    const push = {
        register: vi.fn(async () => undefined),
        addListener: vi.fn(async (name: string, callback: (event: any) => void) => {
            listeners.set(name, callback);
            return {
                remove: vi.fn(async () => {
                    listeners.delete(name);
                }),
            };
        }),
        getDeliveredNotifications: vi.fn(async () => ({ notifications: [] as any[] })),
        removeDeliveredNotifications: vi.fn(async (_delivered: any) => undefined),
    };
    const backends: MobilePushBackends = {
        list: vi.fn(async () => connections.map(item => ({ ...item }))),
        request: vi.fn(async req => {
            requests.push(req);
            return await respond(req);
        }) as MobilePushBackends['request'],
        onChange: listener => {
            changeListeners.add(listener);
            return () => changeListeners.delete(listener);
        },
        onBeforeSignOut: listener => {
            beforeSignOutListeners.add(listener);
            return () => beforeSignOutListeners.delete(listener);
        },
    };
    const onTap = vi.fn();
    const controllerOptions: MobilePushOptions = {
        platform: options.platform ?? 'android',
        isPushConfigured: vi.fn(async () => ({ configured: options.configured ?? true })),
        getAppId: vi.fn(async () => options.appId ?? 'app.clowdy.mobile'),
        checkPermission: vi.fn(async () => permission),
        push: push as unknown as MobilePushOptions['push'],
        backends,
        getLocale: () => locale.get(),
        preferences,
        onTap,
        resolveMachineConnection: options.resolveMachineConnection,
    };
    const controller = new MobilePushController(controllerOptions);
    return {
        controller,
        push,
        backends,
        preferences,
        requests,
        listeners,
        onTap,
        setPermission: (next: MobileNotificationPermission) => {
            permission = next;
        },
        setLocale: (next: string) => runInAction(() => locale.set(next)),
        setConnections: (next: BackendConnection[]) => {
            connections = next;
            for (const listener of changeListeners) listener(next.map(item => ({ ...item })));
        },
        triggerBeforeSignOut: (connectionId: string) => {
            const deletePush = vi.fn();
            for (const listener of beforeSignOutListeners) listener(connectionId, deletePush);
            return deletePush;
        },
        setRespond: (next: typeof respond) => {
            respond = next;
        },
    };
}

describe('mobile push registration and lifecycle', () => {
    it('guards Android registration when Firebase is not configured', async () => {
        const env = harness({ configured: false, permission: 'granted' });
        const stop = env.controller.start();
        await vi.waitFor(() => expect(env.backends.list).toHaveBeenCalled());
        await env.controller.onPermissionGranted();
        await env.controller.onResume();
        expect(env.push.register).not.toHaveBeenCalled();
        expect(env.requests).toEqual([]);
        expect(env.controller.isActiveForDaemon('enrolled:cloud:m1')).toBe(false);
        stop();
    });

    it('registers after permission grant and sends app ID, locale and preferences for Nightly too', async () => {
        const env = harness({
            platform: 'ios',
            appId: 'app.clowdy.mobile.nightly',
            permission: 'prompt',
            locale: 'ru',
        });
        env.preferences.setScope('chats-and-threads');
        env.preferences.setIntermediateReply(true);
        env.preferences.setCompletionSound('none');
        env.preferences.setAttentionSound('notification-6');

        const stop = env.controller.start();
        await vi.waitFor(() => expect(env.backends.list).toHaveBeenCalled());
        expect(env.push.register).not.toHaveBeenCalled();

        env.setPermission('granted');
        await env.controller.onPermissionGranted();
        expect(env.push.register).toHaveBeenCalledTimes(1);

        env.listeners.get('registration')!({ value: 'AABBCCDD' });
        await vi.waitFor(() => expect(env.requests).toHaveLength(1));
        expect(env.requests[0]).toEqual({
            connectionId: 'cloud',
            method: 'PUT',
            path: '/v1/session/push',
            body: {
                platform: 'ios',
                appId: 'app.clowdy.mobile.nightly',
                token: 'AABBCCDD',
                locale: 'ru',
                scope: 'chats-and-threads',
                replies: true,
                completionSound: false,
                attentionSound: true,
            },
        });
        expect(env.controller.isActiveForDaemon('enrolled:cloud:m1')).toBe(true);
        stop();
    });

    it('re-sends on token change, sign-in, locale change and mapped preference changes', async () => {
        const env = harness({
            connections: [connection({ id: 'cloud' }), connection({ id: 'work', status: 'signedOut', user: null })],
        });
        const stop = env.controller.start();
        await vi.waitFor(() => expect(env.push.register).toHaveBeenCalledTimes(1));

        env.listeners.get('registration')!({ value: 'token-1' });
        await vi.waitFor(() => expect(env.requests).toHaveLength(1));

        // Token rotation updates all connected backends.
        env.listeners.get('registration')!({ value: 'token-2' });
        await vi.waitFor(() => expect(env.requests).toHaveLength(2));
        expect(env.requests[1]!.body).toMatchObject({ token: 'token-2' });

        // Signing in to a second backend registers it too.
        env.setConnections([connection({ id: 'cloud' }), connection({ id: 'work', status: 'connected' })]);
        await vi.waitFor(() => expect(env.requests).toHaveLength(3));
        expect(env.requests[2]!.connectionId).toBe('work');

        // Language change sends to both signed-in backends.
        env.setLocale('es');
        await vi.waitFor(() => expect(env.requests).toHaveLength(5));
        expect(env.requests.slice(3).map(req => [req.connectionId, (req.body as any).locale])).toEqual([
            ['cloud', 'es'],
            ['work', 'es'],
        ]);

        // Changing completion sound to another audible sound keeps the boolean true -> no redundant PUT.
        env.preferences.setCompletionSound('notification-5');
        await Promise.resolve();
        expect(env.requests).toHaveLength(5);

        // Switching completion sound to none flips the boolean -> updates both backends.
        env.preferences.setCompletionSound('none');
        await vi.waitFor(() => expect(env.requests).toHaveLength(7));
        expect(env.requests.at(-1)!.body).toMatchObject({ completionSound: false });

        // Scope and replies changes trigger updates.
        env.preferences.setScope('attention');
        await vi.waitFor(() => expect(env.requests).toHaveLength(9));
        expect(env.requests.at(-1)!.body).toMatchObject({ scope: 'attention' });

        env.preferences.setIntermediateReply(true);
        await vi.waitFor(() => expect(env.requests).toHaveLength(11));
        expect(env.requests.at(-1)!.body).toMatchObject({ replies: true });

        stop();
    });

    it('tracks active per backend, treats 404 or network errors as inactive and retries on resume', async () => {
        let cloudStatus: 'not_found' | 'network' | 'ok' = 'not_found';
        const env = harness({
            connections: [connection({ id: 'cloud' }), connection({ id: 'self' })],
            respond: req => {
                if (req.connectionId === 'self') return { ok: true, status: 200, body: { active: false } };
                if (cloudStatus === 'not_found') return { ok: false, status: 404, error: 'not_found' };
                if (cloudStatus === 'network') return { ok: false, status: 0, error: 'unreachable' };
                return { ok: true, status: 200, body: { active: true } };
            },
        });
        const stop = env.controller.start();
        await vi.waitFor(() => expect(env.push.register).toHaveBeenCalledTimes(1));
        env.listeners.get('registration')!({ value: 'token-1' });
        await vi.waitFor(() => expect(env.requests).toHaveLength(2));

        expect(env.controller.isActiveForDaemon('enrolled:cloud:m1')).toBe(false);
        expect(env.controller.isActiveForDaemon('enrolled:self:m2')).toBe(false);

        // Resume retries only the failed backend (cloud), not self which explicitly answered active: false.
        cloudStatus = 'network';
        await env.controller.onResume();
        expect(env.requests).toHaveLength(3);
        expect(env.requests[2]!.connectionId).toBe('cloud');
        expect(env.controller.isActiveForDaemon('enrolled:cloud:m1')).toBe(false);

        // Next resume succeeds -> cloud becomes active, self remains inactive.
        cloudStatus = 'ok';
        await env.controller.onResume();
        expect(env.requests).toHaveLength(4);
        expect(env.controller.isActiveForDaemon('enrolled:cloud:m1')).toBe(true);
        expect(env.controller.isActiveForDaemon('enrolled:self:m2')).toBe(false);
        stop();
    });

    it('sends DELETE before sign-out and ignores stale in-flight PUT responses', async () => {
        let releasePut!: (res: BackendResponse) => void;
        const env = harness({
            respond: () =>
                new Promise(resolve => {
                    releasePut = resolve;
                }),
        });
        const stop = env.controller.start();
        await vi.waitFor(() => expect(env.push.register).toHaveBeenCalledTimes(1));
        env.listeners.get('registration')!({ value: 'token-1' });
        await vi.waitFor(() => expect(releasePut).toBeTypeOf('function'));

        const deletePush = env.triggerBeforeSignOut('cloud');
        expect(deletePush).toHaveBeenCalledTimes(1);

        // Stale PUT resolving after sign-out must not mark cloud active.
        releasePut({ ok: true, status: 200, body: { active: true } });
        await Promise.resolve();
        expect(env.controller.isActiveForDaemon('enrolled:cloud:m1')).toBe(false);
        stop();
    });

    it('maps push tap machineId to the matching backend across multiple connections and clears delivered notifications', async () => {
        const env = harness({
            connections: [connection({ id: 'cloud' }), connection({ id: 'work' })],
            respond: req => {
                if (req.path === '/v1/machines') {
                    return {
                        ok: true,
                        status: 200,
                        body: req.connectionId === 'work' ? [{ id: 'machine-work' }] : [{ id: 'machine-cloud' }],
                    };
                }
                return { ok: true, status: 200, body: { active: req.connectionId === 'cloud' } };
            },
        });
        env.push.getDeliveredNotifications.mockResolvedValue({
            notifications: [
                { id: '1', tag: 'chat-7', data: {} },
                { id: '2', data: { chatId: 'chat-7' } },
                { id: '3', tag: 'other-chat', data: { chatId: 'other-chat' } },
            ],
        });
        const stop = env.controller.start();
        await vi.waitFor(() => expect(env.listeners.has('pushNotificationActionPerformed')).toBe(true));

        env.listeners.get('pushNotificationActionPerformed')!({
            actionId: 'tap',
            notification: {
                id: 'msg-1',
                data: { projectId: 'proj-9', chatId: 'chat-7', machineId: 'machine-work' },
            },
        });
        await vi.waitFor(() =>
            expect(env.onTap).toHaveBeenCalledWith({
                projectId: 'proj-9',
                chatId: 'chat-7',
                daemonId: 'enrolled:work:machine-work',
            })
        );
        await vi.waitFor(() =>
            expect(env.push.removeDeliveredNotifications).toHaveBeenCalledWith({
                notifications: [
                    { id: '1', tag: 'chat-7', data: {} },
                    { id: '2', data: { chatId: 'chat-7' } },
                ],
            })
        );
        stop();
    });

    it('uses the cached machine directory immediately when available and tolerates delivered-notification rejection', async () => {
        const env = harness({
            connections: [connection({ id: 'cloud' }), connection({ id: 'work' })],
            resolveMachineConnection: machineId => (machineId === 'machine-cached' ? 'cloud' : undefined),
        });
        env.push.getDeliveredNotifications.mockRejectedValue(new Error('not registered'));
        const stop = env.controller.start();
        await vi.waitFor(() => expect(env.listeners.has('pushNotificationActionPerformed')).toBe(true));

        env.listeners.get('pushNotificationActionPerformed')!({
            actionId: 'tap',
            notification: {
                id: 'msg-2',
                data: { projectId: 'proj-1', chatId: 'chat-2', machineId: 'machine-cached' },
            },
        });
        await vi.waitFor(() =>
            expect(env.onTap).toHaveBeenCalledWith({
                projectId: 'proj-1',
                chatId: 'chat-2',
                daemonId: 'enrolled:cloud:machine-cached',
            })
        );
        expect(env.requests.filter(req => req.path === '/v1/machines')).toHaveLength(0);
        await expect(env.controller.clearDeliveredForChat('chat-2')).resolves.toBeUndefined();
        stop();
    });
});
