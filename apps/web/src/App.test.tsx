import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

let dispose = () => {};
afterEach(() => {
    dispose();
    vi.unstubAllGlobals();
    vi.resetModules();
    document.body.innerHTML = '';
});
it('requires explicit desktop consent and renders account data as text', async () => {
    window.history.replaceState(null, '', '/?desktop=request&state=proof');
    const writes: { path: string; body: unknown; csrf: string | null }[] = [];
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        if (init.method === 'POST')
            writes.push({
                path,
                body: JSON.parse(init.body as string),
                csrf: new Headers(init.headers).get('x-clowdy-csrf'),
            });
        return Response.json(
            path === '/auth/session'
                ? { backendId: 'backend', userId: '<img src=x onerror=alert(1)>', csrf: 'rotated', expiresAt: 1 }
                : path === '/auth/sessions' || path === '/auth/credentials'
                  ? []
                  : { ok: true }
        );
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => {
        act(() => root.unmount());
    };
    await act(async () => {
        root.render(<App />);
    });
    expect({
        writes,
        injectedImages: host.querySelectorAll('img').length,
        text: host.textContent?.includes('<img src=x onerror=alert(1)>'),
    }).toEqual({ writes: [], injectedImages: 0, text: true });
    const consent = Array.from(host.querySelectorAll('button')).find(
        button => button.textContent === 'Authorize desktop'
    );
    expect(consent).toBeDefined();
    await act(async () => {
        consent?.click();
    });
    expect(writes).toEqual([
        { path: '/auth/desktop/authorize', body: { id: 'request', state: 'proof', consent: true }, csrf: 'rotated' },
    ]);
});

it.each([
    ['Sign out', '/auth/logout'],
    ['Revoke browser-session', '/auth/revoke'],
    ['Revoke desktop-credential', '/auth/credential-revoke'],
    ['Confirm revoke all access', '/auth/revoke-all'],
])('performs the requested access operation: %s', async (label, path) => {
    window.history.replaceState(null, '', '/');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const writes: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        if (init.method === 'POST') writes.push(url);
        return Response.json(
            url === '/auth/session'
                ? { backendId: 'backend', userId: 'account', csrf: 'proof', expiresAt: 1 }
                : url === '/auth/sessions'
                  ? [{ id: 'browser-session', expiresAt: 1 }]
                  : url === '/auth/credentials'
                    ? [{ id: 'desktop-credential', expiresAt: null }]
                    : { ok: true }
        );
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => {
        act(() => root.unmount());
    };
    await act(async () => {
        root.render(<App />);
    });
    const press = async (name: string) => {
        const button = Array.from(host.querySelectorAll('button')).find(
            element => (element.getAttribute('aria-label') ?? element.textContent) === name
        );
        expect(button).toBeDefined();
        await act(async () => {
            button?.click();
        });
    };
    if (path === '/auth/revoke-all') {
        await press('Revoke all access');
        expect(writes).toEqual([]);
    }
    await press(label);
    expect(writes).toEqual([path]);
});
