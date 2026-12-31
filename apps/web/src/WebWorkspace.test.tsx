import { backends } from '@clowdy/app/features/backends';
import { getMobilePlatformHooks, notificationPreferences } from '@clowdy/app/platform/mobileHooks';
import { runInAction } from 'mobx';
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { App } from './App';

import type { RootStore } from '@clowdy/app/stores';

const animate = Element.prototype.animate;

beforeEach(() => {
    Object.defineProperty(Element.prototype, 'animate', { value: undefined, configurable: true });
});

let dispose = () => {};

afterEach(async () => {
    dispose();
    dispose = () => {};
    await new Promise(resolve => setTimeout(resolve, 25));
    Object.defineProperty(Element.prototype, 'animate', { value: animate, configurable: true });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
    document.body.innerHTML = '';
});

async function waitUntil(check: () => boolean, timeoutMs = 2000): Promise<void> {
    const start = Date.now();
    while (!check()) {
        if (Date.now() - start > timeoutMs) break;
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 15));
        });
    }
}

it('mounts the shared @clowdy/app Shell after authentication, keeps apiToken out of storage, and disables composer without machines', async () => {
    window.history.replaceState(null, '', '/');
    const apiHeadersSeen: Array<{ path: string; auth: string | null; proto: string | null }> = [];
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), window.location.origin).pathname;
        const headers = new Headers(init?.headers);
        if (path.startsWith('/v1/')) {
            apiHeadersSeen.push({
                path,
                auth: headers.get('authorization'),
                proto: headers.get('x-clowdy-backend-protocol'),
            });
        }
        if (path === '/auth/capabilities') {
            return Response.json({
                mode: 'public',
                publicOrigin: window.location.origin,
                providers: [],
                organizationCreation: true,
            });
        }
        if (path === '/auth/session') {
            return Response.json({
                backendId: 'backend_1',
                userId: 'usr_1',
                csrf: 'csrf_1',
                expiresAt: Date.now() + 3600_000,
                apiToken: 'in-memory-api-token',
            });
        }
        if (path === '/v1/identity') {
            return Response.json({
                backendId: 'backend_1',
                protocol: 1,
                principal: { backendId: 'backend_1', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            });
        }
        if (path === '/v1/machines' || path === '/v1/teams') {
            return Response.json([]);
        }
        if (path === '/v1/spaces') {
            return Response.json([{ id: 'spc_1', teamId: 'org_1', name: 'Cloud Space', createdAt: 1 }]);
        }
        if (path.includes('/tasks')) {
            return Response.json({ revision: 1, statuses: [], tasks: [], labels: [], links: [] });
        }
        if (path.endsWith('/folders') || path.endsWith('/assignees')) {
            return Response.json([]);
        }
        return Response.json({});
    });

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());

    await act(async () => {
        root.render(<App />);
    });
    await waitUntil(() => (host.textContent ?? '').includes('Connect a device to start chatting'), 5000);

    // Bearer token lives strictly in memory and is never persisted to storage.
    expect(JSON.stringify(window.localStorage)).not.toContain('in-memory-api-token');
    expect(JSON.stringify(window.sessionStorage)).not.toContain('in-memory-api-token');

    expect(apiHeadersSeen.map(e => e.path)).toContain('/v1/spaces');
    expect(apiHeadersSeen.some(entry => entry.auth === 'Bearer in-memory-api-token' && entry.proto === '1')).toBe(true);
    expect(host.textContent).toContain('Connect a device to start chatting');
}, 15_000);

