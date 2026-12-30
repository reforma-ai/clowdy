import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/** A button's name as it reads now: the label `ConfirmButton` keeps hidden for its other state does not count. */
function visibleName(element: Element) {
    const copy = element.cloneNode(true) as Element;
    for (const hidden of copy.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
    return copy.textContent;
}
const animate = Element.prototype.animate;
beforeEach(() => {
    // happy-dom rejects canceled native animation promises. Use Motion's fallback.
    Object.defineProperty(Element.prototype, 'animate', { value: undefined, configurable: true });
});
let dispose = () => {};
afterEach(() => {
    dispose();
    Object.defineProperty(Element.prototype, 'animate', { value: animate, configurable: true });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.sessionStorage.clear();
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
    ['Account', '/auth/logout', ''],
    ['Current browser', '/auth/logout', ''],
    ['Other browser', '/auth/revoke', 'other-session'],
    ['Desktop', '/auth/credential-revoke', 'desktop-credential'],
    ['Other sessions', '/auth/revoke-others', ''],
])('performs the requested session sign-out: %s', async (source, path, id) => {
    window.history.replaceState(null, '', '/account');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    // The confirmation is anchored to the settings dialog. Happy DOM gives it no layout box.
    const bounds = new DOMRect(0, 0, 320, 240);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(bounds);
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([bounds] as unknown as DOMRectList);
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
                            { id: 'other-session', name: 'Other browser', expiresAt: 2 },
                            { id: 'browser-session', name: 'Current browser', expiresAt: 1, current: true },
                        ]
                      : url === '/auth/credentials'
                        ? [{ id: 'desktop-credential', name: 'Desktop', expiresAt: null }]
                        : url === '/auth/social/identities'
                          ? { password: true, identities: [] }
                          : url === '/auth/profile' || url === '/auth/account'
                            ? { id: 'account', name: 'Account' }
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
        root.render(
            <StrictMode>
                <App />
            </StrictMode>
        );
    });
    const press = async (name: string, within: ParentNode = document.body) => {
        const button = Array.from(within.querySelectorAll('button')).find(
            element => (element.getAttribute('aria-label') ?? visibleName(element)) === name
        );
        expect(button).toBeDefined();
        await act(async () => {
            button?.click();
        });
    };
    if (source !== 'Account') {
        const entry = document.body.querySelector('[data-key="sessions"]') as HTMLElement;
        expect(entry).not.toBeNull();
        await act(async () => {
            const pointer = { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true };
            entry.dispatchEvent(new PointerEvent('pointerdown', pointer));
            entry.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
            entry.dispatchEvent(new PointerEvent('pointerup', pointer));
            entry.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
            entry.click();
        });
    }
    const labels = Array.from(document.body.querySelectorAll('[aria-label]'), element =>
        element.getAttribute('aria-label')
    );
    for (const secret of ['browser-session', 'other-session', 'desktop-credential']) {
        expect(document.body.textContent).not.toContain(secret);
        expect(labels.join(' ')).not.toContain(secret);
    }
    if (source === 'Account') {
        await press('Sign out');
        const dialog = document.body.querySelector('[role="alertdialog"]');
        expect(dialog).not.toBeNull();
        await press('Sign out', dialog!);
    } else {
        const label = source === 'Other sessions' ? 'Sign out others' : 'Sign out';
        const row =
            source === 'Other sessions'
                ? document.body
                : Array.from(document.body.querySelectorAll('[role="row"]')).find(item =>
                      item.textContent?.includes(source)
                  );
        expect(row).toBeDefined();
        await press(label, row);
        expect(writes).toEqual([]);
        const dialog = document.body.querySelector('[role="alertdialog"]');
        expect(dialog).not.toBeNull();
        await press(label, dialog!);
    }
    expect(writes).toEqual([path]);
    if (id) expect(bodies[0]).toContain(id);
});

