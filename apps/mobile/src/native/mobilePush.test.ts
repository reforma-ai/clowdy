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
        respond?: (req: BackendRequest) => Promise<BackendResponse> | BackendResponse;
        syncNeeded?: boolean;
    } = {}
) {
    let permission: MobileNotificationPermission = options.permission ?? 'granted';
    let connections: BackendConnection[] = options.connections ?? [connection({ id: 'cloud' })];
    const locale = observable.box(options.locale ?? 'en');
    let syncNeeded = options.syncNeeded ?? false;
    const preferences = new NotificationPreferences();
    const listeners = new Map<string, (event: any) => void>();
    const changeListeners = new Set<(next: BackendConnection[]) => void>();
    const beforeSignOutListeners = new Set<(id: string, deletePush: () => void) => void>();
    const requests: BackendRequest[] = [];
    let respond =
        options.respond ??
        ((req: BackendRequest): BackendResponse => {
            if (req.path === '/v1/session/push' && req.method === 'PUT')
                return { ok: true, status: 200, body: { active: true } };
            if (req.path === '/v1/session/push' && req.method === 'DELETE')
                return { ok: true, status: 200, body: { ok: true } };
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
    const onSshApprovalTap = vi.fn();
    const onSshApprovalReceived = vi.fn();
    const onActiveChange = vi.fn();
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
        onSshApprovalTap,
        onSshApprovalReceived,
        onActiveChange,
        takeSyncNeeded: async () => {
            const needed = syncNeeded;
            syncNeeded = false;
            return needed;
        },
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
        onSshApprovalTap,
        onSshApprovalReceived,
        onActiveChange,
        setSyncNeeded: () => {
            syncNeeded = true;
        },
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
    it('reports an SSH request that arrives without a tap, and no chat', () => {
        const env = harness();
        const stop = env.controller.start();
        const receive = env.listeners.get('pushNotificationReceived')!;
        receive({ data: { projectId: 'ssh-approval', chatId: 'ssh-approval', machineId: 'm1' } });
        receive({ data: { projectId: 'project', chatId: 'chat', machineId: 'm2' } });
        receive({});
        expect(env.onSshApprovalReceived.mock.calls).toEqual([['m1']]);
        expect(env.onSshApprovalTap).not.toHaveBeenCalled();
        stop();
    });

    it('tells when pushes of a device begin and cease to arrive', async () => {
        const env = harness();
        const stop = env.controller.start();
        const state = () => env.controller.pushStateForDaemon('enrolled:cloud:m1');
        await vi.waitFor(() => expect(env.push.register).toHaveBeenCalled());
        expect(state()).toBeUndefined();
        expect(env.onActiveChange).not.toHaveBeenCalled();
        env.listeners.get('registration')!({ value: 'token-1' });
        await vi.waitFor(() => expect(state()).toBe(true));
        expect(env.onActiveChange).toHaveBeenCalledTimes(1);
        env.setPermission('denied');
        await env.controller.onResume();
        expect(state()).toBe(false);
        expect(env.onActiveChange).toHaveBeenCalledTimes(2);
        stop();
    });

    it('hands a tapped SSH request to the key sharing and opens no chat for it', () => {
        const env = harness({ platform: 'ios' });
        const stop = env.controller.start();
        const tap = (data: object, actionId = 'tap') =>
            env.listeners.get('pushNotificationActionPerformed')!({ actionId, notification: { id: 'p1', data } });
        const approval = { projectId: 'ssh-approval', chatId: 'ssh-approval' };
        tap({ ...approval, machineId: 'm1' });
        tap(approval);
        tap({ kind: 'ssh-approval', machineId: 'm2' });
        tap({ ...approval, machineId: 'm3' }, 'dismiss');
        expect(env.onSshApprovalTap.mock.calls).toEqual([['m1'], [undefined], ['m2']]);
        expect(env.onTap).not.toHaveBeenCalled();
        tap({ projectId: 'project', chatId: 'chat', machineId: 'm1' });
        expect(env.onTap).toHaveBeenCalledWith({ projectId: 'project', chatId: 'chat' });
        expect(env.onSshApprovalTap).toHaveBeenCalledTimes(3);
        stop();
    });

    it('forces one unchanged Android registration after a native delivery gap', async () => {
        const env = harness();
        const stop = env.controller.start();
        await vi.waitFor(() => expect(env.push.register).toHaveBeenCalledTimes(1));
        env.listeners.get('registration')!({ value: 'token-1' });
        await vi.waitFor(() => expect(env.requests).toHaveLength(1));
        env.setSyncNeeded();
        await env.controller.onResume();
        expect(env.requests).toHaveLength(2);
        expect(env.requests[1]).toEqual(env.requests[0]);
        await env.controller.onResume();
        expect(env.requests).toHaveLength(2);
        stop();
    });

    it('keeps push active on an older server and upgrades the registration after resume', async () => {
        let upgraded = false;
        const env = harness({
            respond: req => {
                if (!upgraded && (req.body as { drawsStatus?: true })?.drawsStatus)
                    return { ok: false, status: 400, error: 'invalid' };
                return { ok: true, status: 200, body: { active: true } };
            },
        });
        const stop = env.controller.start();
        await vi.waitFor(() => expect(env.push.register).toHaveBeenCalledTimes(1));
        env.listeners.get('registration')!({ value: 'token-1' });
        await vi.waitFor(() => expect(env.requests).toHaveLength(2));
        expect(env.requests.map(req => (req.body as { drawsStatus?: true }).drawsStatus)).toEqual([true, undefined]);
        expect(env.controller.isActiveForDaemon('enrolled:cloud:m1')).toBe(true);
        upgraded = true;
        await env.controller.onResume();
        expect(env.requests).toHaveLength(3);
        expect(env.requests[2]!.body).toMatchObject({ drawsStatus: true });
        await env.controller.onResume();
        expect(env.requests).toHaveLength(3);
        stop();
    });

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
        await vi.waitFor(() => expect(env.requests.some(req => req.method === 'PUT')).toBe(true));
        expect(env.requests.find(req => req.method === 'PUT')).toEqual({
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
        expect(env.requests[0]!.body).toMatchObject({ platform: 'android', drawsStatus: true });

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

    it('deletes registrations when permission is withdrawn while running and re-registers when granted again without a restart', async () => {
        const env = harness({
            connections: [connection({ id: 'cloud' }), connection({ id: 'self' })],
            respond: req => {
                if (req.method === 'DELETE' && req.connectionId === 'self') {
                    return { ok: false, status: 404, error: 'not_found' };
                }
                if (req.method === 'DELETE') return { ok: true, status: 200, body: { ok: true } };
                return { ok: true, status: 200, body: { active: req.connectionId === 'cloud' } };
            },
        });
        const stop = env.controller.start();
        await vi.waitFor(() => expect(env.push.register).toHaveBeenCalledTimes(1));
        env.listeners.get('registration')!({ value: 'token-1' });
        await vi.waitFor(() => expect(env.requests).toHaveLength(2));
        expect(env.controller.isActiveForDaemon('enrolled:cloud:m1')).toBe(true);

        // Permission withdrawn in OS settings while running -> DELETE sent once to every connected backend.
        env.setPermission('denied');
        await env.controller.onResume();
        expect(env.controller.isActiveForDaemon('enrolled:cloud:m1')).toBe(false);
        expect(env.requests.slice(2).map(req => [req.connectionId, req.method, req.path])).toEqual([
            ['cloud', 'DELETE', '/v1/session/push'],
            ['self', 'DELETE', '/v1/session/push'],
        ]);

        // Another resume while still denied does not repeat DELETE (both 200 and 404 counted as done).
        await env.controller.onResume();
        expect(env.requests).toHaveLength(4);

        // Permission turned back on without restarting -> PUT sent again even with the same token and preferences.
        env.setPermission('granted');
        await env.controller.onResume();
        expect(env.requests.slice(4).map(req => [req.connectionId, req.method, req.path])).toEqual([
            ['cloud', 'PUT', '/v1/session/push'],
            ['self', 'PUT', '/v1/session/push'],
        ]);
        expect(env.controller.isActiveForDaemon('enrolled:cloud:m1')).toBe(true);
        stop();
    });

    it('sends DELETE on a fresh start when permission is already withdrawn, and for a connection that connects later', async () => {
        const env = harness({
            permission: 'denied',
            connections: [
                connection({ id: 'cloud' }),
                connection({ id: 'old', status: 'connected' }),
                connection({ id: 'later', status: 'unreachable' }),
            ],
            respond: req => {
                if (req.connectionId === 'old') return { ok: false, status: 401, error: 'unauthorized' };
                return { ok: true, status: 200, body: { ok: true } };
            },
        });
        const stop = env.controller.start();
        await vi.waitFor(() => expect(env.requests).toHaveLength(2));
        expect(env.push.register).not.toHaveBeenCalled();
        expect(env.requests.map(req => [req.connectionId, req.method, req.path])).toEqual([
            ['cloud', 'DELETE', '/v1/session/push'],
            ['old', 'DELETE', '/v1/session/push'],
        ]);

        // Repeated resume skips cloud (200) and old (401).
        await env.controller.onResume();
        expect(env.requests).toHaveLength(2);

        // Connection that finishes connecting later while still denied also gets DELETE once.
        env.setConnections([
            connection({ id: 'cloud' }),
            connection({ id: 'old', status: 'connected' }),
            connection({ id: 'later', status: 'connected' }),
        ]);
        await vi.waitFor(() => expect(env.requests).toHaveLength(3));
        expect(env.requests[2]).toEqual({
            connectionId: 'later',
            method: 'DELETE',
            path: '/v1/session/push',
        });

        await env.controller.onResume();
        expect(env.requests).toHaveLength(3);
        stop();
    });

    it('orders DELETE after an in-flight PUT when permission is withdrawn so the late PUT cannot re-register', async () => {
        let releasePut!: (res: BackendResponse) => void;
        const order: string[] = [];
        const env = harness({
            respond: req => {
                order.push(`start:${req.method}`);
                if (req.method === 'PUT') {
                    return new Promise(resolve => {
                        releasePut = res => {
                            order.push('end:PUT');
                            resolve(res);
                        };
                    });
                }
                order.push('end:DELETE');
                return { ok: true, status: 200, body: { ok: true } };
            },
        });
        const stop = env.controller.start();
        await vi.waitFor(() => expect(env.push.register).toHaveBeenCalledTimes(1));
        env.listeners.get('registration')!({ value: 'token-1' });
        await vi.waitFor(() => expect(releasePut).toBeTypeOf('function'));

        env.setPermission('denied');
        const resumeDone = env.controller.onResume();
        await Promise.resolve();

        // DELETE has not started yet while PUT is still in flight.
        expect(order).toEqual(['start:PUT']);

        // Finish the in-flight PUT -> stale response is ignored, and DELETE runs strictly after it.
        releasePut({ ok: true, status: 200, body: { active: true } });
        await resumeDone;
        expect(order).toEqual(['start:PUT', 'end:PUT', 'start:DELETE', 'end:DELETE']);
        expect(env.controller.isActiveForDaemon('enrolled:cloud:m1')).toBe(false);
        stop();
    });

    it('retries DELETE on resume after a network error until it succeeds', async () => {
        let mode: 'throw' | 'unreachable' | 'ok' = 'throw';
        const env = harness({
            permission: 'denied',
            respond: () => {
                if (mode === 'throw') return Promise.reject(new TypeError('Offline'));
                if (mode === 'unreachable') return { ok: false, status: 0, error: 'unreachable' };
                return { ok: true, status: 200, body: { ok: true } };
            },
        });
        const stop = env.controller.start();
        await vi.waitFor(() => expect(env.requests).toHaveLength(1));

        mode = 'unreachable';
        await env.controller.onResume();
        expect(env.requests).toHaveLength(2);

        mode = 'ok';
        await env.controller.onResume();
        expect(env.requests).toHaveLength(3);

        // Once succeeded, further resumes do not repeat DELETE.
        await env.controller.onResume();
        expect(env.requests).toHaveLength(3);
        stop();
    });

    it('opens the tapped chat immediately without backend lookups, clears delivered notifications and tolerates plugin rejection', async () => {
        const env = harness({
            platform: 'ios',
            connections: [connection({ id: 'cloud' }), connection({ id: 'work' })],
        });
        env.push.getDeliveredNotifications.mockResolvedValueOnce({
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
        expect(env.onTap).toHaveBeenCalledExactlyOnceWith({
            projectId: 'proj-9',
            chatId: 'chat-7',
        });
        expect(env.requests.filter(req => req.path === '/v1/machines')).toHaveLength(0);
        await vi.waitFor(() =>
            expect(env.push.removeDeliveredNotifications).toHaveBeenCalledWith({
                notifications: [
                    { id: '1', tag: 'chat-7', data: {} },
                    { id: '2', data: { chatId: 'chat-7' } },
                ],
            })
        );

        env.push.getDeliveredNotifications.mockRejectedValueOnce(new Error('not registered'));
        await expect(env.controller.clearDeliveredForChat('chat-7')).resolves.toBeUndefined();
        stop();
    });
});