it('deep-links /o/:shortId/people straight into Settings > People inside Shell', async () => {
    window.history.replaceState(null, '', '/o/abc123/people');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path === '/auth/capabilities') {
            return Response.json({
                mode: 'public',
                publicOrigin: window.location.origin,
                providers: [],
            });
        }
        if (path === '/auth/session') {
            return Response.json({
                backendId: 'backend_1',
                userId: 'usr_1',
                csrf: 'csrf_1',
                expiresAt: Date.now() + 3600_000,
                apiToken: 'live-token',
            });
        }
        if (path === '/auth/directory') {
            return Response.json({
                account: { id: 'usr_1', name: 'Ada' },
                organizations: [{ id: 'org_1', shortId: 'abc123', name: 'Acme', role: 'admin' }],
                spaces: [],
            });
        }
        if (path.startsWith('/auth/members')) {
            return Response.json({
                users: [{ id: 'usr_1', name: 'Ada', email: 'ada@example.test', disabled: false }],
                memberships: [{ userId: 'usr_1', role: 'admin', spaceAccess: 'all', spaceIds: [] }],
            });
        }
        if (path.startsWith('/auth/invitations')) {
            return Response.json([]);
        }
        if (path === '/v1/identity') {
            return Response.json({
                backendId: 'backend_1',
                protocol: 1,
                principal: { backendId: 'backend_1', kind: 'client', userId: 'usr_1' },
            });
        }
        return Response.json([]);
    });

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());

    await act(async () => {
        root.render(<App />);
    });
    await waitUntil(
        () => (document.body.textContent ?? '').includes('People') && (document.body.textContent ?? '').includes('Ada'),
        5000
    );

    expect(window.location.pathname).toBe('/o/abc123/people');
    expect(document.body.textContent).toContain('People');
    expect(document.body.textContent).toContain('Ada');
    expect(document.body.textContent).toContain('ada@example.test');
}, 15_000);

it('opens Settings > Account under StrictMode at /account and redirects URL to /organizations', async () => {
    window.history.replaceState(null, '', '/account');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        const path = new URL(String(input), window.location.origin).pathname;
        if (path === '/auth/capabilities') {
            return Response.json({
                mode: 'public',
                publicOrigin: window.location.origin,
                providers: [],
            });
        }
        if (path === '/auth/session') {
            return Response.json({
                backendId: 'backend_1',
                userId: 'usr_1',
                csrf: 'csrf_1',
                expiresAt: Date.now() + 3600_000,
                apiToken: 'strict-token',
            });
        }
        if (path === '/auth/profile') {
            return Response.json({
                id: 'usr_1',
                name: 'Ada Lovelace',
                email: 'ada@example.test',
                avatar: { kind: 'gaze' },
            });
        }
        if (path === '/auth/account') {
            return Response.json({ id: 'usr_1', login: 'ada', email: 'ada@example.test', name: 'Ada Lovelace' });
        }
        if (path === '/v1/identity') {
            return Response.json({
                backendId: 'backend_1',
                protocol: 1,
                principal: { backendId: 'backend_1', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada Lovelace', disabled: false },
            });
        }
        return Response.json([]);
    });

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());

    await act(async () => {
        root.render(
            <StrictMode>
                <App />
            </StrictMode>
        );
    });
    await waitUntil(
        () =>
            window.location.pathname === '/organizations' &&
            (document.body.textContent ?? '').includes('Account') &&
            (document.body.textContent ?? '').includes('ada@example.test'),
        5000
    );

    expect(window.location.pathname).toBe('/organizations');
    expect(document.body.textContent).toContain('ada@example.test');
    expect((document.body.querySelector('input[aria-label="Name"]') as HTMLInputElement | null)?.value).toBe(
        'Ada Lovelace'
    );
}, 15_000);

it('never leaks a new account apiToken into an outgoing workspace on 401 refresh', async () => {
    window.history.replaceState(null, '', '/');
    let activeUser: 'usr_1' | 'usr_2' = 'usr_1';
    let triggerMismatch = false;
    const identityCalls: Array<{ expectedUser: string; auth: string | null }> = [];
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), window.location.origin).pathname;
        const authHeader = new Headers(init?.headers).get('authorization');
        if (path === '/auth/capabilities') {
            return Response.json({
                mode: 'public',
                publicOrigin: window.location.origin,
                providers: [],
            });
        }
        if (path === '/auth/session') {
            return Response.json({
                backendId: 'backend_1',
                userId: activeUser,
                csrf: `csrf_${activeUser}`,
                expiresAt: Date.now() + 3600_000,
                apiToken: `token_${activeUser}`,
            });
        }
        if (path === '/v1/identity') {
            identityCalls.push({ expectedUser: activeUser, auth: authHeader });
            if (triggerMismatch && authHeader === 'Bearer token_usr_1') {
                activeUser = 'usr_2';
                return Response.json({ error: 'unauthorized' }, { status: 401 });
            }
            return Response.json({
                backendId: 'backend_1',
                protocol: 1,
                principal: { backendId: 'backend_1', kind: 'client', userId: activeUser },
                user: { id: activeUser, name: activeUser === 'usr_1' ? 'User One' : 'User Two', disabled: false },
            });
        }
        return Response.json([]);
    });

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());

    await act(async () => {
        root.render(<App />);
    });
    await waitUntil(() => backends.connected.length === 1 && backends.connected[0]?.user?.id === 'usr_1', 5000);

    // Capture usr_1's bridge and force a 401 whose /auth/session refresh reveals usr_2.
    const user1Bridge = backends.bridge!;
    triggerMismatch = true;
    const beforeRefresh = identityCalls.length;
    let user1Connections!: Awaited<ReturnType<typeof user1Bridge.list>>;
    await act(async () => {
        user1Connections = await user1Bridge.list();
    });
    await waitUntil(() => backends.connected[0]?.user?.id === 'usr_2', 5000);

    // usr_1's bridge must fail closed instead of retrying with usr_2's token.
    expect(user1Connections[0]?.status).toBe('unauthorized');
    const callsFromUser1Retry = identityCalls.slice(beforeRefresh).filter(call => call.auth === 'Bearer token_usr_2');
    // Only the newly mounted usr_2 workspace (not usr_1's retry) may use token_usr_2.
    expect(callsFromUser1Retry).toHaveLength(1);
}, 15_000);