it('does not restore stale account data after a storage change during refresh', async () => {
    window.history.replaceState(null, '', '/account');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    let finishSession!: (value: Response) => void;
    let sessionReads = 0;
    vi.stubGlobal('fetch', async (url: string) => {
        if (url === '/auth/session') {
            sessionReads++;
            return sessionReads === 1
                ? new Promise<Response>(resolve => {
                      finishSession = resolve;
                  })
                : Response.json({ error: 'unauthorized' }, { status: 401 });
        }
        return Response.json([]);
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    await act(async () => window.dispatchEvent(new StorageEvent('storage', { key: 'clowdy-session-proof' })));
    await act(async () =>
        finishSession(Response.json({ backendId: 'backend', userId: 'old-account', csrf: 'old', expiresAt: 1 }))
    );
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
        actions: host.querySelectorAll('button, a').length,
        login: host.querySelector('input[autocomplete="username"]')?.getAttribute('pattern'),
    }).toEqual({ actions: mode === 'enabled' ? 3 : 1, login: null });
});

it.each(['/', '/login'])(
    'keeps an email confirmation in memory through sign-in at %s and sends session CSRF only after consent',
    async path => {
        window.history.replaceState(null, '', path + '#email=confirmation-token');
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
        expect({
            hash: window.location.hash,
            writes,
            password: !!host.querySelector('input[type="password"]'),
        }).toEqual({
            hash: '',
            writes: [],
            password: true,
        });
        await act(async () => {
            host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        });
        expect(writes).toEqual([{ path: '/auth/login', body: { locale: 'en', login: '', password: '' }, csrf: null }]);
        await act(async () => {
            host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        });
        expect(writes).toEqual([
            { path: '/auth/login', body: { locale: 'en', login: '', password: '' }, csrf: null },
            { path: '/auth/email/confirm', body: { locale: 'en', token: 'confirmation-token' }, csrf: 'session-csrf' },
        ]);
    }
);

it.each(['/', '/desktop-authorize'])(
    'exchanges a social return once before showing explicit desktop consent at %s',
    async path => {
        window.history.replaceState(null, '', path + '?desktop=request&state=proof#social=one-use-code');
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
    }
);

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
                  : path === '/auth/account'
                    ? { id: 'u', login: 'person', email: 'person@example.com', name: 'Person' }
                    : path === '/auth/profile'
                      ? { id: 'u', name: 'Person', email: 'person@example.com', avatar: { kind: 'gaze' } }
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
        list: !!document.body.querySelector('[aria-label="Connected accounts"]'),
    }).toEqual({ hash: '', identities: true, list: true });
});

it.each(['/signup', '/forgot-password', '/reset-password', '/desktop-authorize', '/'])(
    'supports direct entry and reload at %s without leaking credentials',
    async path => {
        window.history.replaceState(null, '', path);
        vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
        const writes: string[] = [];
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            if (init.method === 'POST') writes.push(url);
            return url === '/auth/capabilities'
                ? Response.json({ publicOrigin: window.location.origin, registration: true, passwordRecovery: true })
                : Response.json({}, { status: 401 });
        });
        const { App } = await import('./App');
        const host = document.createElement('div');
        document.body.append(host);
        const root = createRoot(host);
        dispose = () => act(() => root.unmount());
        await act(async () => root.render(<App />));
        const snapshot = host.textContent;
        await act(async () => root.render(<App key="reload" />));
        expect(host.textContent).toBe(snapshot);
        expect(writes).toEqual([]);
        expect(window.location.pathname).toBe(path === '/' ? '/login' : path);
        if (path === '/signup') {
            expect(host.querySelector('input[type="email"]')).not.toBeNull();
            expect(host.textContent).not.toContain('Ask your administrator');
        }
    }
);

it('navigates login, signup and recovery with links and browser history', async () => {
    window.history.replaceState(null, '', '/login');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (url: string) =>
        url === '/auth/capabilities'
            ? Response.json({ publicOrigin: window.location.origin, registration: true, passwordRecovery: true })
            : Response.json({}, { status: 401 })
    );
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    await act(async () => host.querySelector<HTMLAnchorElement>('a[href="/signup"]')!.click());
    expect(window.location.pathname).toBe('/signup');
    expect(host.querySelector('input[type="email"]')).not.toBeNull();
    const traverse = async (direction: 'back' | 'forward') => {
        await act(async () => {
            const popped = new Promise<void>(resolve =>
                window.addEventListener('popstate', () => resolve(), { once: true })
            );
            window.history[direction]();
            await popped;
        });
    };
    await traverse('back');
    expect(window.location.pathname).toBe('/login');
    expect(host.querySelector('input[autocomplete="username"]')).not.toBeNull();
    await traverse('forward');
    expect(window.location.pathname).toBe('/signup');
    expect(host.querySelector('input[type="email"]')).not.toBeNull();
    await act(async () => host.querySelector<HTMLAnchorElement>('a[href="/login"]')!.click());
    await act(async () => host.querySelector<HTMLAnchorElement>('a[href="/forgot-password"]')!.click());
    expect(window.location.pathname).toBe('/forgot-password');
    expect(host.querySelector('input[type="email"]')).not.toBeNull();
});

