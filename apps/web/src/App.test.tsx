import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { formatTime } from './time';

/** A button's name as it reads now: the label `ConfirmButton` keeps hidden for its other state does not count. */
function visibleName(element: Element) {
    const copy = element.cloneNode(true) as Element;
    for (const hidden of copy.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
    return copy.textContent;
}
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
    // No code typed: nothing is sent.
    expect(consent?.disabled).toBe(true);
    expect(window.location.href).not.toContain('code');
    await typeCode(host, 'abcd-2345');
    await act(async () => {
        consent?.click();
    });
    expect(writes).toEqual([
        {
            path: '/auth/desktop/authorize',
            body: { id: 'request', state: 'proof', consent: true, code: 'abcd-2345' },
            csrf: 'rotated',
        },
    ]);
});

async function typeCode(host: HTMLElement, value: string) {
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]')!;
    expect(input).not.toBeNull();
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

it('compiles the login pattern the way Chrome does, with the v flag', async () => {
    const { LOGIN_PATTERN } = await import('./App');
    // A variable flag: the compile target predates `v`, the runtime under test has it.
    const v: string = 'v';
    const login = new RegExp(`^(?:${LOGIN_PATTERN})$`, v);
    expect(['alice', 'a.b_c-d', 'A9'].every(value => login.test(value))).toBe(true);
    expect(['a b', 'a/b', 'ä'].some(value => login.test(value))).toBe(false);
    // The old, unescaped pattern is what Chrome refused.
    const unescaped: string = '[a-zA-Z0-9._-]+';
    expect(() => new RegExp(`^(?:${unescaped})$`, v)).toThrow();
});

it('says a wrong code is wrong and keeps the browser signed in', async () => {
    window.history.replaceState(null, '', '/?desktop=request&state=proof');
    window.localStorage.setItem('clowdy-session-proof', 'kept-proof');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (path: string) =>
        path === '/auth/desktop/authorize'
            ? Response.json({ error: 'conflict' }, { status: 409 })
            : Response.json(
                  path === '/auth/session'
                      ? { backendId: 'backend', userId: 'account', csrf: 'c', expiresAt: 1 }
                      : path === '/auth/sessions' || path === '/auth/credentials'
                        ? []
                        : { ok: true }
              )
    );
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
    await typeCode(host, 'WRNG-CODE');
    await act(async () => {
        Array.from(host.querySelectorAll('button'))
            .find(button => button.textContent === 'Authorize desktop')
            ?.click();
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
        'Wrong code or expired request. Check the code in Clowdy.'
    );
    expect(host.textContent).toContain('Authorize Clowdy desktop?');
    expect(window.localStorage.getItem('clowdy-session-proof')).toBe('kept-proof');
});

it.each([
    ['Sign out', '/auth/logout', ''],
    ['Revoke this browser', '/auth/revoke', 'browser-session'],
    [`Revoke browser session until ${formatTime(2)}`, '/auth/revoke', 'other-session'],
    ['Revoke desktop sign-in with no expiry', '/auth/credential-revoke', 'desktop-credential'],
    ['Confirm', '/auth/revoke-all', ''],
])('performs the requested access operation: %s', async (label, path, id) => {
    window.history.replaceState(null, '', '/?page=account');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const writes: string[] = [];
    const bodies: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        if (init.method === 'POST') {
            writes.push(url);
            bodies.push(String(init.body ?? ''));
        }
        return Response.json(
            url === '/auth/preferences'
                ? { values: {}, revision: 0 }
                : url === '/auth/directory'
                  ? { account: { id: 'account', name: 'Account' }, organizations: [], spaces: [] }
                  : url === '/auth/session'
                    ? { backendId: 'backend', userId: 'account', csrf: 'proof', expiresAt: 1 }
                    : url === '/auth/sessions'
                      ? [
                            { id: 'other-session', expiresAt: 2 },
                            { id: 'browser-session', expiresAt: 1, current: true },
                        ]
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
            element => (element.getAttribute('aria-label') ?? visibleName(element)) === name
        );
        expect(button).toBeDefined();
        await act(async () => {
            button?.click();
        });
    };
    const rows = Array.from(host.querySelectorAll('[role="row"]'), row => row.textContent);
    expect(rows[0]).toContain('This browser');
    expect(rows[1]).toContain('Browser session');
    const labels = Array.from(host.querySelectorAll('[aria-label]'), element => element.getAttribute('aria-label'));
    for (const secret of ['browser-session', 'other-session', 'desktop-credential']) {
        expect(host.textContent).not.toContain(secret);
        expect(labels.join(' ')).not.toContain(secret);
    }
    if (path === '/auth/revoke-all') {
        await press('Sign out everywhere');
        expect(writes).toEqual([]);
    }
    await press(label);
    expect(writes).toEqual([path]);
    if (id) expect(bodies[0]).toContain(id);
});