it('deep-links /o/:shortId/spaces/:spaceId into that Space detail pane and selects the Organization', async () => {
    window.history.replaceState(null, '', '/o/ref002/spaces/spc_ref');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        const path = new URL(String(input), window.location.origin).pathname;
        if (path === '/auth/capabilities') {
            return Response.json({
                mode: 'public',
                publicOrigin: window.location.origin,
                providers: [],
            });
        }
        if (path === '/auth/session') {
            return Response.json({
                backendId: 'backend_1',
                userId: 'usr_1',
                csrf: 'csrf_1',
                expiresAt: Date.now() + 3600_000,
                apiToken: 'live-token',
            });
        }
        if (path === '/auth/directory') {
            return Response.json({
                account: { id: 'usr_1', name: 'Ada' },
                organizations: [
                    { id: 'org_per', shortId: 'per001', name: 'Personal', role: 'admin', personal: true },
                    { id: 'org_ref', shortId: 'ref002', name: 'Reforma', role: 'admin' },
                ],
                spaces: [{ id: 'spc_ref', teamId: 'org_ref', name: 'Reforma Core', createdAt: 2 }],
            });
        }
        if (path === '/v1/identity') {
            return Response.json({
                backendId: 'backend_1',
                protocol: 1,
                principal: { backendId: 'backend_1', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            });
        }
        if (path === '/v1/organizations') {
            return Response.json([
                { id: 'org_per', shortId: 'per001', name: 'Personal', role: 'admin', personal: true },
                { id: 'org_ref', shortId: 'ref002', name: 'Reforma', role: 'admin' },
            ]);
        }
        if (path === '/v1/teams') {
            return Response.json([
                { id: 'org_per', name: 'Personal', role: 'admin', createdAt: 1 },
                { id: 'org_ref', name: 'Reforma', role: 'admin', createdAt: 2 },
            ]);
        }
        if (path === '/v1/spaces') {
            return Response.json([{ id: 'spc_ref', teamId: 'org_ref', name: 'Reforma Core', createdAt: 2 }]);
        }
        if (path.includes('/tasks')) {
            return Response.json({ revision: 1, statuses: [], tasks: [], labels: [], links: [] });
        }
        if (path.endsWith('/folders') || path.endsWith('/assignees')) {
            return Response.json([]);
        }
        return Response.json([]);
    });

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());

    await act(async () => {
        root.render(<App />);
    });
    await waitUntil(() => (document.body.textContent ?? '').includes('spc_ref'), 5000);

    expect(document.body.textContent).toContain('Reforma Core');
    expect(document.body.textContent).toContain('spc_ref');
    expect(document.body.querySelector('header button[aria-label^="Organization:"]')).toBeNull();
}, 15_000);

