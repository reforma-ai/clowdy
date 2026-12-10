import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { EmailAuth } from './EmailAuth';

let dispose = () => {};
afterEach(() => {
    dispose();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
});
async function mount(flow: Parameters<typeof EmailAuth>[0]['flow']) {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    const signedIn = vi.fn();
    const passwordReset = vi.fn();
    await act(async () =>
        root.render(
            <EmailAuth
                session={{ backendId: 'b', userId: 'u', csrf: 'csrf', expiresAt: 1 }}
                flow={flow}
                close={() => {}}
                signedIn={signedIn}
                passwordReset={passwordReset}
                accountName="Max"
            />
        )
    );
    return { host, signedIn, passwordReset };
}
async function fill(host: HTMLElement, type: string, value: string) {
    await act(async () => {
        const input = host.querySelector(`input[type="${type}"]`)!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
}
async function submit(host: HTMLElement) {
    await act(async () => {
        host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
}
it('resends signup email without asking for a password or disclosing account existence', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return Response.json({ ok: true });
    });
    const { host } = await mount({ kind: 'signup' });
    await fill(host, 'email', 'person@example.test');
    await submit(host);
    await submit(host);
    expect({
        bodies,
        passwords: host.querySelectorAll('input[type="password"]').length,
        status: !!host.querySelector('[role="status"]'),
    }).toEqual({
        bodies: [{ email: 'person@example.test' }, { email: 'person@example.test' }],
        passwords: 0,
        status: true,
    });
});
it('finishes registration and signs in with the verified address', async () => {
    const requests: unknown[] = [];
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        requests.push({ path, body: JSON.parse(String(init.body)) });
        return Response.json(
            path.endsWith('/inspect')
                ? { email: 'verified@example.test' }
                : path.endsWith('/login')
                  ? { backendId: 'b', userId: 'u', csrf: 'c', expiresAt: 1 }
                  : { ok: true }
        );
    });
    const { host, signedIn } = await mount({ kind: 'register', token: 'private' });
    await fill(host, 'text', 'Person');
    await fill(host, 'password', 'long-enough-password');
    await submit(host);
    expect(requests).toEqual([
        { path: '/auth/register/inspect', body: { token: 'private' } },
        {
            path: '/auth/register/complete',
            body: { token: 'private', name: 'Person', password: 'long-enough-password' },
        },
        { path: '/auth/login', body: { login: 'verified@example.test', password: 'long-enough-password' } },
    ]);
    expect(signedIn.mock.calls).toEqual([[{ backendId: 'b', userId: 'u', csrf: 'c', expiresAt: 1 }]]);
});
it('keeps an expired registration link from submitting credentials', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ error: 'conflict' }, { status: 409 }));
    const { host, signedIn } = await mount({ kind: 'register', token: 'expired' });
    expect({
        disabled: host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled,
        alert: !!host.querySelector('[role="alert"]'),
        signIns: signedIn.mock.calls,
    }).toEqual({ disabled: true, alert: true, signIns: [] });
});

it('resets a password without creating a session or replaying the consumed link', async () => {
    const requests: unknown[] = [];
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        requests.push({ path, body: JSON.parse(String(init.body)) });
        return Response.json({ ok: true });
    });
    const { host, signedIn, passwordReset } = await mount({ kind: 'reset', token: 'reset-token' });
    await fill(host, 'password', 'replacement-password');
    await submit(host);
    expect({ requests, form: host.querySelector('form'), sessions: signedIn.mock.calls }).toEqual({
        requests: [{ path: '/auth/reset', body: { token: 'reset-token', password: 'replacement-password' } }],
        form: null,
        sessions: [],
    });
    expect(passwordReset).toHaveBeenCalledOnce();
});

it('requires explicit confirmation before consuming an account email link', async () => {
    const requests: unknown[] = [];
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        requests.push({ path, body: JSON.parse(String(init.body)) });
        return Response.json({ ok: true });
    });
    const { host } = await mount({ kind: 'email', token: 'email-token' });
    expect(requests).toEqual([]);
    expect(host.textContent).toContain('Confirm this change for Max');
    await submit(host);
    expect({ requests, form: host.querySelector('form') }).toEqual({
        requests: [{ path: '/auth/email/confirm', body: { token: 'email-token' } }],
        form: null,
    });
});
