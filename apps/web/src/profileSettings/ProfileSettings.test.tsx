import { setLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { setLocaleChoice } from '../locale';
import { ProfileSettings } from './ProfileSettings';

let dispose = () => {};
afterEach(() => {
    dispose();
    vi.unstubAllGlobals();
    setLocaleChoice('system');
    localStorage.clear();
    setLocale('en');
    document.documentElement.lang = 'en';
    document.body.innerHTML = '';
});

async function mountProfile() {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    // happy-dom cancels WAAPI promises on teardown; use Motion's JavaScript fallback.
    const animate = Element.prototype.animate;
    Object.defineProperty(Element.prototype, 'animate', { value: undefined, configurable: true });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => {
        act(() => root.unmount());
        Object.defineProperty(Element.prototype, 'animate', { value: animate, configurable: true });
    };
    await act(async () =>
        root.render(
            <ProfileSettings
                session={{ backendId: 'backend', userId: 'person', csrf: 'csrf', expiresAt: 0 }}
                providers={[]}
                emailVerification
                passwordRecovery
                onSignedOut={() => {}}
                onRefreshAccess={() => {}}
                close={() => {}}
            />
        )
    );
    return host;
}

it('saves an edited name through the profile API without opting into Gravatar', async () => {
    let saved: unknown;
    vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
        if (init.body) saved = JSON.parse(String(init.body));
        return Response.json({ id: 'person', name: 'Alex', email: 'alex@example.com', avatar: { kind: 'gaze' } });
    });
    const host = await mountProfile();
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Robin');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () =>
        host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    );
    expect(saved).toEqual({ name: 'Robin' });
});

it('keeps the browser language and can retry a failed account language update', async () => {
    setLocaleChoice('en');
    const writes: unknown[] = [];
    const profile = { id: 'person', name: 'Alex', email: null, avatar: { kind: 'gaze' }, preferredLocale: 'en' };
    vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
        if (!init.body) return Response.json(profile);
        writes.push(JSON.parse(String(init.body)));
        return writes.length === 1
            ? Response.json({}, { status: 503 })
            : Response.json({ ...profile, preferredLocale: 'es' });
    });
    const host = await mountProfile();
    const select = host.querySelector<HTMLButtonElement>(`button[aria-label="${m.web_language()}"]`)!;
    await act(async () => select.click());
    const spanish = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
        option => option.textContent === 'Español'
    )!;
    await act(async () => spanish.click());

    const retry = () =>
        [...host.querySelectorAll('button')].find(button => button.textContent === m.web_retry_saving_email_language());
    expect([document.documentElement.lang, localStorage.getItem('clowdy:locale'), Boolean(retry())]).toEqual([
        'es',
        'es',
        true,
    ]);
    await act(async () => retry()!.click());
    expect({ writes, retry: Boolean(retry()) }).toEqual({
        writes: [{ preferredLocale: 'es' }, { preferredLocale: 'es' }],
        retry: false,
    });
});