it('registers webPushInstallHint without touching Service Worker or /v1/session/push on a regular mobile browser tab', async () => {
    window.history.replaceState(null, '', '/');
    const registerSw = vi.fn();
    const pushRequests: string[] = [];
    const originalMatchMedia = window.matchMedia;
    const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
    const originalUserAgent = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
    const originalStandalone = Object.getOwnPropertyDescriptor(navigator, 'standalone');
    Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: (query: string) => ({
            matches: query === '(pointer: coarse)',
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
            addListener: () => {},
            removeListener: () => {},
            dispatchEvent: () => false,
            onchange: null,
        }),
    });
    Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: {
            register: registerSw,
            getRegistration: vi.fn().mockResolvedValue(undefined),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        },
    });
    Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
    });
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: false });
    vi.stubGlobal('PushManager', function PushManager() {});
    vi.stubGlobal('Notification', { permission: 'granted', requestPermission: vi.fn() });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), window.location.origin).pathname;
        if (path === '/v1/session/push') pushRequests.push(`${init?.method ?? 'GET'} ${path}`);
        if (path === '/auth/capabilities') {
            return Response.json({ mode: 'public', publicOrigin: window.location.origin, providers: [] });
        }
        if (path === '/auth/session') {
            return Response.json({
                backendId: 'backend_1',
                userId: 'usr_1',
                csrf: 'csrf_1',
                expiresAt: Date.now() + 3600_000,
                apiToken: 'mobile-tab-token',
            });
        }
        if (path === '/v1/identity') {
            return Response.json({
                backendId: 'backend_1',
                protocol: 1,
                principal: { backendId: 'backend_1', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            });
        }
        return Response.json([]);
    });

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());

    try {
        await act(async () => {
            root.render(<App />);
        });
        await waitUntil(() => Boolean(getMobilePlatformHooks().webPushInstallHint), 5000);

        expect(getMobilePlatformHooks().webPushInstallHint).toEqual({ platform: 'ios' });
        expect(getMobilePlatformHooks().notifications).toBeUndefined();
        expect(registerSw).not.toHaveBeenCalled();
        expect(pushRequests).toEqual([]);

        dispose();
        dispose = () => {};
        expect(getMobilePlatformHooks().webPushInstallHint).toBeUndefined();
    } finally {
        Object.defineProperty(window, 'matchMedia', { configurable: true, value: originalMatchMedia });
        if (originalServiceWorker) Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker);
        else Reflect.deleteProperty(navigator, 'serviceWorker');
        if (originalUserAgent) Object.defineProperty(navigator, 'userAgent', originalUserAgent);
        else Reflect.deleteProperty(navigator, 'userAgent');
        if (originalStandalone) Object.defineProperty(navigator, 'standalone', originalStandalone);
        else Reflect.deleteProperty(navigator, 'standalone');
    }
}, 15_000);

