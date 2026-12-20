import { backends } from '@clowdy/app/features/backends';
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { App } from './App';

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
    await waitUntil(() => (host.textContent ?? '').includes('Add a device to start chats in this Space'), 5000);

    // Bearer token lives strictly in memory and is never persisted to storage.
    expect(JSON.stringify(window.localStorage)).not.toContain('in-memory-api-token');
    expect(JSON.stringify(window.sessionStorage)).not.toContain('in-memory-api-token');

    expect(apiHeadersSeen.map(e => e.path)).toContain('/v1/spaces');
    expect(apiHeadersSeen.some(entry => entry.auth === 'Bearer in-memory-api-token' && entry.proto === '1')).toBe(true);
    expect(host.textContent).toContain('Cloud Space');
    expect(host.textContent).toContain('Add a device to start chats in this Space');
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
                users: [{ id: 'usr_1', name: 'Ada', disabled: false }],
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
        if (path.includes('/ai-members') || path.endsWith('/folders') || path.endsWith('/assignees')) {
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
    expect(document.body.querySelector('button[aria-label="Organization: Reforma"]')).not.toBeNull();
}, 15_000);