it('does not restore stale account data after a storage change during refresh', async () => {
    window.history.replaceState(null, '', '/?page=account');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    let finishSessions!: (value: Response) => void;
    let sessionReads = 0;
    vi.stubGlobal('fetch', async (url: string) => {
        if (url === '/auth/session') {
            sessionReads++;
            return sessionReads === 1
                ? Response.json({ backendId: 'backend', userId: 'old-account', csrf: 'old', expiresAt: 1 })
                : Response.json({ error: 'unauthorized' }, { status: 401 });
        }
        if (url === '/auth/sessions')
            return new Promise<Response>(resolve => {
                finishSessions = resolve;
            });
        return Response.json([]);
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    await act(async () => window.dispatchEvent(new StorageEvent('storage', { key: 'clowdy-session-proof' })));
    await act(async () => finishSessions(Response.json([{ id: 'private-session', expiresAt: 1 }])));
    expect({
        sessionReads,
        oldData: host.textContent?.includes('old-account') || host.textContent?.includes('private-session'),
        passwordField: host.querySelector('input[type="password"]') !== null,
    }).toEqual({ sessionReads: 2, oldData: false, passwordField: true });
});

it.each(['failure', 'wrong-origin', 'enabled'])('discovers public auth capabilities safely: %s', async mode => {
    window.history.replaceState(null, '', '/');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (path: string) => {
        if (path === '/auth/capabilities') {
            if (mode === 'failure') throw new Error('offline');
            return Response.json({
                publicOrigin: mode === 'wrong-origin' ? 'https://another.test' : window.location.origin,
                registration: true,
                passwordRecovery: true,
            });
        }
        return Response.json({ error: 'unauthorized' }, { status: 401 });
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    expect({
        actions: host.querySelectorAll('button').length,
        login: host.querySelector('input[autocomplete="username"]')?.getAttribute('pattern'),
    }).toEqual({ actions: mode === 'enabled' ? 3 : 1, login: null });
});

it('keeps an email confirmation in memory through sign-in and sends session CSRF only after consent', async () => {
    window.history.replaceState(null, '', '/#email=confirmation-token');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    let loggedIn = false;
    const writes: unknown[] = [];
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        if (init.method === 'POST')
            writes.push({
                path,
                body: JSON.parse(String(init.body)),
                csrf: new Headers(init.headers).get('x-clowdy-csrf'),
            });
        if (path === '/auth/capabilities')
            return Response.json({ publicOrigin: window.location.origin, emailVerification: true });
        if (path === '/auth/login') loggedIn = true;
        if (path === '/auth/session' && !loggedIn) return Response.json({}, { status: 401 });
        return Response.json(
            path === '/auth/session' || path === '/auth/login'
                ? { backendId: 'b', userId: 'u', csrf: 'session-csrf', expiresAt: 1 }
                : []
        );
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    expect({ hash: window.location.hash, writes, password: !!host.querySelector('input[type="password"]') }).toEqual({
        hash: '',
        writes: [],
        password: true,
    });
    await act(async () => {
        host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(writes).toEqual([{ path: '/auth/login', body: { login: '', password: '' }, csrf: null }]);
    await act(async () => {
        host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(writes).toEqual([
        { path: '/auth/login', body: { login: '', password: '' }, csrf: null },
        { path: '/auth/email/confirm', body: { token: 'confirmation-token' }, csrf: 'session-csrf' },
    ]);
});

it('exchanges a social return once before showing explicit desktop consent', async () => {
    window.history.replaceState(null, '', '/?desktop=request&state=proof#social=one-use-code');
    const writes: unknown[] = [];
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        if (init.method === 'POST')
            writes.push({ path, body: JSON.parse(String(init.body)), hash: window.location.hash });
        return Response.json(
            path === '/auth/social/exchange'
                ? { backendId: 'b', userId: 'u', csrf: 'c', expiresAt: 1, proof: 'social-proof' }
                : path === '/auth/session'
                  ? { backendId: 'b', userId: 'u', csrf: 'c', expiresAt: 1 }
                  : path === '/auth/sessions' || path === '/auth/credentials'
                    ? []
                    : { ok: true }
        );
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    expect({
        writes,
        proof: window.localStorage.getItem('clowdy-session-proof'),
        code: !!host.querySelector('input[aria-label="Verification code"]'),
    }).toEqual({
        writes: [{ path: '/auth/social/exchange', body: { code: 'one-use-code' }, hash: '' }],
        proof: 'social-proof',
        code: true,
    });
});

it.each(['social-linked=google', 'social=single-use-code'])('opens account methods after %s', async fragment => {
    window.history.replaceState(null, '', `/#${fragment}`);
    const reads: string[] = [];
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (path: string) => {
        reads.push(path);
        return Response.json(
            path === '/auth/session' || path === '/auth/social/exchange'
                ? { backendId: 'b', userId: 'u', csrf: 'c', expiresAt: 1, proof: 'p' }
                : path === '/auth/directory'
                  ? { account: { id: 'u', name: 'Person' }, organizations: [], spaces: [] }
                  : path === '/auth/social/identities'
                    ? {
                          password: false,
                          identities: [{ provider: 'google', email: null, linkedAt: 1, lastUsedAt: null }],
                      }
                    : path === '/auth/preferences'
                      ? { values: {}, revision: 1 }
                      : path === '/auth/capabilities'
                        ? { publicOrigin: window.location.origin, providers: ['google'], socialRegistration: true }
                        : []
        );
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    expect({
        hash: window.location.hash,
        identities: reads.includes('/auth/social/identities'),
        list: !!host.querySelector('[aria-label="Connected accounts"]'),
    }).toEqual({ hash: '', identities: true, list: true });
});