it('registers Web Push on an installed mobile PWA and deletes push registration before logout', async () => {
    window.history.replaceState(null, '', '/');
    const events: string[] = [];
    const unsubscribe = vi.fn(async () => {
        events.push('unsubscribe');
        return true;
    });
    const p256dh = new Uint8Array(65).fill(7).buffer;
    const authKey = new Uint8Array(16).fill(9).buffer;
    const vapidKey = btoa(String.fromCharCode(...new Uint8Array(65).fill(3)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
    const subscription = {
        endpoint: 'https://push.example.test/pwa-sub',
        options: { userVisibleOnly: true, applicationServerKey: new Uint8Array(65).fill(3).buffer },
        getKey: (name: string) => (name === 'p256dh' ? p256dh : name === 'auth' ? authKey : null),
        unsubscribe,
    };
    const registration = {
        pushManager: {
            getSubscription: vi.fn().mockResolvedValue(subscription),
            subscribe: vi.fn().mockResolvedValue(subscription),
        },
        showNotification: vi.fn().mockResolvedValue(undefined),
        getNotifications: vi.fn().mockResolvedValue([]),
    };
    const registerSw = vi.fn().mockResolvedValue(registration);

    const originalMatchMedia = window.matchMedia;
    const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
    const originalUserAgent = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
    const originalStandalone = Object.getOwnPropertyDescriptor(navigator, 'standalone');
    Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: (query: string) => ({
            matches: query === '(pointer: coarse)' || query === '(display-mode: standalone)',
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
            addListener: () => {},
            removeListener: () => {},
            dispatchEvent: () => false,
            onchange: null,
        }),
    });
    Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: {
            register: registerSw,
            getRegistration: vi.fn().mockResolvedValue(registration),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        },
    });
    Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        value: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)',
    });
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: false });
    vi.stubGlobal('PushManager', function PushManager() {});
    vi.stubGlobal('Notification', { permission: 'granted', requestPermission: vi.fn() });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), window.location.origin).pathname;
        const method = init?.method ?? 'GET';
        if (path === '/v1/session/push') {
            events.push(`${method} ${path}`);
            if (method === 'GET') {
                return Response.json({ web: { active: true, vapidPublicKey: vapidKey } });
            }
            if (method === 'PUT') return Response.json({ active: true });
            if (method === 'DELETE') return Response.json({ ok: true });
        }
        if (path === '/auth/logout') {
            events.push('POST /auth/logout');
            return Response.json({ ok: true });
        }
        if (path === '/auth/capabilities') {
            return Response.json({ mode: 'public', publicOrigin: window.location.origin, providers: [] });
        }
        if (path === '/auth/session') {
            return Response.json({
                backendId: 'backend_1',
                userId: 'usr_1',
                csrf: 'csrf_1',
                expiresAt: Date.now() + 3600_000,
                apiToken: 'pwa-token',
            });
        }
        if (path === '/v1/identity') {
            return Response.json({
                backendId: 'backend_1',
                protocol: 1,
                principal: { backendId: 'backend_1', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            });
        }
        return Response.json([]);
    });

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());

    try {
        await act(async () => {
            root.render(<App />);
        });
        await waitUntil(() => events.includes('PUT /v1/session/push'), 5000);

        expect(registerSw).toHaveBeenCalledWith('/sw.js', { scope: '/', updateViaCache: 'none' });
        expect(getMobilePlatformHooks().notifications).toBeDefined();
        expect(getMobilePlatformHooks().webPushInstallHint).toBeUndefined();

        const bridge = backends.bridge!;
        await act(async () => {
            await bridge.signOut('cloud');
        });

        expect(events).toContain('DELETE /v1/session/push');
        expect(events).toContain('unsubscribe');
        expect(events).toContain('POST /auth/logout');
        expect(events.indexOf('DELETE /v1/session/push')).toBeLessThan(events.indexOf('POST /auth/logout'));
        expect(events.indexOf('unsubscribe')).toBeLessThan(events.indexOf('POST /auth/logout'));
    } finally {
        Object.defineProperty(window, 'matchMedia', { configurable: true, value: originalMatchMedia });
        if (originalServiceWorker) Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker);
        else Reflect.deleteProperty(navigator, 'serviceWorker');
        if (originalUserAgent) Object.defineProperty(navigator, 'userAgent', originalUserAgent);
        else Reflect.deleteProperty(navigator, 'userAgent');
        if (originalStandalone) Object.defineProperty(navigator, 'standalone', originalStandalone);
        else Reflect.deleteProperty(navigator, 'standalone');
    }
}, 15_000);

