import { afterEach, expect, it, vi } from 'vitest';

import { auth, readEntry } from './auth';

afterEach(() => vi.unstubAllGlobals());
it('removes a setup secret while preserving the root desktop request', () => {
    const replaceState = vi.fn();
    const result = readEntry(
        { href: 'https://backend.test/?desktop=request&state=proof#setup=secret' },
        { replaceState }
    );
    expect({ result, history: replaceState.mock.calls }).toEqual({
        result: { token: 'secret', invitation: '', desktop: { id: 'request', state: 'proof' }, invalidDesktop: false },
        history: [[null, '', '/?desktop=request&state=proof']],
    });
});
it('does not create consent from an incomplete desktop request', () => {
    expect(readEntry({ href: 'https://backend.test/?desktop=request' }, { replaceState: vi.fn() })).toEqual({
        token: '',
        invitation: '',
        desktop: null,
        invalidDesktop: true,
    });
});
it('sends session mutations only to same-origin auth with CSRF and no URL secrets', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetch);
    await auth('setup', { token: 'secret' }, 'proof');
    expect(fetch.mock.calls[0]).toEqual([
        '/auth/setup',
        expect.objectContaining({
            method: 'POST',
            mode: 'same-origin',
            credentials: 'same-origin',
            redirect: 'error',
            headers: {
                'Accept-Language': 'en',
                'x-clowdy-proof': '',
                'Content-Type': 'application/json',
                'x-clowdy-csrf': 'proof',
            },
            body: '{"token":"secret"}',
        }),
    ]);
});
it('does not expose backend error bodies', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<script>secret</script>', { status: 403 })));
    await expect(auth('session')).rejects.toThrow('Session changed or request denied');
});
it('keeps the login proof in origin storage, sends it as a header and never returns it to callers', async () => {
    window.localStorage.clear();
    const fetch = vi
        .fn()
        .mockImplementationOnce(async () => Response.json({ userId: 'u', proof: 'secret-proof' }))
        .mockImplementation(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetch);
    expect(await auth('login', { login: 'a' })).toEqual({ userId: 'u' });
    await auth('session');
    expect(fetch.mock.calls[1]![1].headers).toEqual({ 'Accept-Language': 'en', 'x-clowdy-proof': 'secret-proof' });
    await auth('logout', {}, 'csrf');
    expect(window.localStorage.getItem('clowdy-session-proof')).toBeNull();
});

it('removes the invitation bearer from history without storing it', () => {
    const replaceState = vi.fn();
    const result = readEntry({ href: 'https://backend.test/#invite=one-use-secret' }, { replaceState });
    expect(result.invitation).toBe('one-use-secret');
    expect(replaceState.mock.calls).toEqual([[null, '', '/']]);
});

it.each(['register', 'reset', 'email'])('removes the %s bearer while preserving Desktop consent', kind => {
    const replaceState = vi.fn();
    const entry = readEntry(
        { href: `https://backend.test/?desktop=d&state=s#${kind}=private-token` },
        { replaceState }
    );
    expect({ email: entry.emailEntry, desktop: entry.desktop, history: replaceState.mock.calls }).toEqual({
        email: { kind, token: 'private-token' },
        desktop: { id: 'd', state: 's' },
        history: [[null, '', '/?desktop=d&state=s']],
    });
});

it('shows the server recovery guidance from a structured error', async () => {
    vi.stubGlobal(
        'fetch',
        vi
            .fn()
            .mockResolvedValue(
                Response.json(
                    { error: 'forbidden', message: 'Verify your email to create an organization' },
                    { status: 403 }
                )
            )
    );
    await expect(auth('organizations', { name: 'Example' }, 'csrf')).rejects.toMatchObject({
        status: 403,
        message: 'Verify your email to create an organization',
    });
});
