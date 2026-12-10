import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { initialName, Signup } from './Signup';

let dispose = () => {};
afterEach(() => {
    dispose();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
});
async function mount(props: { registration?: boolean; social?: boolean } = {}) {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    const signedIn = vi.fn(async () => {});
    await act(async () =>
        root.render(
            <Signup
                registration={props.registration ?? true}
                socialButtons={props.social ? <button type="button">Continue with Google</button> : undefined}
                loginHref="/login"
                toLogin={() => {}}
                signedIn={signedIn}
            />
        )
    );
    return { host, signedIn };
}
async function fill(input: Element, value: string) {
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
}
async function submit(host: HTMLElement) {
    await act(async () => {
        host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
}
const button = (host: HTMLElement, text: string) =>
    Array.from(host.querySelectorAll('button')).find(element => element.textContent === text)!;

it('asks only for an email and a password, then a pasted code creates the account', async () => {
    const requests: unknown[] = [];
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        requests.push({ path, body: JSON.parse(String(init.body)) });
        return Response.json(
            path.endsWith('/verify') ? { backendId: 'b', userId: 'u', csrf: 'c', expiresAt: 1 } : { ok: true }
        );
    });
    const { host, signedIn } = await mount();
    expect(host.querySelectorAll('input')).toHaveLength(2);
    expect(host.textContent).not.toContain('or');
    await fill(host.querySelector('input[type="email"]')!, 'max.k@example.test');
    await fill(host.querySelector('input[type="password"]')!, 'long-enough-password');
    await submit(host);
    expect(host.querySelector('h1')!.textContent).toBe('Check your email');
    expect(host.textContent).toContain('Enter the 6-digit code we sent to max.k@example.test');
    const code = host.querySelector('input[aria-label="Confirmation code"]')!;
    expect(code.getAttribute('autocomplete')).toBe('one-time-code');
    // A full code submits itself.
    await fill(code, '123 456');
    expect(requests).toEqual([
        {
            path: '/auth/register/start',
            body: { email: 'max.k@example.test', name: 'max.k', password: 'long-enough-password' },
        },
        { path: '/auth/register/verify', body: { code: '123456' } },
    ]);
    expect(signedIn).toHaveBeenCalledOnce();
});

it('checks the fields before sending anything', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { host } = await mount();
    await fill(host.querySelector('input[type="email"]')!, 'not-an-email');
    await fill(host.querySelector('input[type="password"]')!, 'short');
    await submit(host);
    expect(fetch).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Enter a valid email address');
    expect(host.textContent).toContain('Password must be at least 12 characters');
});

it('shows the password on request', async () => {
    const { host } = await mount();
    const password = host.querySelector<HTMLInputElement>('input[name="password"]')!;
    expect(password.type).toBe('password');
    await act(async () => host.querySelector<HTMLButtonElement>('form button[type="button"]')!.click());
    expect(password.type).toBe('text');
});

it('keeps a wrong code on the code step and goes back to the form on request', async () => {
    vi.stubGlobal('fetch', async (path: string) =>
        path.endsWith('/verify')
            ? Response.json({ message: 'Wrong or expired code' }, { status: 410 })
            : Response.json({ ok: true })
    );
    const { host, signedIn } = await mount();
    await fill(host.querySelector('input[type="email"]')!, 'person@example.test');
    await fill(host.querySelector('input[type="password"]')!, 'long-enough-password');
    await submit(host);
    await fill(host.querySelector('input[aria-label="Confirmation code"]')!, '000000');
    expect(signedIn).not.toHaveBeenCalled();
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Confirmation code"]')!.value).toBe('');
    await act(async () => button(host, 'Back to sign up').click());
    expect(host.querySelector('h1')!.textContent).toBe('Create an account');
});

it('puts provider buttons above the form with a divider only when both are offered', async () => {
    const both = await mount({ social: true });
    expect(both.host.querySelector('[class*="divider"]')?.textContent).toBe('or');
    dispose();
    const social = await mount({ social: true, registration: false });
    expect(social.host.querySelector('[class*="divider"]')).toBeNull();
    expect(social.host.querySelector('input')).toBeNull();
});

it('derives a display name from the address', () => {
    expect(initialName('max.k@example.test')).toBe('max.k');
    expect(initialName('a'.repeat(250) + '@x.io')).toHaveLength(200);
});