it('restores Web Push registration if /auth/logout fails on an installed mobile PWA', async () => {
    window.history.replaceState(null, '', '/');
    const events: string[] = [];
    const p256dh = new Uint8Array(65).fill(7).buffer;
    const authKey = new Uint8Array(16).fill(9).buffer;
    const vapidKey = btoa(String.fromCharCode(...new Uint8Array(65).fill(3)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
    const makeSub = () => ({
        endpoint: 'https://push.example.test/pwa-sub',
        options: { userVisibleOnly: true, applicationServerKey: new Uint8Array(65).fill(3).buffer },
        getKey: (name: string) => (name === 'p256dh' ? p256dh : name === 'auth' ? authKey : null),
        unsubscribe: vi.fn(async () => {
            currentSub = null;
            events.push('unsubscribe');
            return true;
        }),
    });
    let currentSub: ReturnType<typeof makeSub> | null = makeSub();
    const registration = {
        pushManager: {
            getSubscription: vi.fn(async () => currentSub),
            subscribe: vi.fn(async () => {
                currentSub = makeSub();
                events.push('subscribe');
                return currentSub;
            }),
        },
        showNotification: vi.fn().mockResolvedValue(undefined),
        getNotifications: vi.fn().mockResolvedValue([]),
    };

    const originalMatchMedia = window.matchMedia;
    const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
    const originalUserAgent = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
    const originalStandalone = Object.getOwnPropertyDescriptor(navigator, 'standalone');
    Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: (query: string) => ({
            matches: query === '(display-mode: standalone)',
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
            addListener: () => {},
            removeListener: () => {},
            dispatchEvent: () => false,
            onchange: null,
        }),
    });
    Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: {
            register: vi.fn().mockResolvedValue(registration),
            getRegistration: vi.fn().mockResolvedValue(registration),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        },
    });
    Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        value: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)',
    });
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: false });
    vi.stubGlobal('PushManager', function PushManager() {});
    vi.stubGlobal('Notification', { permission: 'granted', requestPermission: vi.fn() });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), window.location.origin).pathname;
        const method = init?.method ?? 'GET';
        if (path === '/v1/session/push') {
            events.push(`${method} ${path}`);
            if (method === 'GET') return Response.json({ web: { active: true, vapidPublicKey: vapidKey } });
            if (method === 'PUT') return Response.json({ active: true });
            if (method === 'DELETE') return Response.json({ ok: true });
        }
        if (path === '/auth/logout') {
            events.push('POST /auth/logout');
            return Response.json({ error: 'unavailable' }, { status: 503 });
        }
        if (path === '/auth/capabilities') {
            return Response.json({ mode: 'public', publicOrigin: window.location.origin, providers: [] });
        }
        if (path === '/auth/session') {
            return Response.json({
                backendId: 'backend_1',
                userId: 'usr_1',
                csrf: 'csrf_1',
                expiresAt: Date.now() + 3600_000,
                apiToken: 'pwa-token',
            });
        }
        if (path === '/v1/identity') {
            return Response.json({
                backendId: 'backend_1',
                protocol: 1,
                principal: { backendId: 'backend_1', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            });
        }
        return Response.json([]);
    });

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());

    try {
        await act(async () => {
            root.render(<App />);
        });
        await waitUntil(() => events.includes('PUT /v1/session/push'), 5000);

        const bridge = backends.bridge!;
        await expect(
            act(async () => {
                await bridge.signOut('cloud');
            })
        ).rejects.toThrow();

        // After the failed logout, Web Push re-subscribes and re-registers with PUT /v1/session/push.
        await waitUntil(() => events.filter(item => item === 'PUT /v1/session/push').length === 2, 5000);
        expect(events).toContain('DELETE /v1/session/push');
        expect(events).toContain('POST /auth/logout');
        expect(events).toContain('subscribe');
        expect(events.lastIndexOf('PUT /v1/session/push')).toBeGreaterThan(events.indexOf('POST /auth/logout'));
    } finally {
        Object.defineProperty(window, 'matchMedia', { configurable: true, value: originalMatchMedia });
        if (originalServiceWorker) Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker);
        else Reflect.deleteProperty(navigator, 'serviceWorker');
        if (originalUserAgent) Object.defineProperty(navigator, 'userAgent', originalUserAgent);
        else Reflect.deleteProperty(navigator, 'userAgent');
        if (originalStandalone) Object.defineProperty(navigator, 'standalone', originalStandalone);
        else Reflect.deleteProperty(navigator, 'standalone');
    }
}, 15_000);