it('starts social-only registration from its direct signup path and preserves Desktop links', async () => {
    window.history.replaceState(null, '', '/signup?desktop=request&state=proof');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const writes: unknown[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        if (url === '/auth/capabilities')
            return Response.json({
                mode: 'public',
                publicOrigin: window.location.origin,
                registration: false,
                socialRegistration: true,
                providers: ['google'],
            });
        if (init.method === 'POST') {
            writes.push({ url, body: JSON.parse(String(init.body)) });
            return Response.json({ message: 'Provider unavailable' }, { status: 503 });
        }
        return Response.json({}, { status: 401 });
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    expect(host.querySelector('input[type="email"]')).toBeNull();
    expect(host.querySelector('a')?.getAttribute('href')).toBe('/login?desktop=request&state=proof');
    await act(async () =>
        Array.from(host.querySelectorAll('button'))
            .find(button => button.textContent?.includes('Google'))!
            .click()
    );
    expect(writes).toEqual([
        {
            url: '/auth/social/start',
            body: { provider: 'google', intent: 'register', desktop: { id: 'request', state: 'proof' } },
        },
    ]);
});

it.each(['token', 'public'])('does not offer misleading administrator sign-in guidance in %s mode', async mode => {
    window.history.replaceState(null, '', '/login');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (url: string) =>
        url === '/auth/capabilities'
            ? Response.json({ mode, publicOrigin: mode === 'token' ? null : window.location.origin, providers: [] })
            : Response.json({}, { status: 404 })
    );
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    expect(host.textContent).not.toContain('Ask your administrator for a setup');
    expect(!!host.querySelector('input[type="password"]')).toBe(mode !== 'token');
});

it('hides the password form and Create account link on public social-only login while keeping Cancel desktop request', async () => {
    window.history.replaceState(null, '', '/desktop-authorize?desktop=request&state=proof');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (url: string) =>
        url === '/auth/capabilities'
            ? Response.json({
                  mode: 'public',
                  publicOrigin: window.location.origin,
                  registration: false,
                  passwordRecovery: false,
                  socialRegistration: true,
                  providers: ['google', 'github'],
              })
            : Response.json({}, { status: 401 })
    );
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    expect(host.querySelector('form')).toBeNull();
    expect(host.querySelector('a[href^="/signup"]')).toBeNull();
    const providers = [...host.querySelectorAll('button[aria-label^="Continue with "]')];
    expect(providers.map(button => button.textContent?.trim())).toEqual(['Google', 'GitHub']);
    expect(host.textContent).toContain('Cancel desktop request');
});

it.each(['Google', 'GitHub', 'Sign in'])('shows only the %s button as pending during sign-in', async label => {
    window.history.replaceState(null, '', '/login');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const request = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', async (url: string) => {
        if (url === '/auth/capabilities') {
            return Response.json({
                mode: 'public',
                publicOrigin: window.location.origin,
                passwordRecovery: true,
                providers: ['google', 'github'],
            });
        }
        if (url === '/auth/social/start' || url === '/auth/login') return request.promise;
        return Response.json({}, { status: 401 });
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));

    const form = host.querySelector('form')!;
    const password = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const providers = [...host.querySelectorAll<HTMLButtonElement>('button[aria-label^="Continue with "]')];
    const buttons = [...providers, password];
    const active = label === 'Sign in' ? password : providers.find(button => button.textContent?.trim() === label)!;
    await act(async () => {
        if (active === password) form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        else active.click();
    });

    expect(buttons.filter(button => button.hasAttribute('data-pending'))).toEqual([active]);
    expect(buttons.filter(button => button !== active).every(button => button.disabled)).toBe(true);

    await act(async () => request.resolve(Response.json({ error: 'try_again' }, { status: 503 })));
    expect(buttons.every(button => !button.disabled && !button.hasAttribute('data-pending'))).toBe(true);
});