it('dismisses a delayed push notification when clowdy-push-shown arrives for the currently open visible chat', async () => {
    window.history.replaceState(null, '', '/');
    notificationPreferences.setOpenChat('off');
    const swListeners = new Set<EventListener>();
    const openChatNotification = { tag: 'cht_open', close: vi.fn() };
    const otherChatNotification = { tag: 'cht_other', close: vi.fn() };
    const registration = {
        pushManager: {
            getSubscription: vi.fn().mockResolvedValue(null),
            subscribe: vi.fn().mockResolvedValue(null),
        },
        showNotification: vi.fn().mockResolvedValue(undefined),
        getNotifications: vi.fn(async (filter?: GetNotificationOptions) =>
            [openChatNotification, otherChatNotification].filter(item => !filter?.tag || item.tag === filter.tag)
        ),
    };
    const registerSw = vi.fn().mockResolvedValue(registration);
    const originalMatchMedia = window.matchMedia;
    const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
    const originalUserAgent = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
    const originalStandalone = Object.getOwnPropertyDescriptor(navigator, 'standalone');
    const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    const focusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true);

    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: (query: string) => ({
            matches: query === '(display-mode: standalone)',
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
            addListener: () => {},
            removeListener: () => {},
            dispatchEvent: () => false,
            onchange: null,
        }),
    });
    Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: {
            register: registerSw,
            getRegistration: vi.fn().mockResolvedValue(registration),
            addEventListener: vi.fn((type: string, listener: EventListener) => {
                if (type === 'message') swListeners.add(listener);
            }),
            removeEventListener: vi.fn((type: string, listener: EventListener) => {
                if (type === 'message') swListeners.delete(listener);
            }),
        },
    });
    Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
    });
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
    vi.stubGlobal('PushManager', function PushManager() {});
    vi.stubGlobal('Notification', { permission: 'default', requestPermission: vi.fn() });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        const path = new URL(String(input), window.location.origin).pathname;
        if (path === '/auth/capabilities') {
            return Response.json({ mode: 'public', publicOrigin: window.location.origin, providers: [] });
        }
        if (path === '/auth/session') {
            return Response.json({
                backendId: 'backend_1',
                userId: 'usr_1',
                csrf: 'csrf_1',
                expiresAt: Date.now() + 3600_000,
                apiToken: 'pwa-visible-token',
            });
        }
        if (path === '/v1/identity') {
            return Response.json({
                backendId: 'backend_1',
                protocol: 1,
                principal: { backendId: 'backend_1', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            });
        }
        if (path === '/v1/spaces') {
            return Response.json([{ id: 'spc_1', teamId: 'org_1', name: 'Cloud Space', createdAt: 1 }]);
        }
        if (path.includes('/tasks')) {
            return Response.json({ revision: 1, statuses: [], tasks: [], labels: [], links: [] });
        }
        return Response.json([]);
    });

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());

    try {
        await act(async () => {
            root.render(<App />);
        });
        await waitUntil(() => {
            const store = (window as Window & { __clowdy?: { root: RootStore } }).__clowdy?.root;
            return swListeners.size > 0 && Boolean(store?.phase === 'ready' && store.selectedProjectId);
        }, 5000);

        const store = (window as Window & { __clowdy?: { root: RootStore } }).__clowdy!.root;
        await act(async () => {
            runInAction(() => {
                const project = store.selectedProject;
                if (project) project.status = 'ready';
                const ui = store.selectedProjectUi;
                if (ui) {
                    ui.draft = false;
                    ui.chatId = 'cht_open';
                    ui.runId = null;
                }
            });
        });
        expect(store.showsProjectScreen).toBe(true);

        // Clear any initial startup call before testing the delayed push-shown event.
        openChatNotification.close.mockClear();
        otherChatNotification.close.mockClear();

        // A delayed push for another chat is not dismissed.
        for (const listener of swListeners) {
            listener(
                new MessageEvent('message', {
                    data: { type: 'clowdy-push-shown', projectId: 'spc_1', chatId: 'cht_other' },
                })
            );
        }
        await new Promise(resolve => setTimeout(resolve, 25));
        expect(otherChatNotification.close).not.toHaveBeenCalled();

        // A delayed push for the currently open, focused chat is immediately dismissed.
        for (const listener of swListeners) {
            listener(
                new MessageEvent('message', {
                    data: { type: 'clowdy-push-shown', projectId: 'spc_1', chatId: 'cht_open' },
                })
            );
        }
        await waitUntil(() => openChatNotification.close.mock.calls.length === 1, 2000);
        expect(openChatNotification.close).toHaveBeenCalledTimes(1);

        // When notificationInOpenChat is enabled, it stays visible.
        notificationPreferences.setOpenChat('notification');
        openChatNotification.close.mockClear();
        for (const listener of swListeners) {
            listener(
                new MessageEvent('message', {
                    data: { type: 'clowdy-push-shown', projectId: 'spc_1', chatId: 'cht_open' },
                })
            );
        }
        await new Promise(resolve => setTimeout(resolve, 25));
        expect(openChatNotification.close).not.toHaveBeenCalled();

        // When the window is not focused, it stays visible.
        notificationPreferences.setOpenChat('off');
        focusSpy.mockReturnValue(false);
        for (const listener of swListeners) {
            listener(
                new MessageEvent('message', {
                    data: { type: 'clowdy-push-shown', projectId: 'spc_1', chatId: 'cht_open' },
                })
            );
        }
        await new Promise(resolve => setTimeout(resolve, 25));
        expect(openChatNotification.close).not.toHaveBeenCalled();
    } finally {
        notificationPreferences.setOpenChat('off');
        focusSpy.mockRestore();
        if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility);
        else Reflect.deleteProperty(document, 'visibilityState');
        Object.defineProperty(window, 'matchMedia', { configurable: true, value: originalMatchMedia });
        if (originalServiceWorker) Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker);
        else Reflect.deleteProperty(navigator, 'serviceWorker');
        if (originalUserAgent) Object.defineProperty(navigator, 'userAgent', originalUserAgent);
        else Reflect.deleteProperty(navigator, 'userAgent');
        if (originalStandalone) Object.defineProperty(navigator, 'standalone', originalStandalone);
        else Reflect.deleteProperty(navigator, 'standalone');
    }
}, 15_000);