it('keeps the desktop consent screen mounted without flashing login while revalidating session on window focus', async () => {
    window.history.replaceState(null, '', '/desktop-authorize?desktop=request&state=proof');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    let resolveFocusSession!: (response: Response) => void;
    let sessionChecks = 0;
    vi.stubGlobal('fetch', async (url: string) => {
        if (url === '/auth/session') {
            sessionChecks++;
            if (sessionChecks === 1) {
                return Response.json({ backendId: 'b', userId: 'u', csrf: 'c', expiresAt: 1 });
            }
            return new Promise<Response>(resolve => {
                resolveFocusSession = resolve;
            });
        }
        if (url === '/auth/directory') {
            return Response.json({ account: { id: 'u', name: 'Max' }, organizations: [], spaces: [] });
        }
        return Response.json({ ok: true });
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    expect(host.textContent).toContain('Authorize Clowdy desktop?');
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]')!;
    expect(input).not.toBeNull();

    await act(async () => {
        window.dispatchEvent(new Event('focus'));
    });

    // While the focus session check is in flight, consent stays mounted and interactive (no sign-in flash).
    expect(sessionChecks).toBe(2);
    expect(host.textContent).toContain('Authorize Clowdy desktop?');
    expect(host.textContent).not.toContain('Sign in to authorize Clowdy');
    expect(host.querySelector('input[aria-label="Verification code"]')).toBe(input);

    await act(async () => {
        resolveFocusSession(Response.json({ backendId: 'b', userId: 'u', csrf: 'c', expiresAt: 1 }));
    });
    expect(host.textContent).toContain('Authorize Clowdy desktop?');
});

it.each([
    ['/', 'register'],
    ['/signup', 'register'],
    ['/', 'reset'],
    ['/reset-password', 'reset'],
])('keeps %s#%s tokens out of history and consumes them only on submit', async (path, kind) => {
    window.history.replaceState(null, '', path + '#' + kind + '=ordinary-fixture-token');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const writes: unknown[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        if (url === '/auth/capabilities')
            return Response.json({
                mode: 'public',
                publicOrigin: window.location.origin,
                registration: true,
                passwordRecovery: true,
            });
        if (init.method === 'POST') {
            writes.push({ url, body: JSON.parse(String(init.body)), hash: window.location.hash });
            return Response.json(url === '/auth/register/inspect' ? { email: 'person@example.test' } : { ok: true });
        }
        return Response.json({}, { status: 401 });
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    expect(window.location.href).not.toContain('ordinary-fixture-token');
    expect(JSON.stringify(window.history.state)).not.toContain('ordinary-fixture-token');
    expect(host.querySelector('input[autocomplete="new-password"]')).not.toBeNull();
    expect(writes).toEqual(
        kind === 'register'
            ? [{ url: '/auth/register/inspect', body: { token: 'ordinary-fixture-token' }, hash: '' }]
            : []
    );
});

it.each([
    '/organizations/old/spaces/space',
    '/o/c343d5/spaces/space',
    '/o/c343d5/people',
    '/o/C343d5/spaces',
    'https://evil.test/account',
])('validates social callback return %s', async target => {
    const fragment = 'social=single-use-code';
    window.sessionStorage.setItem('clowdy-auth-return', target);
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
                  : path === '/auth/account'
                    ? { id: 'u', login: 'person', email: 'person@example.com', name: 'Person' }
                    : path === '/auth/profile'
                      ? { id: 'u', name: 'Person', email: 'person@example.com', avatar: { kind: 'gaze' } }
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
    expect(window.location.pathname).toBe(/^\/o\/[a-z0-9]{6}\//.test(target) ? target : '/organizations');
    expect(window.sessionStorage.getItem('clowdy-auth-return')).toBeNull();
    expect(window.location.hash).toBe('');
    expect(reads).toContain('/auth/social/exchange');
});

it('asks an already signed-in browser session to confirm or switch accounts before loopback redirect', async () => {
    window.history.replaceState(null, '', '/?desktop=request&state=proof&port=54321');
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    const writes: { path: string; body: unknown; csrf: string | null }[] = [];
    const grant = Promise.withResolvers<Response>();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        if (init.method === 'POST') {
            writes.push({
                path,
                body: JSON.parse(init.body as string),
                csrf: new Headers(init.headers).get('x-clowdy-csrf'),
            });
        }
        if (path === '/auth/desktop/grant') return grant.promise;
        return Response.json(
            path === '/auth/session'
                ? { backendId: 'b', userId: 'u', csrf: 'rotated', expiresAt: 1 }
                : path === '/auth/directory'
                  ? { account: { id: 'u', name: 'Max', email: 'max@example.test' }, organizations: [], spaces: [] }
                  : []
        );
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    // Must not silently authorize when a session was already active.
    expect(writes).toEqual([]);
    expect(assign).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Authorize Clowdy desktop?');
    expect(host.textContent).toContain('Max');
    expect(host.textContent).toContain('max@example.test');
    expect(host.textContent).toContain('Sign out and use another account');

    const authorize = Array.from(host.querySelectorAll('button')).find(
        button => button.textContent === 'Authorize desktop'
    );
    const pattern = host.querySelector('canvas');
    await act(async () => authorize!.click());
    expect(authorize?.textContent).toContain('Authorizing desktop');
    expect(authorize?.getAttribute('aria-disabled')).toBe('true');
    expect(host.querySelector('canvas')).toBe(pattern);
    expect(host.textContent).toContain('Authorize Clowdy desktop?');
    expect(assign).not.toHaveBeenCalled();
    expect(writes).toEqual([
        {
            path: '/auth/desktop/grant',
            body: { id: 'request', state: 'proof' },
            csrf: 'rotated',
        },
    ]);
    await act(async () => grant.resolve(Response.json({ grant: 'one-time-grant' })));
    expect(assign).toHaveBeenCalledWith('http://127.0.0.1:54321/callback?state=proof&grant=one-time-grant');
});

it('allows signing out from desktop confirmation to log in with another account', async () => {
    window.history.replaceState(null, '', '/?desktop=request&state=proof&port=54321');
    const writes: { path: string; csrf: string | null }[] = [];
    let signedIn = true;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        if (init.method === 'POST') {
            writes.push({ path, csrf: new Headers(init.headers).get('x-clowdy-csrf') });
        }
        if (path === '/auth/logout') {
            signedIn = false;
            return Response.json({ ok: true });
        }
        if (path === '/auth/session') {
            return signedIn
                ? Response.json({ backendId: 'b', userId: 'u', csrf: 'rotated', expiresAt: 1 })
                : new Response('Unauthorized', { status: 401 });
        }
        return Response.json(
            path === '/auth/directory'
                ? { account: { id: 'u', name: 'Max', email: 'max@example.test' }, organizations: [], spaces: [] }
                : { publicOrigin: window.location.origin, providers: ['google'] }
        );
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    const switchButton = Array.from(host.querySelectorAll('button')).find(
        button => button.textContent === 'Sign out and use another account'
    );
    await act(async () => switchButton!.click());
    expect(writes).toContainEqual({ path: '/auth/logout', csrf: 'rotated' });
    expect(host.textContent).toContain('Sign in to authorize Clowdy');
    expect(window.location.search).toContain('port=54321');
});

it('restores desktop loopback port after social callback and redirects', async () => {
    window.sessionStorage.setItem(
        'clowdy-desktop-callback',
        JSON.stringify({ id: 'request', state: 'proof', port: 54321 })
    );
    window.history.replaceState(null, '', '/?desktop=request&state=proof#social=single-use-code');
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    const writes: { path: string; body: unknown }[] = [];
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        if (init.method === 'POST') writes.push({ path, body: JSON.parse(init.body as string) });
        return Response.json(
            path === '/auth/session' || path === '/auth/social/exchange'
                ? { backendId: 'b', userId: 'u', csrf: 'c', expiresAt: 1 }
                : path === '/auth/desktop/grant'
                  ? { grant: 'social-grant' }
                  : []
        );
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    expect(writes).toContainEqual({ path: '/auth/desktop/grant', body: { id: 'request', state: 'proof' } });
    expect(assign).toHaveBeenCalledWith('http://127.0.0.1:54321/callback?state=proof&grant=social-grant');
    expect(window.sessionStorage.getItem('clowdy-desktop-callback')).toBeNull();
});

it('falls back to manual verification code when server does not support desktop grant', async () => {
    window.history.replaceState(null, '', '/?desktop=request&state=proof&port=54321');
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (path: string) => {
        if (path === '/auth/desktop/grant') return new Response('Not found', { status: 404 });
        return Response.json(path === '/auth/session' ? { backendId: 'b', userId: 'u', csrf: 'c', expiresAt: 1 } : []);
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    const authorize = Array.from(host.querySelectorAll('button')).find(
        button => button.textContent === 'Authorize desktop'
    );
    await act(async () => authorize!.click());
    expect(assign).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Authorize Clowdy desktop?');
    expect(host.querySelector('input[aria-label="Verification code"]')).not.toBeNull();
});

it('shows error and cancel action when desktop grant fails', async () => {
    window.history.replaceState(null, '', '/?desktop=request&state=proof&port=54321');
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (path: string) => {
        if (path === '/auth/desktop/grant') {
            return Response.json({ message: 'This desktop sign-in request has expired' }, { status: 409 });
        }
        return Response.json(path === '/auth/session' ? { backendId: 'b', userId: 'u', csrf: 'c', expiresAt: 1 } : []);
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    const authorize = Array.from(host.querySelectorAll('button')).find(
        button => button.textContent === 'Authorize desktop'
    );
    await act(async () => authorize!.click());
    expect(assign).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('expired or was cancelled');
    expect(host.textContent).toContain('Cancel desktop request');
});

it('ends desktop sign-in in the browser without sending the user to the web app', async () => {
    window.history.replaceState(null, '', '/desktop-authorize?completed=1');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const fetch = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal('fetch', fetch);
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    expect(window.location.search).toBe('');
    expect(fetch).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Clowdy desktop is signed in');
    expect(host.textContent).toContain('You can close this page and return to Clowdy');
    expect(host.querySelector('canvas')).not.toBeNull();
    expect(host.querySelector('button, a[href]')).toBeNull();
    expect(window.location.pathname).toBe('/desktop-authorize');
});

it('renders styled desktop failure page after failed loopback redirect', async () => {
    window.history.replaceState(null, '', '/desktop-authorize?failed=1');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (path: string) =>
        Response.json(path === '/auth/session' ? { backendId: 'b', userId: 'u', csrf: 'c', expiresAt: 1 } : [])
    );
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    expect(window.location.search).toBe('');
    expect(host.textContent).toContain('Sign-in could not be completed');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Return to Clowdy and try again');
    expect(host.querySelector('canvas')).not.toBeNull();
});

it('authorizes desktop loopback directly after email signup without a racing /auth/session CSRF rotation', async () => {
    window.history.replaceState(null, '', '/signup?desktop=request&state=proof&port=54321');
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    let activeCsrf: string | null = null;
    let signedIn = false;
    const writes: { path: string; csrf: string | null }[] = [];
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        if (init.method === 'POST') {
            writes.push({ path, csrf: new Headers(init.headers).get('x-clowdy-csrf') });
        }
        if (path === '/auth/capabilities') {
            return Response.json({
                mode: 'public',
                publicOrigin: window.location.origin,
                registration: true,
            });
        }
        if (path === '/auth/session') {
            if (!signedIn) return new Response('Unauthorized', { status: 401 });
            activeCsrf = 'rotated-after-verify';
            return Response.json({ backendId: 'b', userId: 'u', csrf: activeCsrf, expiresAt: 1 });
        }
        if (path === '/auth/register/start') return Response.json({ ok: true });
        if (path === '/auth/register/verify') {
            signedIn = true;
            activeCsrf = 'verify-csrf';
            return Response.json({ backendId: 'b', userId: 'u', csrf: activeCsrf, proof: 'p', expiresAt: 1 });
        }
        if (path === '/auth/desktop/grant') {
            if (new Headers(init.headers).get('x-clowdy-csrf') !== activeCsrf) {
                return Response.json({ error: 'forbidden' }, { status: 403 });
            }
            return Response.json({ grant: 'signup-grant' });
        }
        return Response.json([]);
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));

    const email = host.querySelector<HTMLInputElement>('input[name="email"]')!;
    const password = host.querySelector<HTMLInputElement>('input[name="password"]')!;
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(email, 'ada@example.test');
        email.dispatchEvent(new Event('input', { bubbles: true }));
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(password, 'correct horse');
        password.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
        host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    const code = host.querySelector<HTMLInputElement>('input[aria-label="Confirmation code"]')!;
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(code, '123456');
        code.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(writes).toContainEqual({ path: '/auth/desktop/grant', csrf: 'verify-csrf' });
    expect(assign).toHaveBeenCalledWith('http://127.0.0.1:54321/callback?state=proof&grant=signup-grant');
    expect(host.querySelector('[role="alert"]')).toBeNull();
});

it('authorizes desktop loopback after password login without rotating CSRF on focus while granting', async () => {
    window.history.replaceState(null, '', '/login?desktop=request&state=proof&port=54321');
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    let activeCsrf: string | null = null;
    let signedIn = false;
    let finishGrant!: (res: Response) => void;
    const writes: { path: string; csrf: string | null }[] = [];
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        if (init.method === 'POST') {
            writes.push({ path, csrf: new Headers(init.headers).get('x-clowdy-csrf') });
        }
        if (path === '/auth/capabilities') {
            return Response.json({
                mode: 'public',
                publicOrigin: window.location.origin,
                registration: true,
            });
        }
        if (path === '/auth/session') {
            if (!signedIn) return new Response('Unauthorized', { status: 401 });
            activeCsrf = 'rotated-after-login';
            return Response.json({ backendId: 'b', userId: 'u', csrf: activeCsrf, expiresAt: 1 });
        }
        if (path === '/auth/login') {
            signedIn = true;
            activeCsrf = 'login-csrf';
            return Response.json({ backendId: 'b', userId: 'u', csrf: activeCsrf, proof: 'p', expiresAt: 1 });
        }
        if (path === '/auth/desktop/grant') {
            return new Promise<Response>(resolve => {
                finishGrant = resolve;
            });
        }
        return Response.json([]);
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));

    await act(async () => {
        host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await act(async () => {
        window.dispatchEvent(new Event('focus'));
    });
    expect(activeCsrf).toBe('login-csrf');
    await act(async () => {
        finishGrant(Response.json({ grant: 'login-grant' }));
    });
    expect(writes).toEqual([
        { path: '/auth/login', csrf: null },
        { path: '/auth/desktop/grant', csrf: 'login-csrf' },
    ]);
    expect(assign).toHaveBeenCalledWith('http://127.0.0.1:54321/callback?state=proof&grant=login-grant');
    expect(host.querySelector('[role="alert"]')).toBeNull();
});

it('shows the invited email and lets a signed-in wrong recipient return to invitation sign-in', async () => {
    window.history.replaceState(null, '', '/#invite=email-invitation');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    let signedIn = true;
    vi.stubGlobal('fetch', async (path: string) => {
        if (path === '/auth/invitations/inspect')
            return Response.json({
                organization: { id: 'acme', name: 'Acme' },
                role: 'member',
                spaceAccess: 'all',
                spaces: [],
                inviteeEmail: 'invitee@example.test',
            });
        if (path === '/auth/session')
            return signedIn
                ? Response.json({ backendId: 'backend', userId: 'wrong', csrf: 'csrf', expiresAt: 1000 })
                : Response.json({}, { status: 401 });
        if (path === '/auth/directory')
            return Response.json({ account: { id: 'wrong', name: 'Wrong account', email: 'someone@example.test' } });
        if (path === '/auth/capabilities')
            return Response.json({
                mode: 'closed',
                publicOrigin: window.location.origin,
                emailVerification: true,
                providers: [],
            });
        if (path === '/auth/logout') {
            signedIn = false;
            return Response.json({ ok: true });
        }
        return Response.json({}, { status: 404 });
    });
    const { App } = await import('./App');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<App />));
    expect(host.textContent).toContain('invitee@example.test');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('different account');
    const buttons = () => [...host.querySelectorAll('button')];
    expect(buttons().some(button => visibleName(button) === 'Accept invitation')).toBe(false);
    const switchButton = buttons().find(button => visibleName(button) === 'Sign out and use another account')!;
    await act(async () => switchButton.click());
    const emailInput = host.querySelector<HTMLInputElement>('input[type="email"]')!;
    expect([emailInput.value, emailInput.readOnly, window.location.hash]).toEqual(['invitee@example.test', true, '']);
    const createButton = buttons().find(button => visibleName(button) === 'Create an account')!;
    await act(async () => createButton.click());
    expect(host.querySelector<HTMLInputElement>('input[type="email"]')?.value).toBe('invitee@example.test');
});
